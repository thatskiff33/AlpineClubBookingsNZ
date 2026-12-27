/**
 * Unit proof of what an undo asks and claims of a retired refund note (#5678, `INV-PAY-186`): when a note counts as
 * replaced since it was retired (so counting it again would record one refund twice), the one guarded statement that
 * lifts a retirement, and the live reading written back.
 *
 * The real-database suite (`xero-refund-note-undo-retirement.realdb.test.ts`) proves these against PostgreSQL; here
 * the database and the readers of a payment's other notes are faked at their module boundary, so each refusal is
 * reached on its own. The retirement marker's reader, the answer markers' and the follow-up keys run for real.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  recordedCents: vi.fn(), idSets: vi.fn(), requestNotes: vi.fn(), noteLinks: vi.fn(), blocking: vi.fn(), coverage: vi.fn(), coveredElsewhere: vi.fn(), eligible: vi.fn(), upsert: vi.fn(),
  otherRoleRefunds: vi.fn(), handBackOf: vi.fn(), audit: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/xero-refund-note-status", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-refund-note-status")),
  recordedRefundNoteAmountCents: h.recordedCents, refundNoteIdSets: h.idSets, refundRequestOwnNotes: h.requestNotes, readRefundNoteLinks: h.noteLinks,
}));
vi.mock("@/lib/xero-refund-note-link-repair", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-refund-note-link-repair")), findBlockingRefundCreditNoteOperationId: h.blocking,
}));
vi.mock("@/lib/xero-resolved-in-xero-fences", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-resolved-in-xero-fences")),
  readResolvedRefundCreditNoteCoverage: h.coverage, sumRefundCreditNoteCoverageCents: h.coveredElsewhere,
}));
vi.mock("@/lib/refund-note-eligible-cash", () => ({ resolveRefundNoteEligibleCash: h.eligible }));
vi.mock("@/lib/xero-sync", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-sync")), upsertXeroObjectLink: h.upsert,
}));

vi.mock("@/lib/bank-refund-void-scan", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/bank-refund-void-scan")), bankRefundsOfOtherNotesCents: h.otherRoleRefunds, noteHandBackTaskId: h.handBackOf,
}));
vi.mock("@/lib/audit", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/audit")), createAuditLog: h.audit }));

const claim = await import("@/lib/xero-refund-note-retirement-claim");
const { isStandingRetirement } = await import("@/lib/xero-missing-refund-note");
const { bankRefundVoidFollowUpReviewContext } = await import("@/lib/bank-refund-void-follow-up-copy");
const { bankRefundVoidUndoneOccurrenceKey, isBankRefundVoidFollowUpTask, undoneFollowUpCreditNoteId } = await import("@/lib/bank-refund-void-follow-up-key");
const { rerunnableOperationWhere } = await import("@/lib/xero-active-operation-statuses");
const { paymentRefundNoteCreateRowsWhere } = await import("@/lib/xero-resolved-in-xero-fences");

type Link = import("@/lib/xero-refund-note-retirement-claim").StoredRefundNoteLink;
type FollowUp = { id: string; status: string; amountCents: number | null };
/** A follow-up another note's void raised on the payment. */
type OtherFollowUp = FollowUp & { occurrenceKey: string; reviewContext: unknown };

const RETIRED_AT = "2026-06-30T00:00:00.000Z";
const RETIRED = { tenantId: "tenant-other", organisationName: "Another Club", actorId: "officer-1", recounted: true, retiredAt: RETIRED_AT };

function link(over: Partial<Link> = {}): Link {
  return {
    id: "link-1", localModel: "Payment", localId: "pay-1", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-1", xeroObjectNumber: "CN-0120",
    role: "REFUND_CREDIT_NOTE", active: false, metadata: { status: "DELETED", total: 120, retiredNotFoundInXero: RETIRED },
    createdAt: new Date("2026-06-01T00:00:00.000Z"), ...over,
  };
}
const withMetadata = (extra: Record<string, unknown>) => link({ metadata: { status: "DELETED", total: 120, retiredNotFoundInXero: RETIRED, ...extra } });

/** A transaction client as the claim reads it: the note's follow-ups, the payment's refund detail, and what was recorded since. */
function fakeDb(state: { followUps?: FollowUp[]; otherFollowUps?: OtherFollowUp[]; handBackSince?: boolean; refundedCents?: number | null; newerLink?: boolean; newerResolved?: boolean; changeNotes?: Array<{ metadata: unknown }>; changeCreates?: Array<{ queueType: string | null; requestPayload: unknown }>; payment?: { source: string; xeroRefundCreditNoteId: string | null } | null; claimed?: number } = {}) {
  const db = {
    manualRefundTask: {
      findMany: vi.fn(async ({ select }: { select: { reviewContext?: true } }) => (select.reviewContext ? state.otherFollowUps ?? [] : state.followUps ?? [])),
      findFirst: vi.fn(async () => (state.handBackSince ? { id: "task-hand-back" } : null)),
    },
    paymentTransaction: { aggregate: vi.fn(async () => ({ _sum: { refundedAmountCents: state.refundedCents === undefined ? 12_000 : state.refundedCents } })) },
    xeroObjectLink: { findFirst: vi.fn(async () => (state.newerLink ? { id: "link-newer" } : null)), findMany: vi.fn(async () => state.changeNotes ?? []) },
    xeroSyncOperation: { findFirst: vi.fn(async () => (state.newerResolved ? { id: "op-newer" } : null)), findMany: vi.fn(async () => state.changeCreates ?? []) },
    payment: {
      findUnique: vi.fn(async () => (state.payment === undefined ? { source: "STRIPE", xeroRefundCreditNoteId: null } : state.payment)),
      findUniqueOrThrow: vi.fn(async () => ({ id: "pay-1", bookingId: "booking-1", refundedAmountCents: 12_000, source: state.payment?.source ?? "STRIPE" })),
    },
    $executeRaw: vi.fn(async (..._statement: unknown[]) => state.claimed ?? 1),
  };
  return db;
}
const asTx = (db: ReturnType<typeof fakeDb>) => db as never;
/** The $120 note, asked of a payment that refunded $120 and has no other note. */
const ask = (db: ReturnType<typeof fakeDb>, input: { link?: Link; amountCents?: number; completingTaskId?: string } = {}) =>
  claim.refuseReplacedRetiredNote(asTx(db), { link: input.link ?? link(), amountCents: input.amountCents ?? 12_000, completingTaskId: input.completingTaskId });
