/**
 * Unit proof of #5678's service (`undoRefundNoteRetirement`, `INV-PAY-189`): an officer undoes the retirement of a
 * refund credit note Xero holds after all.
 *
 * The real-database suite (`xero-refund-note-undo-retirement.realdb.test.ts`) proves the writes and the races against
 * PostgreSQL; this file proves the service's decisions with the database, Xero, the claim, the follow-up's completion
 * and the recount faked at their module boundary: when it refuses (and that nothing was then written), which door closes
 * an open "Refund to re-confirm", which locks a restore takes and in what order, what it does when another writer acts
 * beside it, and what the audit facts say. The one check of a live note (`checkRefundNoteAgainstPayment`), the
 * retirement marker's reader and the refusal wording run for real. Amounts are dollars as Xero sends them.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Link = {
  id: string; localModel: string; localId: string; xeroObjectType: string; xeroObjectId: string; xeroObjectNumber: string | null;
  role: string; active: boolean; metadata: Record<string, unknown>; createdAt: Date;
};
type Task = { id: string; paymentId: string | null; creditNoteId: string; status: string; amountCents: number | null; kind: string; occurrenceKey: string; reviewContext: unknown };
type ResolveInput = { taskId: string; resolution: string; note: string; actingMemberId: string; bankRefundVoidAnswer: { answer: string; note: { creditNoteId: string; amountCents: number } } };

const h = vi.hoisted(() => ({
  links: [] as Link[],
  tasks: [] as Task[],
  payments: new Map<string, { bookingId: string }>(),
  /** Every write and lock, in the order it happened. */
  calls: [] as string[],
  transactionOptions: [] as unknown[],
  /** Who each recorded undo names, and each owed recount cleared. */
  recordedBy: [] as unknown[],
  recordFails: false,
  decideFails: false,
  cleared: [] as unknown[],
  readerDeps: [] as unknown[],
  requireConnection: vi.fn(), assertTenant: vi.fn(), organisation: vi.fn(), totals: vi.fn(), otherTotals: vi.fn(), reaches: vi.fn(),
  note: vi.fn(), invoice: vi.fn(), expectation: vi.fn(), recount: vi.fn(), resolve: vi.fn(), refuseReplaced: vi.fn(), restore: vi.fn(),
  figure: vi.fn(), allocations: vi.fn(), raisingRow: vi.fn(),
  /** Run each time the restore's transaction takes a Payment row: another writer that committed while it waited. */
  onPaymentLock: null as null | (() => void),
}));

vi.mock("@/lib/prisma", () => ({ prisma: {
  manualRefundTask: { findUnique: async ({ where }: { where: { id: string } }) => h.tasks.find((task) => task.id === where.id) ?? null },
  xeroObjectLink: { findUnique: async ({ where }: { where: { id: string } }) => h.links.find((link) => link.id === where.id) ?? null },
  payment: { findUnique: async ({ where }: { where: { id: string } }) => h.payments.get(where.id) ?? null },
  $transaction: async (run: (tx: unknown) => Promise<unknown>, options: unknown) => {
    h.calls.push("BEGIN");
    h.transactionOptions.push(options);
    const tx = { $executeRaw: async (template: TemplateStringsArray) => { h.calls.push(template.join("?").trim()); return 1; } };
    try {
      const result = await run(tx);
      h.calls.push("COMMIT");
      return result;
    } catch (error) {
      h.calls.push("ROLLBACK");
      throw error;
    }
  },
} }));
vi.mock("@/lib/xero-sync-now", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-sync-now")), requireConnection: h.requireConnection,
}));
vi.mock("@/lib/xero-refund-note-not-found", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-refund-note-not-found")),
  assertTenant: h.assertTenant, missingRefundNoteOrganisation: h.organisation, totals: h.totals, otherTotals: h.otherTotals, paymentIdsTheReadingReaches: h.reaches,
}));
vi.mock("@/lib/xero-refund-note-retirement-claim", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/xero-refund-note-retirement-claim");
  const { readRetirementUndone } = await import("@/lib/xero-missing-refund-note");
  return {
    ...real,
    // The set's restore as the real one runs it: every link asked, then each written in the one order.
    restoreRetiredRefundNoteLinks: async (tx: unknown, links: Link[], note: { amountCents: number }) => {
      for (const link of links) await h.refuseReplaced(tx, { link, amountCents: note.amountCents });
      for (const link of real.inRestoreOrder(links as Parameters<typeof real.inRestoreOrder>[0])) await h.restore(tx, link, note);
    },
    storedRefundNoteLinks: async (creditNoteId: string) => h.links.filter((link) => link.xeroObjectId === creditNoteId).map((link) => structuredClone(link)),
    openFollowUpsOf: async (_db: unknown, retired: Link[]) => h.tasks
      .filter((task) => task.status === "OPEN" && retired.some((link) => link.localModel === "Payment" && link.localId === task.paymentId && link.xeroObjectId === task.creditNoteId))
      .sort((a, b) => (a.id < b.id ? -1 : 1)).map(({ id, status, amountCents }) => ({ id, status, amountCents })),
    recordRetirementUndoneBy: async (_tx: unknown, by: unknown, _note: unknown, lifted: Link[]) => {
      if (h.recordFails) throw new Error("audit log unavailable"); h.recordedBy.push(by); h.calls.push(`record who undid ${lifted.map((link) => link.id).join(", ")}`); },
    clearRecountOwed: async (_db: unknown, links: Link[]) => { h.cleared.push(...links.flatMap(({ id, metadata }) => { const undone = readRetirementUndone(metadata); return undone?.recountOwed ? [[id, undone.undoneAt]] : []; })); },
    refuseReplacedRetiredNote: h.refuseReplaced, retiredLinkFigureCents: h.figure,
  };
});
vi.mock("@/lib/bank-refund-void-answer", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/bank-refund-void-answer")),
  readPaymentHandMadeNoteExpectation: h.expectation, reconcileHandMadeNoteAfterRecording: h.recount,
}));
vi.mock("@/lib/manual-refund-task-resolution", () => ({ resolveManualRefundTask: h.resolve }));
vi.mock("@/lib/payment-transactions", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/payment-transactions")),
  lockPaymentForRefundedTotal: async (_tx: unknown, paymentId: string) => {
    h.calls.push(`lock payment ${paymentId}`);
    h.onPaymentLock?.();
  },
}));
vi.mock("@/lib/xero-inbound/bank-transfer-payment-of-invoice", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-inbound/bank-transfer-payment-of-invoice")), bankTransferPaymentsOfNoteAllocations: h.allocations,
}));
vi.mock("@/lib/xero-inbound/retire-unlisted-credit-note-allocations", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-inbound/retire-unlisted-credit-note-allocations")),
  // The payment is named by the note's own refund link, so no invoice is asked about.
  decideBankTransferRefundedTotal: async (_tx: unknown, target: { id: string; invoiceId: string | null; creditNoteId: string }, linkWritten: boolean) => {
    if (h.decideFails) throw new Error("refunded-total claim lost");
    h.calls.push(`total ${target.id} from ${target.creditNoteId}, invoice ${target.invoiceId}, written ${linkWritten}`);
    return { floorAlert: null, leftUnproven: false };
  },
}));
vi.mock("@/lib/xero-refund-note-status", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-refund-note-status")), readRefundNoteRaisingRow: h.raisingRow,
}));
vi.mock("@/lib/xero-revived-refund-note-reader", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-revived-refund-note-reader")),
  createPinnedXeroReader: (deps: unknown) => {
    h.readerDeps.push(deps);
    return { creditNote: h.note, invoice: h.invoice };
  },
}));
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { undoRefundNoteRetirement, UndoRetirementError } = await import("@/lib/xero-refund-note-undo-retirement");
const { XeroSyncNowError } = await import("@/lib/xero-sync-now");
const { ManualBookingPaymentError } = await import("@/lib/manual-booking-payment-error");
const { LOCK1_HOLDER_TRANSACTION_BUDGET } = await import("@/lib/db-transaction");
const { XERO_CONNECTION_CHANGED_MESSAGE, XeroCreditNoteReaderTenantChangedError } = await import("@/lib/xero-revived-refund-note-reader");
const { bankRefundVoidFollowUpReviewContext } = await import("@/lib/bank-refund-void-follow-up-copy");
const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");

