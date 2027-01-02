/**
 * #4162 (`INV-ADDPAY-042`, `INV-LOCK-001`, `INV-LOCK-002`): the nightly
 * follow-up's order of work, on a recording fake client. The real-PostgreSQL
 * suite (`bank-refund-void-follow-up.realdb.test.ts`) proves the outcomes;
 * this pins the order a race test cannot reliably force: `lock(1)` first, then
 * the Payment row, both before the note is classified; the claim before any
 * money moves; and report-only opening no transaction at all.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
const classify = vi.fn();
const resolvePicked = vi.fn();
const pickable = vi.fn<(...args: unknown[]) => Promise<unknown[]>>(async () => []);
const unwind = vi.fn(async () => {
  calls.push("unwind");
});
const reconcile = vi.fn(async () => {
  calls.push("reconcile");
});
const writeLines = vi.fn(async () => {
  calls.push("reverse-line");
  return 1;
});
const audit = vi.fn(async () => {
  calls.push("audit");
});

vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/audit", () => ({ createAuditLog: audit }));
vi.mock("@/lib/bank-refund-void-scan", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/bank-refund-void-scan")),
  classifyVoidedBankRefundNote: (...args: unknown[]) => {
    calls.push("classify");
    return classify(...args);
  },
  readVoidedBankRefundNoteLinkIds: vi.fn(async () => ["link-1"]),
}));
vi.mock("@/lib/bank-refund-void-for-a-person", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/bank-refund-void-for-a-person")),
  resolvePickedUndo: (...args: unknown[]) => {
    calls.push("resolve-pick");
    return resolvePicked(...args);
  },
  readPickableHandBackLines: (...args: unknown[]) => pickable(...args),
}));
vi.mock("@/lib/booking-ledger-write", () => ({ buildBookingLedgerRows: (rows: unknown[]) => rows, writeBookingLedgerRows: writeLines }));
vi.mock("@/lib/payment-transactions", () => ({
  lockPaymentForRefundedTotal: async (_tx: unknown, paymentId: string) => {
    calls.push(`lock-payment:${paymentId}`);
  },
  reconcilePaymentAggregates: reconcile,
}));
vi.mock("@/lib/refund-allocation-unwind", () => ({ unwindLocalRefundAllocation: unwind }));

const tx = {
  $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
    calls.push(strings.join("?").replace(/\s+/g, " ").trim());
    return 1;
  }),
  xeroObjectLink: {
    // #4391: no note here is linked in both roles.
    findFirst: vi.fn(async () => null),
    findUnique: vi.fn(async () => ({ localModel: "Payment", localId: "pay-1", metadata: { status: "VOIDED" } })),
    update: vi.fn(async () => {
      calls.push("marker");
    }),
  },
  manualRefundTask: {
    createMany: vi.fn(async () => {
      calls.push("claim");
      return { count: 1 };
    }),
    findUniqueOrThrow: vi.fn(async () => ({ id: "follow-up-1" })),
  },
  booking: { findUniqueOrThrow: vi.fn(async () => ({ memberId: "member-1" })) },
};
const transaction = vi.fn(async (run: (client: typeof tx) => unknown) => run(tx));
/** The link's role as a person's action reads it, before any transaction (#4391). */
let linkRole = "REFUND_CREDIT_NOTE";
vi.mock("@/lib/prisma", () => ({ prisma: { xeroObjectLink: { findUnique: async () => ({ role: linkRole }) }, $transaction: (run: (client: typeof tx) => unknown) => transaction(run) } }));

const { followUpVoidedBankRefundNote, markUnmatchedBankRefundVoidAnswered, pickRefundForUnmatchedVoid, runBankRefundVoidFollowUp } = await import(
  "@/lib/bank-refund-void-follow-up"
);

const link = { id: "link-1", role: "REFUND_CREDIT_NOTE", xeroObjectId: "cn-1", xeroObjectNumber: "CN-1", updatedAt: new Date("2026-06-30T00:00:00.000Z") };
const line = {
  id: "line-1", postingKey: "handback:task-1", reversesLineId: null, kind: "BANK_REFUND", sign: -1, quantity: 1, unitCents: 20_000,
  anchorKind: "REVIEW_TASK", anchorId: "task-1", settlementMethod: "INTERNET_BANKING", narration: "Refund handed back by an officer",
};