const refused = (run: Promise<unknown>) => run.then(() => null, (error: { message: string; status: number }) => ({ message: error.message, status: error.status }));
const REPLACED = (because: string) => ({ status: 409, message: `Credit note CN-0120 was replaced after it was retired: ${because}. Counting it again would record one refund twice, so nothing was changed.` });

beforeEach(() => {
  vi.resetAllMocks();
  h.idSets.mockResolvedValue({ live: new Set<string>(), cancelled: new Set<string>() });
  h.blocking.mockResolvedValue(null);
  h.coverage.mockResolvedValue({ unreadableOperationIds: [] });
  h.coveredElsewhere.mockResolvedValue(0);
  h.eligible.mockResolvedValue({ eligibleCashCents: 12_000 });
  h.requestNotes.mockResolvedValue({ live: false });
  h.noteLinks.mockResolvedValue([]);
  h.otherRoleRefunds.mockResolvedValue(0);
  h.handBackOf.mockResolvedValue(null);
  h.recordedCents.mockResolvedValue(12_000);
});

describe("which links are a standing retirement", () => {
  it("is one the retirement marked that still reads DELETED: an undone one, or one a real void overtook, is not", () => {
    expect(isStandingRetirement(link())).toBe(true);
    expect(isStandingRetirement(withMetadata({ status: "VOIDED" }))).toBe(false);
    expect(isStandingRetirement(link({ metadata: { status: "DELETED", total: 120 } }))).toBe(false);
    expect(isStandingRetirement(link({ metadata: { status: "AUTHORISED", total: 120 } }))).toBe(false);
  });

  it("names a note by its number and says why a retirement no longer stands", () => {
    expect(claim.retiredNoteName("CN-0120")).toBe("Credit note CN-0120");
    expect(claim.retiredNoteName(null)).toBe("This credit note");
    expect(claim.retirementNotStandingMessage(withMetadata({ status: "VOIDED" }))).toBe("Credit note CN-0120 has since been voided in Xero, so its retirement cannot be undone. Nothing was changed.");
    expect(claim.retirementNotStandingMessage(link({ metadata: { status: "AUTHORISED" } }))).toBe("Credit note CN-0120 is not retired here, or its retirement was already undone. Nothing was changed. Refresh the page. If the payment's refunded total looks wrong, open the booking and use Sync from Xero now.");
    expect(claim.retirementNotStandingMessage(null)).toBe("This credit note is not retired here, or its retirement was already undone. Nothing was changed. Refresh the page. If the payment's refunded total looks wrong, open the booking and use Sync from Xero now.");
  });

  it("reads every row of the note bar an account-credit one, in id order", async () => {
    const findMany = vi.fn(async () => [link()]);
    await expect(claim.storedRefundNoteLinks("cn-1", { xeroObjectLink: { findMany } } as never)).resolves.toHaveLength(1);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-1", role: { not: "ACCOUNT_CREDIT_NOTE" } }, orderBy: { id: "asc" },
    }));
  });

  it("finds the note's follow-ups on a payment by its own key and its picks' prefix, never one an undo freed", async () => {
    const db = fakeDb();
    await claim.followUpsOfRetiredNote(asTx(db), link());
    expect(db.manualRefundTask.findMany).toHaveBeenCalledWith({
      where: { paymentId: "pay-1", kind: "CANCELLED_BOOKING_HAND_BACK", OR: [{ occurrenceKey: "bank-refund-void:pay-1:cn-1" }, { occurrenceKey: { startsWith: "bank-refund-void:pay-1:cn-1:" } }] },
      orderBy: { id: "asc" }, select: { id: true, status: true, amountCents: true },
    });
    // The key an undo leaves on the follow-up it closed: still a follow-up's, still names its note, and matches neither filter above.
    const freed = bankRefundVoidUndoneOccurrenceKey("pay-1", "cn-1", "task-1");
    expect(freed).toBe("bank-refund-void:pay-1:cn-1#undone:task-1");
    expect(freed).not.toBe("bank-refund-void:pay-1:cn-1");
    expect(freed.startsWith("bank-refund-void:pay-1:cn-1:")).toBe(false);
    expect(isBankRefundVoidFollowUpTask({ kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: freed })).toBe(true);
    expect(undoneFollowUpCreditNoteId(freed, "pay-1")).toBe("cn-1");
    expect(undoneFollowUpCreditNoteId("bank-refund-void:pay-1:cn-1", "pay-1")).toBeNull();
    expect(undoneFollowUpCreditNoteId("bank-refund-void:pay-1:cn-1:line-1", "pay-1")).toBeNull();
    expect(undoneFollowUpCreditNoteId(freed, "pay-2")).toBeNull();
    expect(undoneFollowUpCreditNoteId(null, "pay-1")).toBeNull();
  });

  it("reads the refund a link records: the raising row's for a payment's own note, else the link's stored figure, else its total in dollars", async () => {
    const db = fakeDb();
    h.recordedCents.mockResolvedValueOnce(12_000);
    await expect(claim.retiredLinkFigureCents(asTx(db), link())).resolves.toBe(12_000);
    expect(h.recordedCents).toHaveBeenCalledWith("pay-1", expect.objectContaining({ id: "link-1" }), db);
    // Nothing recorded for the payment's own note: the note's total, $120.
    h.recordedCents.mockResolvedValueOnce(null);
    await expect(claim.retiredLinkFigureCents(asTx(db), link())).resolves.toBe(12_000);
    // A refund request's and a booking change's link are read from the row itself.
    await expect(claim.retiredLinkFigureCents(asTx(db), link({ role: "REFUND_REQUEST_CREDIT_NOTE", metadata: { amountCents: 4_500, total: 120 } }))).resolves.toBe(4_500);
    await expect(claim.retiredLinkFigureCents(asTx(db), link({ localModel: "BookingModification", role: "MODIFICATION_CREDIT_NOTE", metadata: { total: 80.5 } }))).resolves.toBe(8_050);
    await expect(claim.retiredLinkFigureCents(asTx(db), link({ localModel: "BookingModification", role: "MODIFICATION_CREDIT_NOTE", metadata: {} }))).resolves.toBeNull();
    expect(h.recordedCents).toHaveBeenCalledTimes(2);
  });
});