const TENANT = ["tenant", "club"].join("-");
const RETIRED = { tenantId: "tenant-other", organisationName: "Another Club", actorId: "officer-1", recounted: true, retiredAt: "2026-06-30T00:00:00.000Z" };
const retiredMetadata = (dollars = 120) => ({ status: "DELETED", total: dollars, retiredNotFoundInXero: RETIRED });

function link(over: Partial<Link> = {}): Link {
  return {
    id: "link-1", localModel: "Payment", localId: "pay-1", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-1", xeroObjectNumber: "CN-0120",
    role: "REFUND_CREDIT_NOTE", active: false, metadata: retiredMetadata(), createdAt: new Date("2026-06-01T00:00:00.000Z"), ...over,
  };
}
/** A "Refund to re-confirm" the nightly follow-up raised when it took the retired note's bank refund back out. */
function followUp(over: Partial<Task> = {}): Task {
  const paymentId = over.paymentId === undefined ? "pay-1" : over.paymentId;
  return {
    id: "task-1", paymentId, creditNoteId: "cn-1", status: "OPEN", amountCents: 12_000, kind: "CANCELLED_BOOKING_HAND_BACK",
    occurrenceKey: `bank-refund-void:${paymentId}:cn-1:line-1`,
    reviewContext: bankRefundVoidFollowUpReviewContext({ voidedCreditNoteId: "cn-1", voidedCreditNoteNumber: "CN-0120", voidedAt: "2026-06-30T00:00:00.000Z", originalTaskId: "task-0", reversedLineId: "line-1", retiredNotFoundInXero: true, refundRequestId: null }),
    ...over,
  };
}
/** The note as the connected organisation holds it: an approved $120 sales credit note for Sam, against the payment's invoice. */
const liveNote = (over: Record<string, unknown> = {}) => ({
  creditNoteID: "cn-1", creditNoteNumber: "CN-0120", status: "AUTHORISED", type: "ACCRECCREDIT", total: 120, currencyCode: "NZD",
  updatedDateUTC: new Date("2026-06-30T21:15:04.000Z"), contact: { contactID: "contact-sam" }, allocations: [{ invoice: { invoiceID: "inv-1" } }], ...over,
});
/** What lifting a retirement leaves on a link: live again, its marker gone. */
function lift(row: Link) {
  row.active = true;
  row.metadata = { status: "AUTHORISED", total: row.metadata.total };
}
const stored = (id: string) => h.links.find((row) => row.id === id)!;

const undo = (target: { taskId: string } | { linkId: string } = { linkId: "link-1" }, over: Partial<{ confirmedTenantId: string; reason: string }> = {}) =>
  undoRefundNoteRetirement({ target, confirmedTenantId: TENANT, reason: "Retired against the wrong organisation", actorId: "officer-2", format: CLUB_FORMAT_TEST, ...over });