function classified(classification: unknown) {
  return { link, paymentId: "pay-1", bookingId: "booking-1", lodgeId: "lodge-1", figures: null, classification };
}

describe("followUpVoidedBankRefundNote (#4162)", () => {
  beforeEach(() => {
    calls.length = 0;
    vi.clearAllMocks();
    linkRole = "REFUND_CREDIT_NOTE";
    delete process.env.XERO_ENABLE_BANK_REFUND_VOID_WRITES;
  });

  it("MUTATION (lock(1), the Payment row): takes lock(1) first, then the Payment row, before classifying; claims before any money moves", async () => {
    classify.mockResolvedValue(classified({ kind: "undo", amountCents: 20_000, taskId: "task-1", line, refundRequestId: null }));

    expect(await followUpVoidedBankRefundNote("link-1")).toMatchObject({ outcome: "undone", followUpTaskId: "follow-up-1" });

    expect(calls).toEqual([
      "SELECT pg_advisory_xact_lock(1)",
      "lock-payment:pay-1",
      "classify",
      "claim",
      "unwind",
      "reverse-line",
      "reconcile",
      "audit",
    ]);
  });

  it("MUTATION (the unique claim): a lost claim moves no money", async () => {
    classify.mockResolvedValue(classified({ kind: "undo", amountCents: 20_000, taskId: "task-1", line, refundRequestId: null }));
    tx.manualRefundTask.createMany.mockResolvedValueOnce({ count: 0 });

    expect(await followUpVoidedBankRefundNote("link-1")).toMatchObject({ outcome: "handled" });
    expect(unwind).not.toHaveBeenCalled();
    expect(writeLines).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("a spare note writes only its marker, its link row taken NOWAIT after the Payment row", async () => {
    classify.mockResolvedValue(classified({ kind: "spare", amountCents: 20_000, coverageCents: 20_000, requiredCents: 20_000 }));

    expect(await followUpVoidedBankRefundNote("link-1")).toMatchObject({ outcome: "spare" });
    expect(calls).toEqual([
      "SELECT pg_advisory_xact_lock(1)",
      "lock-payment:pay-1",
      "classify",
      'SELECT 1 FROM "XeroObjectLink" WHERE "id" = ? FOR UPDATE NOWAIT',
      "marker",
    ]);
    expect(unwind).not.toHaveBeenCalled();
  });

  it.each(["unmatched", "asked", "deferred", "awaiting-heal", "handled"])("a %s note moves nothing", async (kind) => {
    classify.mockResolvedValue(classified({ kind, reason: "no-line", amountCents: 1, blockingOperationId: "op", by: "follow-up", followUpTaskId: "t" }));
    await followUpVoidedBankRefundNote("link-1");
    expect(tx.manualRefundTask.createMany).not.toHaveBeenCalled();
    expect(unwind).not.toHaveBeenCalled();
    expect(tx.xeroObjectLink.update).not.toHaveBeenCalled();
  });

  it("MUTATION (report-only): the default run opens no transaction and writes nothing", async () => {
    classify.mockResolvedValue(classified({ kind: "undo", amountCents: 20_000, taskId: "task-1", line, refundRequestId: null }));

    const result = await runBankRefundVoidFollowUp();

    expect(result).toMatchObject({ modes: { paymentNotes: "report-only", refundRequestNotes: "writes" }, scanned: 1, counts: { undone: 1 } });
    expect(transaction).not.toHaveBeenCalled();
    expect(calls).toEqual(["classify"]);
  });

  it("writes only when XERO_ENABLE_BANK_REFUND_VOID_WRITES is exactly true", async () => {
    classify.mockResolvedValue(classified({ kind: "undo", amountCents: 20_000, taskId: "task-1", line, refundRequestId: null }));
    process.env.XERO_ENABLE_BANK_REFUND_VOID_WRITES = "yes";
    expect((await runBankRefundVoidFollowUp()).modes.paymentNotes).toBe("report-only");
    process.env.XERO_ENABLE_BANK_REFUND_VOID_WRITES = "true";
    expect((await runBankRefundVoidFollowUp()).modes.paymentNotes).toBe("writes");
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it("MUTATION (report-only, money 9): the nightly run takes no lock for a note it will not write", async () => {
    process.env.XERO_ENABLE_BANK_REFUND_VOID_WRITES = "true";
    classify.mockResolvedValue(classified({ kind: "unmatched", reason: "no-line", amountCents: 20_000 }));
    expect(await runBankRefundVoidFollowUp()).toMatchObject({ modes: { paymentNotes: "writes" }, counts: { unmatched: 1 } });
    expect(transaction).not.toHaveBeenCalled();
    classify.mockResolvedValue(classified({ kind: "spare", amountCents: 20_000, coverageCents: 20_000, requiredCents: 20_000 }));
    await runBankRefundVoidFollowUp();
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it("MUTATION (report-only, owner 18 Oct): a person's pick and answer are refused before any transaction while report-only", async () => {
    await expect(pickRefundForUnmatchedVoid({ linkId: "link-1", lineId: "line-1", actingMemberId: "officer-1" })).rejects.toMatchObject({ status: 409 });
    await expect(markUnmatchedBankRefundVoidAnswered({ linkId: "link-1", note: "x", actingMemberId: "officer-1" })).rejects.toMatchObject({ status: 409 });
    expect(transaction).not.toHaveBeenCalled();
  });

  describe("#4391 (owner, 11 Nov 2026, option C): a refund request's own note writes whatever the switch says", () => {
    const requestNote = (classification: unknown) => ({ ...classified(classification), link: { ...link, role: "REFUND_REQUEST_CREDIT_NOTE" } });
    const requestUndo = { kind: "undo", amountCents: 20_000, taskId: "task-1", line, refundRequestId: "rr-1" };

    it.each([["off", undefined], ["on", "true"]])("MUTATION: the job undoes it with the switch %s, in the same order of work, under its own context key", async (_state, value) => {
      if (value) process.env.XERO_ENABLE_BANK_REFUND_VOID_WRITES = value;
      classify.mockResolvedValue(requestNote(requestUndo));
      const result = await runBankRefundVoidFollowUp();
      expect(result).toMatchObject({ modes: { paymentNotes: value ? "writes" : "report-only", refundRequestNotes: "writes" }, counts: { undone: 1 }, items: [{ role: "REFUND_REQUEST_CREDIT_NOTE", outcome: "undone" }] });
      // The unlocked look, then exactly the payment's own note's order.
      expect(calls).toEqual(["classify", "SELECT pg_advisory_xact_lock(1)", "lock-payment:pay-1", "classify", "claim", "unwind", "reverse-line", "reconcile", "audit"]);
      const [{ data: [task] }] = tx.manualRefundTask.createMany.mock.calls.at(-1) as unknown as [{ data: Array<Record<string, unknown>> }];
      expect(task).toMatchObject({ occurrenceKey: "bank-refund-void:pay-1:cn-1", reviewContext: { refundRequestVoidFollowUp: { refundRequestId: "rr-1", originalTaskId: "task-1", reversedLineId: "line-1" } } });
      expect(task.reviewContext).not.toHaveProperty("bankRefundVoidFollowUp");
    });

    it("MUTATION: the test seam stands in for the payment's switch alone, so it can neither stop a request note nor let it stand for one", async () => {
      classify.mockResolvedValueOnce(requestNote(requestUndo)).mockResolvedValueOnce(requestNote(requestUndo));
      await expect(runBankRefundVoidFollowUp({ paymentNoteWrites: false })).resolves.toMatchObject({ counts: { undone: 1 } });
      expect(transaction).toHaveBeenCalledTimes(1);
    });

    it("MUTATION: a pick and an answer on it are taken while the payment's own are still refused", async () => {
      linkRole = "REFUND_REQUEST_CREDIT_NOTE";
      classify.mockResolvedValue(requestNote({ kind: "unmatched", reason: "no-line", amountCents: 20_000, remainingCents: 20_000 }));
      resolvePicked.mockResolvedValue({ undo: requestUndo, remainingCents: 20_000 });
      await expect(pickRefundForUnmatchedVoid({ linkId: "link-1", lineId: "line-1", actingMemberId: "officer-1" })).resolves.toMatchObject({ followUpTaskId: "follow-up-1" });
      await expect(markUnmatchedBankRefundVoidAnswered({ linkId: "link-1", note: "Checked", actingMemberId: "officer-1" })).resolves.toMatchObject({ paymentId: "pay-1" });
      linkRole = "REFUND_CREDIT_NOTE";
      transaction.mockClear();
      await expect(pickRefundForUnmatchedVoid({ linkId: "link-1", lineId: "line-1", actingMemberId: "officer-1" })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("payment's own refund note") });
      await expect(markUnmatchedBankRefundVoidAnswered({ linkId: "link-1", note: "x", actingMemberId: "officer-1" })).rejects.toMatchObject({ status: 409 });
      expect(transaction).not.toHaveBeenCalled();
    });
  });

  it("a person's pick runs the same undo, in the same order, with the person as its actor; a refused pick moves nothing", async () => {
    process.env.XERO_ENABLE_BANK_REFUND_VOID_WRITES = "true";
    classify.mockResolvedValue(classified({ kind: "unmatched", reason: "no-line", amountCents: 20_000 }));
    resolvePicked.mockResolvedValue({ undo: { amountCents: 15_000, taskId: "task-1", line, refundRequestId: null }, remainingCents: 20_000 });
    await expect(pickRefundForUnmatchedVoid({ linkId: "link-1", lineId: "line-1", actingMemberId: "officer-1" })).resolves.toMatchObject({ followUpTaskId: "follow-up-1" });
    // 5,000 of the note is still to pick: no "picked" marker yet.
    expect(calls).toEqual(["SELECT pg_advisory_xact_lock(1)", "lock-payment:pay-1", "classify", "resolve-pick", "claim", "unwind", "reverse-line", "reconcile", "audit"]);
    expect(unwind).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 15_000 }));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ actorMemberId: "officer-1" }), tx);
    // Money A: the pick is claimed under the note-and-line key, never the nightly undo's per-note key.
    expect(tx.manualRefundTask.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: [expect.objectContaining({ occurrenceKey: "bank-refund-void:pay-1:cn-1:line-1" })] }),
    );

    // The pick that leaves nothing to pick marks the note, its link row taken NOWAIT last.
    calls.length = 0;
    resolvePicked.mockResolvedValue({ undo: { amountCents: 15_000, taskId: "task-1", line, refundRequestId: null }, remainingCents: 15_000 });
    await pickRefundForUnmatchedVoid({ linkId: "link-1", lineId: "line-1", actingMemberId: "officer-1" });
    expect(calls.slice(-3)).toEqual(["audit", 'SELECT 1 FROM "XeroObjectLink" WHERE "id" = ? FOR UPDATE NOWAIT', "marker"]);
    expect(tx.xeroObjectLink.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ metadata: expect.objectContaining({ bankRefundVoid: expect.objectContaining({ outcome: "picked", memberId: "officer-1" }) }) }) }),
    );
    // A note of unreadable amount takes one pick only: that pick marks it.
    calls.length = 0;
    resolvePicked.mockResolvedValue({ undo: { amountCents: 15_000, taskId: "task-1", line, refundRequestId: null }, remainingCents: null });
    await pickRefundForUnmatchedVoid({ linkId: "link-1", lineId: "line-1", actingMemberId: "officer-1" });
    expect(calls.at(-1)).toBe("marker");

    vi.clearAllMocks();
    resolvePicked.mockResolvedValue({ refusal: "line-not-pickable" });
    await expect(pickRefundForUnmatchedVoid({ linkId: "link-1", lineId: "line-x", actingMemberId: "officer-1" })).rejects.toMatchObject({ status: 409 });
    expect(tx.manualRefundTask.createMany).not.toHaveBeenCalled();
    expect(unwind).not.toHaveBeenCalled();
  });

  describe("#5233: a note an operator retired because Xero does not hold it is never called voided", () => {
    const retired = { metadata: { status: "DELETED", retiredNotFoundInXero: { tenantId: "t", organisationName: "Club", actorId: "officer-1", recounted: true } } };
    const summaries = () => (audit.mock.calls as unknown as Array<[{ summary: string }]>).map(([row]) => row.summary);

    it("in the follow-up's reason, its stored context and the undo's audit", async () => {
      classify.mockResolvedValue({ ...classified({ kind: "undo", amountCents: 20_000, taskId: "task-1", line, refundRequestId: null }), link: { ...link, ...retired } });
      await followUpVoidedBankRefundNote("link-1");
      const [{ data: [task] }] = tx.manualRefundTask.createMany.mock.calls.at(-1) as unknown as [{ data: Array<{ reason: string; reviewContext: unknown }> }];
      expect(task.reason).toContain("CN-1 for booking");
      expect(task.reason).toContain("was retired because Xero does not hold it");
      expect(task.reason).not.toContain("voided");
      expect(task.reviewContext).toMatchObject({ bankRefundVoidFollowUp: { retiredNotFoundInXero: true } });
      expect(summaries().at(-1)).toMatch(/^The refund credit note CN-1 on booking .+ was retired because Xero does not hold it; /);
    });

    it("MUTATION (#5678): but one Xero has voided since is a voided note, in its reason, its context and the audit", async () => {
      const voidedSince = { metadata: { ...retired.metadata, status: "VOIDED" } };
      classify.mockResolvedValue({ ...classified({ kind: "undo", amountCents: 20_000, taskId: "task-1", line, refundRequestId: null }), link: { ...link, ...voidedSince } });
      await followUpVoidedBankRefundNote("link-1");
      const [{ data: [task] }] = tx.manualRefundTask.createMany.mock.calls.at(-1) as unknown as [{ data: Array<{ reason: string; reviewContext: unknown }> }];
      expect(task.reason).toContain("voided");
      expect(task.reason).not.toContain("retired");
      expect(task.reviewContext).toMatchObject({ bankRefundVoidFollowUp: { retiredNotFoundInXero: false } });
      expect(summaries().at(-1)).not.toContain("retired");
    });

    it("in a person's answer's audit, and a voided note still reads as voided", async () => {
      process.env.XERO_ENABLE_BANK_REFUND_VOID_WRITES = "true";
      classify.mockResolvedValue({ ...classified({ kind: "unmatched", reason: "paid-another-way", amountCents: 20_000 }), link: { ...link, ...retired } });
      await markUnmatchedBankRefundVoidAnswered({ linkId: "link-1", note: "Checked", actingMemberId: "officer-1" });
      expect(summaries().at(-1)).toMatch(/^The refund credit note CN-1 on booking .+ was retired because Xero does not hold it; answered by a person/);
      classify.mockResolvedValue({ ...classified({ kind: "unmatched", reason: "paid-another-way", amountCents: 20_000 }), link: { ...link, metadata: {} } });
      await markUnmatchedBankRefundVoidAnswered({ linkId: "link-1", note: "Checked", actingMemberId: "officer-1" });
      expect(summaries().at(-1)).toMatch(/^The refund credit note CN-1 on booking .+ was found voided; answered by a person/);
    });

    it("names a note with no number without its Xero id", async () => {
      classify.mockResolvedValue({ ...classified({ kind: "undo", amountCents: 20_000, taskId: "task-1", line, refundRequestId: null }), link: { ...link, xeroObjectNumber: null, metadata: {} } });
      await followUpVoidedBankRefundNote("link-1");
      expect(summaries().at(-1)).toMatch(/^A refund credit note with no number on booking /);
      expect(summaries().at(-1)).not.toContain("cn-1");
    });
  });

  it("a person's answer takes lock(1), then the Payment row, then re-classifies, and refuses a note that has a refund to pick", async () => {
    process.env.XERO_ENABLE_BANK_REFUND_VOID_WRITES = "true";
    classify.mockResolvedValue(classified({ kind: "unmatched", reason: "paid-another-way", amountCents: 20_000 }));
    await markUnmatchedBankRefundVoidAnswered({ linkId: "link-1", note: "Raised CN-9 by hand", actingMemberId: "officer-1" });
    expect(calls.slice(0, 3)).toEqual(["SELECT pg_advisory_xact_lock(1)", "lock-payment:pay-1", "classify"]);
    expect(tx.xeroObjectLink.update).toHaveBeenCalledWith({
      where: { id: "link-1" },
      data: expect.objectContaining({ metadata: expect.objectContaining({ bankRefundVoid: expect.objectContaining({ outcome: "answered", memberId: "officer-1", note: "Raised CN-9 by hand" }) }) }),
    });

    classify.mockResolvedValue(classified({ kind: "handled", by: "answered", followUpTaskId: null }));
    await expect(markUnmatchedBankRefundVoidAnswered({ linkId: "link-1", note: "again", actingMemberId: "officer-1" })).rejects.toMatchObject({ status: 409 });
    // A note with a bank refund to pick takes the pick, never an answer.
    classify.mockResolvedValue(classified({ kind: "unmatched", reason: "no-line", amountCents: 20_000 }));
    pickable.mockResolvedValueOnce([{ lineId: "line-1", taskId: "task-1", amountCents: 20_000 }]);
    await expect(markUnmatchedBankRefundVoidAnswered({ linkId: "link-1", note: "x", actingMemberId: "officer-1" })).rejects.toMatchObject({ status: 409 });
  });
});