describe("refuseReplacedRetiredNote: a note replaced since it was retired is never counted again", () => {
  it("lets through the $120 note of a $120 refund nothing has replaced", async () => {
    const db = fakeDb();
    await expect(ask(db)).resolves.toBeUndefined();
    // Its own retired id is among the notes a queued create may still name without blocking.
    h.idSets.mockResolvedValue({ live: new Set(["cn-live"]), cancelled: new Set(["cn-old"]) });
    await ask(db);
    expect(h.blocking).toHaveBeenLastCalledWith("pay-1", db, { ignoreXeroObjectIds: ["cn-1", "cn-old"] });
  });

  it.each([
    ["fresh-note", "an officer had a new credit note made for its refund"],
    ["recorded-in-xero", "an officer recorded another credit note for its refund"],
  ])("MUTATION: refuses once the retired note's follow-up was answered %s", async (outcome, because) => {
    const db = fakeDb();
    expect(await refused(ask(db, { link: withMetadata({ bankRefundVoid: { outcome, at: "2026-06-30T01:00:00.000Z" } }) }))).toEqual(REPLACED(because));
    expect(db.manualRefundTask.findMany).not.toHaveBeenCalled();
  });

  it("MUTATION: a note marked spare is refused while the notes that covered its refund still do, and not after", async () => {
    const spare = () => withMetadata({ bankRefundVoid: { outcome: "spare", at: "2026-06-30T01:00:00.000Z" } });
    h.coveredElsewhere.mockResolvedValue(12_000);
    expect(await refused(ask(fakeDb(), { link: spare() }))).toEqual(REPLACED("this payment's other credit notes already cover its refunds"));
    h.coveredElsewhere.mockResolvedValue(0);
    await expect(ask(fakeDb(), { link: spare() })).resolves.toBeUndefined();
  });

  it("an answer that replaced nothing does not refuse", async () => {
    for (const outcome of ["answered", "picked", "none-needed"]) {
      await expect(ask(fakeDb(), { link: withMetadata({ bankRefundVoid: { outcome, at: "2026-06-30T01:00:00.000Z" } }) })).resolves.toBeUndefined();
    }
  });

  it("MUTATION: refuses a card refund's note an officer answered for in part with another note", async () => {
    expect(await refused(ask(fakeDb(), { link: withMetadata({ cardRefundVoidSettledCents: 5_000 }) }))).toEqual(REPLACED("an officer answered for part of its refund with another credit note"));
    await expect(ask(fakeDb(), { link: withMetadata({ cardRefundVoidSettledCents: 0 }) })).resolves.toBeUndefined();
  });

  it("MUTATION: refuses when an officer answered that the club keeps the refund, and says how to reopen it", async () => {
    const db = fakeDb({ followUps: [{ id: "task-1", status: "DISMISSED", amountCents: 12_000 }] });
    expect(await refused(ask(db))).toEqual({
      status: 409,
      message: "An officer answered that the club keeps the refund Credit note CN-0120 recorded. Put that item back on the queue on the refund list first, then undo the retirement. Nothing was changed.",
    });
  });

  it("MUTATION: refuses when a follow-up was completed with another note, but never counts the one being completed now", async () => {
    const completed = [{ id: "task-1", status: "COMPLETED", amountCents: 12_000 }];
    expect(await refused(ask(fakeDb({ followUps: completed })))).toEqual(REPLACED("its refund was re-confirmed with another credit note"));
    await expect(ask(fakeDb({ followUps: completed }), { completingTaskId: "task-1" })).resolves.toBeUndefined();
  });

  it("MUTATION: refuses while another credit note for the payment is queued, running or could be retried", async () => {
    h.blocking.mockResolvedValue("op-queued");
    expect(await refused(ask(fakeDb()))).toEqual({
      status: 409,
      message: "Another credit note for this payment is waiting to be made in Xero, or its attempt failed and can be retried. Let it finish, or settle it on the Xero operations page, then undo the retirement of CN-0120. Nothing was changed.",
    });
  });

  it("MUTATION: refuses a refund request's note when the request has another live note, and asks nothing more of it otherwise", async () => {
    const request = link({ role: "REFUND_REQUEST_CREDIT_NOTE", metadata: { status: "DELETED", total: 120, refundRequestId: "request-1", retiredNotFoundInXero: RETIRED } });
    const db = fakeDb();
    await expect(ask(db, { link: request })).resolves.toBeUndefined();
    expect(h.requestNotes).toHaveBeenCalledWith("pay-1", "request-1", db);
    expect(h.coverage).not.toHaveBeenCalled();
    h.requestNotes.mockResolvedValue({ live: true });
    expect(await refused(ask(db, { link: request }))).toEqual(REPLACED("its refund request has another credit note"));
  });

  it("refuses when the payment's refund-note coverage cannot be read", async () => {
    h.coverage.mockResolvedValue({ unreadableOperationIds: ["op-bad"] });
    expect(await refused(ask(fakeDb()))).toEqual({ status: 409, message: "Refund-note coverage could not be read. Resolve the Xero operation before undoing. Nothing was changed." });
  });

  it("MUTATION: refuses when, with it, the payment's credit notes would come to more than was refunded", async () => {
    // $120 refunded, and a $120 note already covers it: this $120 note would make $240 of notes.
    h.coveredElsewhere.mockResolvedValue(12_000);
    expect(await refused(ask(fakeDb()))).toEqual(REPLACED("with it, this payment's credit notes would come to more than was refunded"));
    // $200 refunded in two parts, an $80 note covers one: the $120 note fits exactly.
    h.coveredElsewhere.mockResolvedValue(8_000);
    await expect(ask(fakeDb({ refundedCents: 20_000 }))).resolves.toBeUndefined();
    // One cent over does not.
    expect(await refused(ask(fakeDb({ refundedCents: 20_000 }), { amountCents: 12_001 }))).toEqual(REPLACED("with it, this payment's credit notes would come to more than was refunded"));
  });

  it("counts the refund its own open follow-up took back out of the records, which the undo puts back", async () => {
    // The nightly follow-up reversed the $120 bank refund: the detail shows $0 refunded until the item is completed.
    const open = [{ id: "task-1", status: "OPEN", amountCents: 12_000 }];
    await expect(ask(fakeDb({ followUps: open, refundedCents: 0 }), { completingTaskId: "task-other" })).resolves.toBeUndefined();
    h.coveredElsewhere.mockResolvedValue(1);
    expect(await refused(ask(fakeDb({ followUps: open, refundedCents: 0 })))).toEqual(REPLACED("with it, this payment's credit notes would come to more than was refunded"));
  });

  it("MUTATION: with no refund on the payment's own records, refuses on any note recorded since the retirement", async () => {
    h.idSets.mockResolvedValue({ live: new Set(["cn-new"]), cancelled: new Set<string>() });
    h.noteLinks.mockResolvedValue([{ id: "link-new", xeroObjectId: "cn-new" }, { id: "link-dead", xeroObjectId: "cn-dead" }]);
    const quiet = fakeDb({ refundedCents: null });
    await expect(ask(quiet)).resolves.toBeUndefined();
    // Only a LIVE note recorded since the retirement is asked for: a retirement moves the pointer to an older one.
    expect(quiet.xeroObjectLink.findFirst).toHaveBeenCalledWith({ where: { id: { in: ["link-new"] }, createdAt: { gte: new Date(RETIRED_AT) } }, select: { id: true } });
    expect(quiet.xeroSyncOperation.findFirst).toHaveBeenCalledWith({ where: { ...paymentRefundNoteCreateRowsWhere("pay-1"), manuallyResolvedAt: { gte: new Date(RETIRED_AT) } }, select: { id: true } });

    expect(await refused(ask(fakeDb({ refundedCents: null, newerLink: true })))).toEqual(REPLACED("another credit note was recorded for this payment"));
    expect(await refused(ask(fakeDb({ refundedCents: null, newerResolved: true })))).toEqual(REPLACED("another credit note was recorded for this payment"));
  });

  it("measures 'since' from the link's creation for a note retired before retirements recorded when", async () => {
    const old = link({ metadata: { status: "DELETED", total: 120, retiredNotFoundInXero: { ...RETIRED, retiredAt: undefined } } });
    const db = fakeDb({ refundedCents: null });
    h.idSets.mockResolvedValue({ live: new Set(["cn-new"]), cancelled: new Set<string>() });
    await ask(db, { link: old });
    expect(db.xeroObjectLink.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ createdAt: { gte: old.createdAt } }) }));
  });

  describe("a follow-up another note's void raised on the payment", () => {
    // $120 went back once; CN-0121 was a second note for it. CN-0121 was voided, then CN-0120 retired, and the item was raised under CN-0121.
    const other = (over: Partial<OtherFollowUp> = {}): OtherFollowUp => ({
      id: "task-other", status: "OPEN", amountCents: 12_000, occurrenceKey: "bank-refund-void:pay-1:cn-2",
      reviewContext: bankRefundVoidFollowUpReviewContext({ voidedCreditNoteId: "cn-2", voidedCreditNoteNumber: "CN-0121", voidedAt: RETIRED_AT, originalTaskId: "task-refund", reversedLineId: "line-1", retiredNotFoundInXero: false }),
      ...over,
    });

    it("MUTATION: is the same refund only where both notes name one hand-back for one amount", async () => {
      h.handBackOf.mockResolvedValue("task-refund");
      const open = { id: "task-other", status: "OPEN", amountCents: 12_000 };
      await expect(claim.followUpsOfRetiredNote(asTx(fakeDb({ otherFollowUps: [other()] })), link())).resolves.toEqual([open]);
      await expect(claim.openFollowUpsOf(asTx(fakeDb({ otherFollowUps: [other()] })), [link(), link({ id: "link-mod", localModel: "BookingModification" })])).resolves.toEqual([open]);
      await expect(claim.openFollowUpsOf(asTx(fakeDb({ otherFollowUps: [other({ status: "DISMISSED" })] })), [link()])).resolves.toEqual([]);
      for (const different of [other({ amountCents: 8_000 }), other({ amountCents: null }), other({ reviewContext: null })]) {
        await expect(claim.followUpsOfRetiredNote(asTx(fakeDb({ otherFollowUps: [different] })), link())).resolves.toEqual([]);
      }
      h.handBackOf.mockResolvedValue("task-another-refund");
      await expect(claim.followUpsOfRetiredNote(asTx(fakeDb({ otherFollowUps: [other()] })), link())).resolves.toEqual([]);
      // Neither note names a hand-back: no proof.
      h.handBackOf.mockResolvedValue(null);
      const unnamed = other({ reviewContext: bankRefundVoidFollowUpReviewContext({ voidedCreditNoteId: "cn-2", voidedCreditNoteNumber: "CN-0121", voidedAt: RETIRED_AT, originalTaskId: "", reversedLineId: "line-1", retiredNotFoundInXero: false }) });
      await expect(claim.followUpsOfRetiredNote(asTx(fakeDb({ otherFollowUps: [unnamed] })), link())).resolves.toEqual([]);
    });

    it("asks for the item being completed too, and never for the note's own items twice", async () => {
      h.handBackOf.mockResolvedValue("task-refund");
      const db = fakeDb({ otherFollowUps: [other({ occurrenceKey: "bank-refund-void:pay-1:cn-1" }), other({ occurrenceKey: "bank-refund-void:pay-1:cn-1:line-1" }), other({ status: "COMPLETED" })] });
      await expect(claim.followUpsOfRetiredNote(asTx(db), link(), "task-other")).resolves.toEqual([{ id: "task-other", status: "COMPLETED", amountCents: 12_000 }]);
      expect(db.manualRefundTask.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ OR: [{ status: { in: ["OPEN", "DISMISSED"] } }, { id: "task-other" }] }) }));
    });

    it("MUTATION: when it cannot be proved the same refund and the records do not hold both, refuses, names it and says what to do", async () => {
      expect(await refused(ask(fakeDb({ otherFollowUps: [other()], refundedCents: 0 })))).toEqual({ status: 409, message: 'The app cannot tell whether the "Refund to re-confirm" item raised for credit note CN-0121, which is open, is for the same refund as Credit note CN-0120, and the payment\'s records do not hold both, so nothing was changed. If it is the same refund, void CN-0120 in Xero, then answer that item with a new credit note. If they are different refunds, have the payment\'s records checked before undoing.' });
      expect((await refused(ask(fakeDb({ otherFollowUps: [other({ status: "DISMISSED" })], refundedCents: 0 }))))?.message).toContain("which was answered that the club keeps the refund, is for the same refund");
      // The records hold this note's refund beside it: another refund, so no refusal.
      await expect(ask(fakeDb({ otherFollowUps: [other()] }))).resolves.toBeUndefined();
    });
  });

  it("MUTATION: refuses while a hand-back worked out after the retirement is open, and says how to go on", async () => {
    const db = fakeDb({ handBackSince: true });
    const answer = await refused(ask(db));
    expect(answer?.status).toBe(409);
    expect(answer?.message).toMatch(/^A hand-back for booking \S+ was worked out after Credit note CN-0120 was retired, .*Dismiss that item on the refund list \(if it asks why, as "Raised in error"\), undo the retirement, then put the item back on the queue if the member is still owed it\. Nothing was changed\.$/);
    expect(db.manualRefundTask.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: "OPEN", createdAt: { gte: new Date(RETIRED_AT) } }) }));
  });

  describe("a bank payment that also refunded $60 with a note of another role", () => {
    // $120 went back: $60 noted CN-0120, now retired, and $60 for a booking change, with that change's own note.
    const paid = (state: Parameters<typeof fakeDb>[0] = {}) => {
      h.otherRoleRefunds.mockResolvedValue(6_000);
      h.coveredElsewhere.mockResolvedValue(6_000);
      return fakeDb({ refundedCents: 12_000, payment: { source: "INTERNET_BANKING", xeroRefundCreditNoteId: null }, ...state });
    };
    it("MUTATION: the other refund makes no room for a note that was replaced", async () => {
      expect(await refused(ask(paid({ newerLink: true }), { amountCents: 6_000 }))).toEqual(REPLACED("another credit note was recorded for this payment"));
    });
    it("a later refund with its own note leaves room for this one", async () => {
      await expect(ask(paid({ newerLink: true, refundedCents: 18_000 }), { amountCents: 6_000 })).resolves.toBeUndefined();
    });
  });

  describe("a card payment that also gave $80 back as account credit", () => {
    // $200 went back: $120 to the card, $80 as account credit. The refund detail shows $200, and only the $120 needs a refund note.
    const replacedByEqualNote = (state: Parameters<typeof fakeDb>[0] = {}) => {
      h.coveredElsewhere.mockResolvedValue(6_000);
      h.eligible.mockResolvedValue({ eligibleCashCents: 12_000 });
      return fakeDb({ refundedCents: 20_000, ...state });
    };

    it("MUTATION: refuses when a note recorded since the retirement already covers the cash", async () => {
      const db = replacedByEqualNote({ newerLink: true });
      expect(await refused(ask(db))).toEqual(REPLACED("another credit note was recorded for this payment"));
      expect(h.eligible).toHaveBeenCalledWith(expect.objectContaining({ source: "STRIPE" }), db);
      expect(await refused(ask(replacedByEqualNote({ newerResolved: true })))).toEqual(REPLACED("another credit note was recorded for this payment"));
    });

    it("lets it back when nothing was recorded since: its cover stood above the cash before it was retired", async () => {
      await expect(ask(replacedByEqualNote())).resolves.toBeUndefined();
    });

    it("lets it back beside a newer note when the two fit the cash", async () => {
      await expect(ask(replacedByEqualNote({ newerLink: true }), { amountCents: 6_000 })).resolves.toBeUndefined();
    });

    it("never measures a bank payment by its card cash", async () => {
      await expect(ask(replacedByEqualNote({ newerLink: true, payment: { source: "INTERNET_BANKING", xeroRefundCreditNoteId: null } }))).resolves.toBeUndefined();
      expect(h.eligible).not.toHaveBeenCalled();
    });
  });

  describe("a booking change's note", () => {
    const change = (metadata: Record<string, unknown> = {}) => link({ id: "link-mod", localModel: "BookingModification", localId: "mod-1", role: "MODIFICATION_CREDIT_NOTE", metadata: { status: "DELETED", total: 120, retiredNotFoundInXero: RETIRED, ...metadata } });
    const RECORDED = REPLACED("another credit note was recorded for the same booking change");
    const WAITING = {
      status: 409,
      message: "Another credit note for this booking change is waiting to be made in Xero, or its attempt failed and can be retried. Let it finish, or settle it on the Xero operations page, then undo the retirement of CN-0120. Nothing was changed.",
    };

    it("MUTATION: refuses once another note was recorded for the same change, and reads nothing of a payment", async () => {
      const db = fakeDb();
      await expect(ask(db, { link: change() })).resolves.toBeUndefined();
      expect(db.xeroObjectLink.findMany).toHaveBeenCalledWith({
        where: { localModel: "BookingModification", localId: "mod-1", xeroObjectType: "CREDIT_NOTE", role: "MODIFICATION_CREDIT_NOTE", active: true, xeroObjectId: { not: "cn-1" }, createdAt: { gte: new Date(RETIRED_AT) } },
        select: { metadata: true },
      });
      expect(db.manualRefundTask.findMany).not.toHaveBeenCalled();
      expect(h.blocking).not.toHaveBeenCalled();
      expect(await refused(ask(fakeDb({ changeNotes: [{ metadata: {} }] }), { link: change() }))).toEqual(RECORDED);
    });

    it("MUTATION: only a note of the same scope replaces it: a review's share stands beside the edit's own note", async () => {
      const review = { metadata: { reviewTaskId: "review-1" } };
      await expect(ask(fakeDb({ changeNotes: [review] }), { link: change() })).resolves.toBeUndefined();
      await expect(ask(fakeDb({ changeNotes: [{ metadata: {} }] }), { link: change(review.metadata) })).resolves.toBeUndefined();
      await expect(ask(fakeDb({ changeNotes: [{ metadata: { reviewTaskId: "review-2" } }] }), { link: change(review.metadata) })).resolves.toBeUndefined();
      expect(await refused(ask(fakeDb({ changeNotes: [review] }), { link: change(review.metadata) }))).toEqual(RECORDED);
    });

    it("MUTATION: refuses while a create of the same scope could still make a second note for the change", async () => {
      const queued = (requestPayload: Record<string, unknown> = {}, queueType: string | null = "MODIFICATION_CREDIT_NOTE") => fakeDb({ changeCreates: [{ queueType, requestPayload }] });
      const db = queued();
      expect(await refused(ask(db, { link: change() }))).toEqual(WAITING);
      expect(db.xeroSyncOperation.findMany).toHaveBeenCalledWith({
        where: {
          direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "BookingModification", localId: "mod-1",
          AND: [rerunnableOperationWhere(), { OR: [{ xeroObjectId: null }, { xeroObjectId: { not: "cn-1" } }] }],
        },
        select: { queueType: true, requestPayload: true },
      });
      // A row from before queue types were kept could be the change's own note.
      expect(await refused(ask(queued({}, null), { link: change() }))).toEqual(WAITING);
      expect(await refused(ask(queued({ reviewTaskId: "review-1" }), { link: change({ reviewTaskId: "review-1" }) }))).toEqual(WAITING);
      // A review's share, and the change's account-credit note, record something else.
      await expect(ask(queued({ reviewTaskId: "review-1" }), { link: change() })).resolves.toBeUndefined();
      await expect(ask(queued({}, "MODIFICATION_ACCOUNT_CREDIT_NOTE"), { link: change() })).resolves.toBeUndefined();
    });
  });
});