const BY = { actorId: "officer-2", reason: "Retired against the wrong organisation", bookingId: "booking-1", organisationName: "Tokoroa Alpine Club", tenantId: TENANT };
/** The refusal an officer reads, and the audit facts that travel with it. */
async function refusal(run: Promise<unknown>) {
  const error = await run.then(() => null, (thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(UndoRetirementError);
  const { original, audit } = error as InstanceType<typeof UndoRetirementError>;
  return { message: (original as Error).message, status: (original as { status?: number }).status, audit, original };
}
/** Nothing was written: no completion, no transaction, no recount. */
function expectNothingChanged() {
  expect(h.resolve).not.toHaveBeenCalled();
  expect(h.restore).not.toHaveBeenCalled();
  expect(h.calls).toEqual([]);
  expect(h.recount).not.toHaveBeenCalled();
  expect(h.links.every((row) => row.active === false)).toBe(true);
}

beforeEach(() => {
  vi.resetAllMocks();
  h.links = [link()];
  h.tasks = [];
  h.payments = new Map([["pay-1", { bookingId: "booking-1" }], ["pay-2", { bookingId: "booking-2" }]]);
  h.calls = [];
  h.transactionOptions = [];
  h.recordedBy = [];
  h.recordFails = false;
  h.decideFails = false;
  h.cleared = [];
  h.readerDeps = [];
  h.onPaymentLock = null;
  h.organisation.mockResolvedValue({ organisationName: "Tokoroa Alpine Club", tenantId: TENANT });
  h.note.mockResolvedValue(liveNote());
  h.invoice.mockResolvedValue({ invoiceID: "inv-1", currencyCode: "NZD", contact: { contactID: "contact-sam" } });
  h.expectation.mockResolvedValue({ xeroInvoiceId: "inv-1", ownerXeroContactId: "contact-owner" });
  h.figure.mockImplementation(async (_db: unknown, row: Link) => (typeof row.metadata.total === "number" ? Math.round(row.metadata.total * 100) : null));
  h.allocations.mockResolvedValue([]);
  h.raisingRow.mockResolvedValue(null);
  h.reaches.mockResolvedValue(["pay-1"]);
  h.otherTotals.mockResolvedValue(new Map());
  // The payment's refunded total follows its note: $0 while the note is retired and its refund taken back out, $120 once it counts.
  h.totals.mockImplementation(async () => (stored("link-1").active ? { refundedAmountCents: 12_000, coverageCents: 12_000 } : { refundedAmountCents: 0, coverageCents: 0 }));
  h.recount.mockResolvedValue(true);
  h.restore.mockImplementation(async (_tx: unknown, row: Link) => {
    h.calls.push(`restore ${row.id}`);
    lift(stored(row.id));
  });
  h.refuseReplaced.mockResolvedValue(undefined);
  // The follow-up's own completion: it closes the item and, in the same transaction, makes the note count again.
  h.resolve.mockImplementation(async (input: ResolveInput) => {
    const task = h.tasks.find((row) => row.id === input.taskId)!;
    if (task.status !== "OPEN") throw new ManualBookingPaymentError("This item was already resolved.", 409);
    task.status = "COMPLETED";
    h.calls.push(`complete ${task.id}`);
    const open = h.tasks.some((row) => row.paymentId === task.paymentId && row.creditNoteId === task.creditNoteId && row.status === "OPEN");
    if (!open) for (const row of h.links.filter((each) => each.xeroObjectId === task.creditNoteId && (each.localModel !== "Payment" || each.localId === task.paymentId))) lift(row);
    return { ok: true };
  });
});

/** The payment's refunded total decided inside the undo's transaction, by the note's own link. */
const total = (paymentId: string) => `total ${paymentId} from cn-1, invoice null, written true`;

describe("the $120 refund note retired by mistake (#5678, INV-PAY-189)", () => {
  it("closes the open \"Refund to re-confirm\" by its own door, recounts, and says the $120 is refunded once", async () => {
    h.tasks = [followUp()];
    const result = await undo({ taskId: "task-1" });

    expect(h.resolve).toHaveBeenCalledTimes(1);
    expect(h.resolve).toHaveBeenCalledWith({
      taskId: "task-1", resolution: "completed", note: "Retired against the wrong organisation", actingMemberId: "officer-2",
      confirmedAmountCents: null, direction: null, recordedNightPrices: null,
      bankRefundVoidAnswer: { answer: "retirement-undone", by: BY, note: { creditNoteId: "cn-1", creditNoteNumber: "CN-0120", amountCents: 12_000, status: "AUTHORISED", total: 120, updatedDateUTC: "2026-06-30T21:15:04.000Z" } },
    }, CLUB_FORMAT_TEST);
    // The completion restored the link, so the undo opens no transaction of its own.
    expect(h.calls).toEqual(["complete task-1"]);
    expect(h.recount).toHaveBeenCalledWith(
      expect.objectContaining({ creditNoteId: "cn-1", creditNoteNumber: "CN-0120" }),
      { alertKey: "xero-refund-note-undo-retirement", opening: "The retirement of Xero credit note CN-0120 was undone" },
    );
    expect(result).toMatchObject({
      paymentId: "pay-1", bookingId: "booking-1", creditNoteId: "cn-1", number: "CN-0120", amountCents: 12_000, organisationName: "Tokoroa Alpine Club", tenantId: TENANT,
      before: { refundedAmountCents: 0, coverageCents: 0 }, after: { refundedAmountCents: 12_000, coverageCents: 12_000 },
      otherPayments: [], closedTaskIds: ["task-1"], recounted: true,
      message: 'Credit note CN-0120 counts again, for $120.00 refunded. The payment shows $120.00 refunded. The "Refund to re-confirm" item is closed.',
    });
  });

  it("reads the note and the invoice live, pinned to the organisation the officer confirmed, before anything is written", async () => {
    h.tasks = [followUp()];
    h.note.mockImplementation(async () => {
      expect(h.calls).toEqual([]);
      return liveNote();
    });
    await undo({ taskId: "task-1" });
    expect(h.readerDeps).toEqual([{ expectedTenantId: TENANT, workflow: "xeroRefundNoteUndoRetirement" }]);
    expect(h.note).toHaveBeenCalledWith("cn-1");
    expect(h.invoice).toHaveBeenCalledWith("inv-1");
    // Before the read and again after it: a reconnect during the read is caught before the write.
    expect(h.assertTenant.mock.calls).toEqual([[TENANT], [TENANT]]);
    expect(h.requireConnection).toHaveBeenCalledTimes(1);
  });

  it("restores a link no follow-up holds under lock(1), then the Payment row, then the link, and checks again under them", async () => {
    // A card refund's note, or a bank refund's the nightly follow-up has not reached yet: no item is open.
    const result = await undo();
    expect(h.calls).toEqual(["BEGIN", "SELECT pg_advisory_xact_lock(1)", "lock payment pay-1", "restore link-1", total("pay-1"), "record who undid link-1", "COMMIT"]);
    expect(h.recordedBy).toEqual([BY]);
    expect(h.transactionOptions).toEqual([LOCK1_HOLDER_TRANSACTION_BUDGET]);
    expect(h.resolve).not.toHaveBeenCalled();
    // Asked before any transaction (the officer hears a refusal first) and again inside it, with the live amount.
    expect(h.refuseReplaced.mock.calls.map(([, input]) => input.amountCents)).toEqual([12_000, 12_000, 12_000]);
    expect(h.restore).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: "link-1" }), expect.objectContaining({ creditNoteNumber: "CN-0120", status: "AUTHORISED", total: 120 }));
    expect(result).toMatchObject({ closedTaskIds: [], recounted: true });
    expect(result.message).toBe("Credit note CN-0120 counts again, for $120.00 refunded. The payment shows $120.00 refunded.");
  });

  it("restores a note retired on two payments together: both Payment rows in id order, each payment's own link before a booking change's", async () => {
    h.links = [
      link({ id: "link-mod", localModel: "BookingModification", localId: "mod-1", role: "MODIFICATION_CREDIT_NOTE" }),
      link({ id: "link-2", localId: "pay-2" }),
      link(),
    ];
    await undo();
    expect(h.calls).toEqual([
      "BEGIN", "SELECT pg_advisory_xact_lock(1)", "lock payment pay-1", "lock payment pay-2",
      "restore link-1", "restore link-2", "restore link-mod", total("pay-1"), total("pay-2"), "record who undid link-mod, link-2, link-1", "COMMIT",
    ]);
  });

  it("MUTATION: a total that cannot be decided brings nothing back, so no cancel ever reads a live note beside a stale total", async () => {
    h.decideFails = true;
    expect(await refusal(undo())).toMatchObject({ message: "refunded-total claim lost" });
    expect(h.calls).toEqual(["BEGIN", "SELECT pg_advisory_xact_lock(1)", "lock payment pay-1", "restore link-1", "ROLLBACK"]);
    expect(h.recount).not.toHaveBeenCalled();
  });

  it("closes each open item of a note two refunds share, in id order, and counts them", async () => {
    h.tasks = [followUp({ id: "task-2" }), followUp({ id: "task-1" })];
    const result = await undo({ taskId: "task-2" });
    expect(h.calls).toEqual(["complete task-1", "complete task-2"]);
    expect(result.closedTaskIds).toEqual(["task-1", "task-2"]);
    expect(result.message).toContain('2 "Refund to re-confirm" items are closed.');
  });

  it("reports another payment the recount moved, read from the note's turned-off allocations too", async () => {
    h.allocations.mockResolvedValue([{ invoiceId: "inv-9", paymentId: "pay-9" }, { invoiceId: "inv-8", paymentId: null }]);
    h.otherTotals
      .mockResolvedValueOnce(new Map([["pay-9", { refundedAmountCents: 0, coverageCents: 0 }]]))
      .mockResolvedValueOnce(new Map([["pay-9", { refundedAmountCents: 5_000, coverageCents: 5_000 }]]));
    const result = await undo();
    expect(h.allocations).toHaveBeenCalledWith("cn-1", expect.anything(), { includeInactive: true });
    expect(h.otherTotals.mock.calls).toEqual([[["pay-9"]], [["pay-9"]]]);
    expect(result.otherPayments).toEqual([{ paymentId: "pay-9", before: { refundedAmountCents: 0, coverageCents: 0 }, after: { refundedAmountCents: 5_000, coverageCents: 5_000 } }]);
  });

  it("says so when the records are back but the closing check against Xero did not finish", async () => {
    h.recount.mockResolvedValue(false);
    const result = await undo();
    expect(result.recounted).toBe(false);
    expect(result.message).toContain("The app could not finish checking its totals against Xero. Open the booking and use Sync from Xero now.");
    expect(stored("link-1").active).toBe(true);
  });
});