describe("claimRetiredRefundNoteLink: the one statement that lifts a retirement", () => {
  it("takes the marker, the stored DELETED and every void answer's key off a link that is still retired, and leaves a trace of the retirement with its recount owed", async () => {
    const db = fakeDb();
    await expect(claim.claimRetiredRefundNoteLink(asTx(db), link())).resolves.toBeUndefined();
    const [template, ...values] = db.$executeRaw.mock.calls[0]! as unknown as [TemplateStringsArray, ...unknown[]];
    const statement = template.join("?").replace(/\s+/g, " ").trim();
    expect(statement).toBe(`UPDATE "XeroObjectLink" SET "metadata" = ("metadata" - ?::text[]) || jsonb_build_object(?::text, jsonb_build_object( 'retiredAt', "metadata" -> ?::text -> 'retiredAt', 'undoneAt', clock_timestamp()::text, 'recountOwed', true)) WHERE "id" = ? AND upper(btrim("metadata" ->> 'status')) = 'DELETED' AND jsonb_typeof("metadata" -> ?::text) = 'object'`);
    expect(values).toEqual([
      ["retiredNotFoundInXero", "status", "providerUpdatedAt", "bankRefundVoid", "cardRefundVoidShareCents", "cardRefundVoidSettledCents", "cardRefundVoidAskedAgain"],
      "retirementUndone", "retiredNotFoundInXero", "link-1", "retiredNotFoundInXero",
    ]);
  });

  it("MUTATION: refuses when it claimed no row: a second undo, or a void Xero recorded, got there first", async () => {
    expect(await refused(claim.claimRetiredRefundNoteLink(asTx(fakeDb({ claimed: 0 })), link()))).toEqual({
      status: 409, message: "Credit note CN-0120 changed while its retirement was being undone, so nothing was changed. Refresh the page and try again.",
    });
  });
});

describe("the recount an undo owes", () => {
  const undone = (recountOwed: boolean, undoneAt: string) => ({ metadata: { status: "AUTHORISED", retirementUndone: { retiredAt: RETIRED_AT, undoneAt, recountOwed } } });
  it("names the undos still owed one, and clears only those", async () => {
    expect(claim.undoMarksOwedRecount([undone(true, "u-1"), undone(false, "u-2"), { metadata: { status: "AUTHORISED" } }])).toEqual(["u-1"]);
    const db = fakeDb();
    await claim.clearRecountOwed(asTx(db), "cn-1", []);
    expect(db.$executeRaw).not.toHaveBeenCalled();
    await claim.clearRecountOwed(asTx(db), "cn-1", ["u-1"]);
    const [template, ...values] = db.$executeRaw.mock.calls[0]! as unknown as [TemplateStringsArray, ...unknown[]];
    expect(template.join("?").replace(/\s+/g, " ")).toContain(`->> 'undoneAt' = ANY(?::text[])`);
    expect(values).toContainEqual(["u-1"]);
  });
});

describe("recordRetirementUndoneBy: who undid it, with the links", () => {
  it("MUTATION: writes the audit row through the undo's own transaction, naming each retirement it lifts", async () => {
    const db = fakeDb();
    const by = { actorId: "officer-2", reason: "Wrong organisation", bookingId: "booking-1", organisationName: "Example Club", tenantId: "tenant-club" };
    await claim.recordRetirementUndoneBy(asTx(db), by, { creditNoteId: "cn-1", creditNoteNumber: "CN-0120", amountCents: 12_000, status: "AUTHORISED", total: 120, updatedDateUTC: null }, [link()]);
    expect(h.audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: "xero.refund_note.retirement_undone", memberId: "officer-2", targetId: "booking-1",
      metadata: { reason: "Wrong organisation", organisationName: "Example Club", tenantId: "tenant-club", creditNoteId: "cn-1", number: "CN-0120", amountCents: 12_000, retirements: [{ linkId: "link-1", localModel: "Payment", localId: "pay-1", role: "REFUND_CREDIT_NOTE", ...RETIRED }] },
    }), db);
  });
});