describe("an undo that stopped part way (#5678)", () => {
  /** A link an earlier press brought back. */
  const undone = (recountOwed: boolean) => ({ status: "AUTHORISED", total: 120, retirementUndone: { retiredAt: RETIRED.retiredAt, undoneAt: "u-1", recountOwed } });

  it("MUTATION: who undid it cannot be recorded, so nothing is restored", async () => {
    h.recordFails = true;
    expect(await refusal(undo())).toMatchObject({ message: "audit log unavailable" });
    expect(h.calls).toEqual(["BEGIN", "SELECT pg_advisory_xact_lock(1)", "lock payment pay-1", "restore link-1", total("pay-1"), "ROLLBACK"]);
    expect(h.recount).not.toHaveBeenCalled();
  });

  it("MUTATION: stopped before the recount, a second press only recounts, and clears what was owed once it finished", async () => {
    h.links = [link({ active: true, metadata: undone(true) })];
    h.recount.mockResolvedValueOnce(false);
    expect((await undo()).recounted).toBe(false);
    expect(h.cleared).toEqual([]);
    const result = await undo();
    expect(result).toMatchObject({ recounted: true, closedTaskIds: [], after: { refundedAmountCents: 12_000 } });
    expect(result.message).toBe("Credit note CN-0120 counts again, for $120.00 refunded. The payment shows $120.00 refunded.");
    expect(h.cleared).toEqual([["link-1", "u-1"]]);
    expect(h.calls).toEqual([]);
    // The live note is read and checked again, though nothing is lifted.
    expect(h.note).toHaveBeenCalledTimes(2);
  });

  it("MUTATION: with nothing owed, or the note voided since, a second press is refused", async () => {
    h.links = [link({ active: true, metadata: undone(false) })];
    expect((await refusal(undo())).message).toContain("its retirement was already undone");
    h.links = [link({ metadata: { ...undone(true), status: "VOIDED" } })];
    expect((await refusal(undo())).status).toBe(409);
    expect(h.recount).not.toHaveBeenCalled();
  });

  it("MUTATION: with this payment's note back and another payment's still retired, a second press goes on to that one", async () => {
    h.links = [link({ active: true, metadata: undone(true) }), link({ id: "link-2", localId: "pay-2" })];
    h.tasks = [followUp({ id: "task-2", paymentId: "pay-2" })];
    const result = await undo();
    expect(h.calls).toEqual(["complete task-2"]);
    expect(result).toMatchObject({ paymentId: "pay-2", bookingId: "booking-2", closedTaskIds: ["task-2"] });
    expect(result.message).toContain("It was already back on the booking you chose, so this finished the undo on booking ");
    expect(h.cleared).toEqual([["link-1", "u-1"]]);
  });

  it("MUTATION: with this payment's recount done and another payment's still owed, a second press finishes that one", async () => {
    h.links = [link({ active: true, metadata: undone(false) }), link({ id: "link-2", localId: "pay-2", active: true, metadata: undone(true) })];
    const result = await undo();
    expect(result).toMatchObject({ paymentId: "pay-2", bookingId: "booking-2", recounted: true, recountOnly: true });
    expect(h.calls).toEqual([]);
    expect(h.cleared).toEqual([["link-2", "u-1"]]);
  });

  it("MUTATION: with only the recount left and the note not in this organisation, the officer is told the totals were not checked, not that a retirement stands", async () => {
    h.links = [link({ active: true, metadata: undone(true) })];
    h.note.mockResolvedValue(null);
    const { message } = await refusal(undo());
    expect(message).toContain("so its totals could not be checked. Connect the organisation that holds it, then open the booking and use Sync from Xero now. Nothing was changed.");
    expect(message).not.toContain("retirement stands");
  });
});

describe("the note stopped counting again before the closing check read it", () => {
  const during = (status: string, marked: boolean) => h.recount.mockImplementation(async () => {
    const row = stored("link-1");
    row.active = false;
    row.metadata = { ...(marked ? retiredMetadata() : { total: 120 }), status };
    return true;
  });

  it("MUTATION: says Xero voided it, never that it counts again", async () => {
    h.tasks = [followUp()];
    during("VOIDED", false);
    expect((await undo({ taskId: "task-1" })).message).toBe('Credit note CN-0120 was voided in Xero while its retirement was being undone, so it does not count. Its refund will be asked about again, on the refund list or Stuck States. The payment shows $0.00 refunded. The "Refund to re-confirm" item is closed.');
  });

  it("MUTATION: says it was retired again", async () => {
    during("DELETED", true);
    expect((await undo()).message).toContain("Credit note CN-0120 was retired again while its retirement was being undone, so it does not count.");
  });
});

describe("what an undo refuses, changing nothing", () => {
  it("MUTATION: refuses when Xero is not connected, or is connected to another organisation than the one confirmed", async () => {
    h.requireConnection.mockRejectedValueOnce(new XeroSyncNowError("Xero is not connected.", 409));
    expect(await refusal(undo())).toMatchObject({ status: 409, message: "Xero is not connected.", audit: { paymentId: null, tenantId: TENANT } });
    h.assertTenant.mockRejectedValueOnce(new XeroSyncNowError(XERO_CONNECTION_CHANGED_MESSAGE, 409));
    expect(await refusal(undo())).toMatchObject({ status: 409, message: XERO_CONNECTION_CHANGED_MESSAGE });
    h.organisation.mockResolvedValueOnce({ organisationName: "Another Club", tenantId: "tenant-other" });
    expect(await refusal(undo())).toMatchObject({ status: 409, message: XERO_CONNECTION_CHANGED_MESSAGE, audit: { organisationName: "Another Club" } });
    expect(h.note).not.toHaveBeenCalled();
    expectNothingChanged();
  });

  it("MUTATION: refuses a reconnect to another organisation that landed while the note was being read", async () => {
    h.assertTenant.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new XeroSyncNowError(XERO_CONNECTION_CHANGED_MESSAGE, 409));
    expect(await refusal(undo())).toMatchObject({ status: 409, message: XERO_CONNECTION_CHANGED_MESSAGE, audit: { number: "CN-0120", amountCents: 12_000 } });
    expect(h.note).toHaveBeenCalled();
    expectNothingChanged();
  });

  it("refuses an item that is not about a retired note, and a link that is not a payment's refund note", async () => {
    h.tasks = [followUp({ id: "task-plain", occurrenceKey: "hand-back:pay-1" }), followUp({ id: "task-no-context", reviewContext: null }), followUp({ id: "task-no-payment", paymentId: null })];
    for (const taskId of ["task-missing", "task-plain", "task-no-context", "task-no-payment"]) {
      expect(await refusal(undo({ taskId }))).toMatchObject({ status: 404, message: "This item is not about a retired credit note." });
    }
    h.links = [link({ id: "link-mod", localModel: "BookingModification", localId: "mod-1", role: "MODIFICATION_CREDIT_NOTE" }), link({ id: "link-credit", role: "ACCOUNT_CREDIT_NOTE" }), link({ id: "link-invoice", xeroObjectType: "INVOICE" })];
    for (const linkId of ["link-missing", "link-mod", "link-credit", "link-invoice"]) {
      expect(await refusal(undo({ linkId }))).toMatchObject({ status: 404, message: "Refund-note link not found." });
    }
    expect(h.note).not.toHaveBeenCalled();
    expectNothingChanged();
  });

  it("MUTATION: refuses a note that was never retired, one whose retirement was already undone, and one Xero has since voided", async () => {
    h.links = [link({ active: true, metadata: { status: "AUTHORISED", total: 120 } })];
    expect(await refusal(undo())).toMatchObject({ status: 409, message: "Credit note CN-0120 is not retired here, or its retirement was already undone. Nothing was changed. Refresh the page. If the payment's refunded total looks wrong, open the booking and use Sync from Xero now.", audit: { paymentId: "pay-1", bookingId: "booking-1", creditNoteId: "cn-1", number: "CN-0120" } });
    // A void Xero recorded after the retirement overtook it: the marker is still there, the status is Xero's.
    h.links = [link({ metadata: { ...retiredMetadata(), status: "VOIDED" } })];
    expect(await refusal(undo())).toMatchObject({ status: 409, message: "Credit note CN-0120 has since been voided in Xero, so its retirement cannot be undone. Nothing was changed." });
    // The item's note has no link on its payment at all.
    h.links = [];
    h.tasks = [followUp()];
    expect(await refusal(undo({ taskId: "task-1" }))).toMatchObject({ status: 409, message: "This credit note is not retired here, or its retirement was already undone. Nothing was changed. Refresh the page. If the payment's refunded total looks wrong, open the booking and use Sync from Xero now." });
    expect(h.note).not.toHaveBeenCalled();
    h.links = [link()];
    expectNothingChanged();
  });

  it("MUTATION: refuses a note since replaced by a fresh one, asking every link of the note before Xero is read", async () => {
    h.links = [link(), link({ id: "link-2", localId: "pay-2" })];
    h.refuseReplaced.mockImplementation(async (_db: unknown, input: { link: Link }) => {
      if (input.link.id === "link-2") throw new ManualBookingPaymentError("Credit note CN-0120 was replaced after it was retired: an officer had a new credit note made for its refund. Counting it again would record one refund twice, so nothing was changed.", 409);
    });
    expect(await refusal(undo())).toMatchObject({ status: 409, message: expect.stringContaining("was replaced after it was retired") });
    expect(h.refuseReplaced.mock.calls.map(([, input]) => [input.link.id, input.amountCents])).toEqual([["link-1", 12_000], ["link-2", 12_000]]);
    expect(h.note).not.toHaveBeenCalled();
    expectNothingChanged();
  });

  it.each([
    ["the connected organisation does not hold it", null, "Credit note CN-0120 is not in Tokoroa Alpine Club, the Xero organisation connected now, so its retirement stands. Nothing was changed."],
    ["it is voided there", liveNote({ status: "VOIDED" }), "Credit note CN-0120 is voided in Xero, not approved or paid, so its retirement stands. Nothing was changed."],
    ["it is deleted there", liveNote({ status: "DELETED" }), "Credit note CN-0120 is deleted in Xero, not approved or paid, so its retirement stands. Nothing was changed."],
    ["it is only a draft there", liveNote({ status: "DRAFT" }), "Credit note CN-0120 is draft in Xero, not approved or paid, so its retirement stands. Nothing was changed."],
    ["Xero gives it no status", liveNote({ status: undefined }), "Credit note CN-0120 is not approved in Xero, not approved or paid, so its retirement stands. Nothing was changed."],
    ["it is a supplier's credit note", liveNote({ type: "ACCPAYCREDIT" }), "Credit note CN-0120 is not a sales credit note in Xero, so it does not record a refund to a member."],
    ["it is for another contact", liveNote({ contact: { contactID: "contact-other" } }), "Credit note CN-0120 is for a different contact in Xero than this booking's invoice, so it does not record this refund."],
    ["it is for $100, not the $120 on record", liveNote({ total: 100 }), "is for $100.00 in Xero, not $120.00"],
    ["it is in another currency", liveNote({ currencyCode: "USD" }), "Credit note CN-0120 is in USD in Xero, not NZD"],
    ["it is allocated to an invoice the app never recorded it against", liveNote({ allocations: [{ invoice: { invoiceID: "inv-other" } }] }), "Credit note CN-0120 is allocated to another invoice in Xero, so it does not record this refund."],
  ])("MUTATION: refuses when %s", async (_why, note, message) => {
    h.tasks = [followUp()];
    h.note.mockResolvedValue(note);
    expect(await refusal(undo({ taskId: "task-1" }))).toMatchObject({ status: 409, message: expect.stringContaining(message) });
    expectNothingChanged();
  });

  it("accepts an allocation to an invoice the app itself recorded the note against, however it learned of it", async () => {
    const elsewhere = liveNote({ allocations: [{ invoice: { invoiceID: "inv-1" } }, { invoice: { invoiceID: "inv-2" } }] });
    h.note.mockResolvedValue(elsewhere);
    expect((await refusal(undo())).message).toContain("allocated to another invoice");

    // The link names the invoice it credited.
    h.links = [link({ metadata: { ...retiredMetadata(), creditsInvoiceId: "inv-2" } })];
    await expect(undo()).resolves.toMatchObject({ recounted: true });
    // The row that raised the note names it.
    h.links = [link()];
    h.raisingRow.mockResolvedValueOnce({ requestPayload: { allocation: { invoiceId: "inv-2" } } });
    await expect(undo()).resolves.toMatchObject({ recounted: true });
    expect(h.raisingRow).toHaveBeenLastCalledWith("pay-1", "cn-1", expect.anything());
    // An allocation the inbound sync stored, since turned off by the retirement.
    h.links = [link()];
    h.allocations.mockResolvedValue([{ invoiceId: "inv-2", paymentId: null }]);
    await expect(undo()).resolves.toMatchObject({ recounted: true });
  });

  it("checks the booking owner's contact when the payment has no Xero invoice, and reads no invoice", async () => {
    h.expectation.mockResolvedValue({ xeroInvoiceId: null, ownerXeroContactId: "contact-sam" });
    h.note.mockResolvedValue(liveNote({ allocations: [], currencyCode: undefined }));
    await expect(undo()).resolves.toMatchObject({ amountCents: 12_000 });
    expect(h.invoice).not.toHaveBeenCalled();
    h.links = [link()];
    h.expectation.mockResolvedValue({ xeroInvoiceId: null, ownerXeroContactId: "contact-owner" });
    expect((await refusal(undo())).message).toContain("is for a different contact");
  });

  it("MUTATION: refuses when the organisation holds the note but not this payment's invoice, so whose note it is cannot be checked", async () => {
    h.invoice.mockResolvedValue(null);
    expect(await refusal(undo())).toMatchObject({ status: 409, message: "Tokoroa Alpine Club does not hold this payment's Xero invoice, so the app cannot check whose credit note this is. Check Xero is connected to the club's own organisation. Nothing was changed." });
    expectNothingChanged();
  });

  it("refuses a note with no number, no amount on record, or no payment", async () => {
    h.links = [link({ xeroObjectNumber: null })];
    h.note.mockResolvedValue(liveNote({ creditNoteNumber: undefined }));
    expect(await refusal(undo())).toMatchObject({ status: 409, message: "Xero gives no number for this credit note, so its retirement stands. Nothing was changed." });
    h.links = [link({ metadata: { status: "DELETED", retiredNotFoundInXero: RETIRED } })];
    h.note.mockResolvedValue(liveNote());
    expect(await refusal(undo())).toMatchObject({ status: 409, message: "The app has no amount on record for this credit note to check against Xero, so its retirement stands. Nothing was changed." });
    h.links = [link()];
    h.expectation.mockResolvedValue(null);
    expect(await refusal(undo())).toMatchObject({ status: 404, message: "Payment not found." });
    expectNothingChanged();
  });

  it("MUTATION: refuses a note the app recorded for two different amounts", async () => {
    h.links = [link(), link({ id: "link-2", localId: "pay-2", metadata: retiredMetadata(80) })];
    expect(await refusal(undo())).toMatchObject({ status: 409, message: "Credit note CN-0120 is for $120.00 in Xero, but the app also recorded it for $80.00, so its retirement stands. Nothing was changed." });
    expectNothingChanged();
  });

  it("words a Xero read it could not make for the officer", async () => {
    h.note.mockRejectedValueOnce(new XeroCreditNoteReaderTenantChangedError());
    expect(await refusal(undo())).toMatchObject({ status: 409, message: XERO_CONNECTION_CHANGED_MESSAGE });
    h.note.mockRejectedValueOnce(new Error("Xero could not be reached"));
    expect(await refusal(undo())).toMatchObject({ message: "Xero could not be reached" });
    expectNothingChanged();
  });
});