describe("reopenRetiredNoteForPicks: a shared note whose undo has more picks to close", () => {
  it("takes off the void answer's marker and nothing else, so the freed refund can be picked again and the retirement still stands", async () => {
    const db = fakeDb();
    await claim.reopenRetiredNoteForPicks(asTx(db), link());
    const [template, ...values] = db.$executeRaw.mock.calls[0]! as unknown as [TemplateStringsArray, ...unknown[]];
    expect(template.join("?").replace(/\s+/g, " ").trim()).toBe(`UPDATE "XeroObjectLink" SET "metadata" = "metadata" - ?::text WHERE "id" = ?`);
    expect(values).toEqual(["bankRefundVoid", "link-1"]);
  });
});

describe("restoreRetiredRefundNoteLink: the live reading written back", () => {
  const live = { creditNoteNumber: "CN-0120", status: "AUTHORISED", total: 120, updatedDateUTC: "2026-06-30T21:15:04.000Z" };
  const liveMetadata = { status: "AUTHORISED", total: 120, appliedAmount: null, remainingCredit: null, providerUpdatedAt: "2026-06-30T21:15:04.000Z" };
  const order: string[] = [];
  beforeEach(() => {
    order.length = 0;
    h.upsert.mockImplementation(async (input: { metadata: Record<string, unknown> }) => {
      order.push("write");
      return { active: true, metadata: input.metadata };
    });
  });

  it("claims the link, then writes it active through the one link writer, keeping the figures it was recorded with", async () => {
    const db = fakeDb();
    db.$executeRaw.mockImplementation(async () => { order.push("claim"); return 1; });
    await claim.restoreRetiredRefundNoteLink(asTx(db), link(), live);
    expect(order).toEqual(["claim", "write"]);
    expect(h.upsert).toHaveBeenCalledWith({
      localModel: "Payment", localId: "pay-1", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-1", xeroObjectNumber: "CN-0120",
      role: "REFUND_CREDIT_NOTE", active: true, metadata: liveMetadata, mergeMetadata: true,
    }, { store: db });
  });

  it("MUTATION: asks whether any link was replaced before it writes the first one, and writes a payment's own first", async () => {
    const change = link({ id: "link-change", localModel: "BookingModification", localId: "mod-1", role: "MODIFICATION_CREDIT_NOTE" });
    const reading = { ...live, amountCents: 12_000 };
    // The booking change has a newer note, and it is listed after the payment's own link.
    await expect(claim.restoreRetiredRefundNoteLinks(asTx(fakeDb({ changeNotes: [{ metadata: {} }] })), [link(), change], reading)).rejects.toMatchObject({ status: 409 });
    expect(h.upsert).not.toHaveBeenCalled();
    await claim.restoreRetiredRefundNoteLinks(asTx(fakeDb()), [change, link()], reading);
    expect(h.upsert.mock.calls.map(([input]) => (input as { localId: string }).localId)).toEqual(["pay-1", "mod-1"]);
  });

  it("MUTATION: the item the caller is closing never reads as the answer that replaced the note's other link on the payment", async () => {
    const request = link({ id: "link-request", role: "REFUND_REQUEST_CREDIT_NOTE" });
    const closing = () => fakeDb({ followUps: [{ id: "task-1", status: "COMPLETED", amountCents: 12_000 }] });
    const reading = { ...live, amountCents: 12_000 };
    await expect(claim.restoreRetiredRefundNoteLinks(asTx(closing()), [request], reading, "task-1")).resolves.toBeUndefined();
    expect(h.upsert).toHaveBeenCalledTimes(1);
    await expect(claim.restoreRetiredRefundNoteLinks(asTx(closing()), [request], reading)).rejects.toMatchObject({ status: 409 });
  });

  it("writes nothing when the claim is lost", async () => {
    await expect(claim.restoreRetiredRefundNoteLink(asTx(fakeDb({ claimed: 0 })), link(), live)).rejects.toMatchObject({ status: 409 });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it("stands a bank payment's note beside the one its pointer moved to, as a note per refund; never a card payment's", async () => {
    await claim.restoreRetiredRefundNoteLink(asTx(fakeDb({ payment: { source: "INTERNET_BANKING", xeroRefundCreditNoteId: "cn-older" } })), link(), live);
    expect(h.upsert).toHaveBeenLastCalledWith(expect.objectContaining({ metadata: { ...liveMetadata, perDelta: true } }), expect.anything());
    for (const payment of [
      { source: "INTERNET_BANKING", xeroRefundCreditNoteId: "cn-1" }, { source: "INTERNET_BANKING", xeroRefundCreditNoteId: null },
      { source: "STRIPE", xeroRefundCreditNoteId: "cn-older" }, null,
    ]) {
      await claim.restoreRetiredRefundNoteLink(asTx(fakeDb({ payment })), link(), live);
      expect(h.upsert).toHaveBeenLastCalledWith(expect.objectContaining({ metadata: liveMetadata }), expect.anything());
    }
  });

  it("reads no payment for a refund request's or a booking change's link", async () => {
    const db = fakeDb({ payment: { source: "INTERNET_BANKING", xeroRefundCreditNoteId: "cn-older" } });
    await claim.restoreRetiredRefundNoteLink(asTx(db), link({ role: "REFUND_REQUEST_CREDIT_NOTE" }), live);
    await claim.restoreRetiredRefundNoteLink(asTx(db), link({ localModel: "BookingModification", localId: "mod-1", role: "MODIFICATION_CREDIT_NOTE" }), live);
    expect(db.payment.findUnique).not.toHaveBeenCalled();
    expect(h.upsert).toHaveBeenLastCalledWith(expect.objectContaining({ localModel: "BookingModification", localId: "mod-1", metadata: liveMetadata }), expect.anything());
  });

  it.each([
    ["left the row inactive", { active: false, metadata: liveMetadata }],
    ["kept a void Xero recorded meanwhile", { active: true, metadata: { ...liveMetadata, status: "VOIDED" } }],
    ["kept a newer reading than the one checked", { active: true, metadata: { ...liveMetadata, status: "PAID", providerUpdatedAt: "2026-06-30T22:00:00.000Z" } }],
  ])("MUTATION: refuses, so the transaction rolls back, when the link writer %s", async (_why, written) => {
    h.upsert.mockResolvedValue(written);
    expect(await refused(claim.restoreRetiredRefundNoteLink(asTx(fakeDb()), link(), live))).toEqual({
      status: 409, message: "Credit note CN-0120 changed while its retirement was being undone, so nothing was changed. Refresh the page and try again.",
    });
  });

  it("orders the links of one transaction: each payment's own first, by payment, then the rest", () => {
    const ordered = claim.inRestoreOrder([
      link({ id: "d", localModel: "BookingModification", localId: "mod-1", role: "MODIFICATION_CREDIT_NOTE" }),
      link({ id: "c", localId: "pay-2" }),
      link({ id: "b", localId: "pay-1", role: "REFUND_REQUEST_CREDIT_NOTE" }),
      link({ id: "a", localId: "pay-1" }),
    ]);
    expect(ordered.map((row) => row.id)).toEqual(["a", "b", "c", "d"]);
  });
});