describe("another writer acting beside the undo", () => {
  it("MUTATION: a follow-up the nightly run raised while the restore waited for its locks is closed by its own door instead", async () => {
    // The first look finds no item; under the locks one is open, so the restore writes nothing and the next look completes it.
    h.onPaymentLock = () => { h.tasks = [followUp()]; };
    const result = await undo();
    expect(h.calls).toEqual(["BEGIN", "SELECT pg_advisory_xact_lock(1)", "lock payment pay-1", "COMMIT", "complete task-1"]);
    expect(h.restore).not.toHaveBeenCalled();
    expect(result.closedTaskIds).toEqual(["task-1"]);
  });

  it("MUTATION: a second payment the note was retired on meanwhile, whose row is not held, is left for the next look", async () => {
    h.onPaymentLock = () => {
      h.onPaymentLock = null;
      h.links.push(link({ id: "link-2", localId: "pay-2" }));
    };
    await undo();
    expect(h.calls).toEqual([
      "BEGIN", "SELECT pg_advisory_xact_lock(1)", "lock payment pay-1", "COMMIT",
      "BEGIN", "SELECT pg_advisory_xact_lock(1)", "lock payment pay-1", "lock payment pay-2", "restore link-1", "restore link-2", total("pay-1"), total("pay-2"), "record who undid link-1, link-2", "COMMIT",
    ]);
  });

  it("MUTATION: a second undo that lost finds nothing retired under the locks and refuses, writing nothing", async () => {
    h.onPaymentLock = () => lift(stored("link-1"));
    const lost = await refusal(undo());
    expect(lost).toMatchObject({ status: 409, message: "Credit note CN-0120 is not retired here, or its retirement was already undone. Nothing was changed. Refresh the page. If the payment's refunded total looks wrong, open the booking and use Sync from Xero now." });
    expect(lost.original).toBeInstanceOf(ManualBookingPaymentError);
    expect(h.calls).toEqual(["BEGIN", "SELECT pg_advisory_xact_lock(1)", "lock payment pay-1", "ROLLBACK"]);
    expect(h.restore).not.toHaveBeenCalled();
    expect(h.recount).not.toHaveBeenCalled();
  });

  it("MUTATION: a replacement recorded while the restore waited is refused under the locks, before any link is claimed", async () => {
    let asked = 0;
    h.refuseReplaced.mockImplementation(async () => {
      asked += 1;
      if (h.calls.includes("BEGIN")) throw new ManualBookingPaymentError("Credit note CN-0120 was replaced after it was retired: an officer recorded another credit note for its refund. Counting it again would record one refund twice, so nothing was changed.", 409);
    });
    expect(await refusal(undo())).toMatchObject({ status: 409, message: expect.stringContaining("was replaced after it was retired") });
    expect(asked).toBe(3);
    expect(h.calls).toEqual(["BEGIN", "SELECT pg_advisory_xact_lock(1)", "lock payment pay-1", "ROLLBACK"]);
    expect(h.restore).not.toHaveBeenCalled();
    expect(h.recount).not.toHaveBeenCalled();
  });

  it("MUTATION: an officer's own answer that closed the item first is not overwritten: the next look says the retirement no longer stands", async () => {
    h.tasks = [followUp()];
    h.resolve.mockImplementationOnce(async () => {
      // Their answer recorded another note for the refund and committed; this completion finds the item closed.
      h.tasks[0]!.status = "COMPLETED";
      h.links = [link({ metadata: { ...retiredMetadata(), status: "VOIDED" } })];
      throw new ManualBookingPaymentError("This item was already resolved.", 409);
    });
    const lost = await refusal(undo({ taskId: "task-1" }));
    expect(lost).toMatchObject({ status: 409, message: "Credit note CN-0120 has since been voided in Xero, so its retirement cannot be undone. Nothing was changed.", audit: { closedTaskIds: [] } });
    expect(h.resolve).toHaveBeenCalledTimes(1);
    expect(h.calls).toEqual([]);
    expect(h.recount).not.toHaveBeenCalled();
  });

  it("a second undo that closed the item first leaves this one to finish what is left, and it still recounts", async () => {
    h.tasks = [followUp()];
    h.links = [link(), link({ id: "link-2", localId: "pay-2" })];
    h.resolve.mockImplementationOnce(async () => {
      h.tasks[0]!.status = "COMPLETED";
      lift(stored("link-1"));
      throw new ManualBookingPaymentError("This item was already resolved.", 409);
    });
    const result = await undo({ taskId: "task-1" });
    expect(h.calls).toEqual(["BEGIN", "SELECT pg_advisory_xact_lock(1)", "lock payment pay-2", "restore link-2", total("pay-2"), "record who undid link-2", "COMMIT"]);
    expect(result.closedTaskIds).toEqual([]);
    expect(h.recount).toHaveBeenCalledTimes(1);
  });

  it("MUTATION: a completion that fails with the item still open is the undo's failure, and what already committed is still recounted", async () => {
    h.tasks = [followUp({ id: "task-1" }), followUp({ id: "task-2" })];
    // $70 of the $120 is back when the second item refuses; another payment the note reaches moved too.
    const cents = (refundedAmountCents: number) => ({ refundedAmountCents, coverageCents: 0 });
    h.totals.mockResolvedValueOnce(cents(0)).mockResolvedValueOnce(cents(7_000));
    h.otherTotals.mockResolvedValueOnce(new Map([["pay-2", cents(0)]])).mockResolvedValueOnce(new Map([["pay-2", cents(5_000)]]));
    const completes = h.resolve.getMockImplementation()!;
    h.resolve.mockImplementationOnce(completes).mockImplementationOnce(async () => {
      throw new ManualBookingPaymentError("This refund cannot be put back on the payment's records, so its credit note's retirement was not undone. Nothing was changed.", 409);
    });
    const failed = await refusal(undo({ taskId: "task-1" }));
    // The officer reads what is done first: the refusal's own "Nothing was changed" is that step's alone.
    expect(failed).toMatchObject({ status: 409, message: `Refresh the page: the undo stopped part way. 1 "Refund to re-confirm" item was closed and stays closed. The step that stopped it changed nothing more: This refund cannot be put back on the payment's records, so its credit note's retirement was not undone. Nothing was changed.`, audit: { closedTaskIds: ["task-1"], recounted: true } });
    expect(h.recount).toHaveBeenCalledTimes(1);

    // The records as they stand after the part that committed travel with the failure (F5 of the review).
    expect(failed.audit).toMatchObject({ before: { refundedAmountCents: 0 }, after: { refundedAmountCents: 7_000, coverageCents: 0 }, otherPayments: [{ paymentId: "pay-2", before: { refundedAmountCents: 0 }, after: { refundedAmountCents: 5_000 } }] });

    // A recount that fails too never hides why the undo stopped.
    h.tasks = [followUp({ id: "task-1" }), followUp({ id: "task-2" })];
    h.recount.mockRejectedValueOnce(new Error("Xero is unavailable"));
    h.resolve.mockImplementationOnce(completes).mockImplementationOnce(async () => { throw new Error("connection reset"); });
    expect(await refusal(undo({ taskId: "task-1" }))).toMatchObject({ message: "connection reset", audit: { closedTaskIds: ["task-1"], recounted: false, after: null } });

    // Any other failure is never read as "someone else closed it".
    h.recount.mockClear();
    h.tasks = [followUp()];
    h.resolve.mockImplementationOnce(async () => { throw new Error("connection reset"); });
    expect(await refusal(undo({ taskId: "task-1" }))).toMatchObject({ message: "connection reset", audit: { closedTaskIds: [] } });
    expect(h.recount).not.toHaveBeenCalled();
  });

  it("MUTATION: gives up, saying so, when the note keeps changing under it, rather than reporting an undo it did not finish", async () => {
    // Each look finds no item, and each restore finds one more payment retired than the rows it holds.
    h.onPaymentLock = () => {
      const extra = h.links.length;
      if (h.calls.at(-2) === "SELECT pg_advisory_xact_lock(1)") h.links.push(link({ id: `link-extra-${extra}`, localId: `pay-extra-${extra}` }));
    };
    const stuck = await refusal(undo());
    expect(stuck).toMatchObject({ status: 409, message: "Credit note CN-0120 kept changing while its retirement was being undone, so the undo may not have finished. Refresh the page and try again." });
    expect(h.calls.filter((call) => call === "BEGIN")).toHaveLength(5);
    expect(h.restore).not.toHaveBeenCalled();
    expect(h.recount).not.toHaveBeenCalled();
  });
});
