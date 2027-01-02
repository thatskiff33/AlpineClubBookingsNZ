/**
 * Unit proof of what an undo asks and claims of a retired refund note (#5678, `INV-PAY-189`): when a note counts as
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
  otherRoleRefunds: vi.fn(), recordedRefunds: vi.fn(), handBackOf: vi.fn(), bankLines: vi.fn(), audit: vi.fn(),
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

vi.mock("@/lib/booking-ledger-read", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/booking-ledger-read")), findPostedSettlementLines: h.bankLines }));
vi.mock("@/lib/bank-refund-void-scan", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/bank-refund-void-scan")), bankRefundsOfOtherNotesCents: h.otherRoleRefunds, recordedBankRefundsCents: h.recordedRefunds, noteHandBackTaskId: h.handBackOf,
}));
vi.mock("@/lib/audit", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/audit")), createAuditLog: h.audit }));

const claim = await import("@/lib/xero-refund-note-retirement-claim");
const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
const { laterCashHandBackOccurrenceKey } = await import("@/lib/late-cash-task-marks");
const { isStandingRetirement } = await import("@/lib/xero-missing-refund-note");
const { bankRefundVoidFollowUpReviewContext } = await import("@/lib/bank-refund-void-follow-up-copy");
const { bankRefundVoidUndoneOccurrenceKey, isBankRefundVoidFollowUpTask, isBankRefundVoidKeyOfNote, undoneFollowUpCreditNoteId } = await import("@/lib/bank-refund-void-follow-up-key");
const { rerunnableOperationWhere } = await import("@/lib/xero-active-operation-statuses");
const { paymentRefundNoteCreateRowsWhere } = await import("@/lib/xero-resolved-in-xero-fences");

type Link = import("@/lib/xero-refund-note-retirement-claim").StoredRefundNoteLink;
type FollowUp = { id: string; status: string; amountCents: number | null };
/** A follow-up another note's void raised on the payment. */
type OtherFollowUp = FollowUp & { occurrenceKey: string; reviewContext: unknown };
/** An open hand-back on the payment: a cancellation's, raised since the retirement, unless it says otherwise. */
type HandBack = { amountCents: number | null; occurrenceKey?: string; createdAt?: Date };
const EDIT_KEY = "edit-refund-hand-back:change-1";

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
function fakeDb(state: { followUps?: FollowUp[]; otherFollowUps?: OtherFollowUp[]; handBacks?: HandBack[]; refundedCents?: number | null; paidCents?: number; handBackCents?: number | null; newerLink?: boolean; newerResolved?: boolean; changeNotes?: Array<{ metadata: unknown }>; changeCreates?: Array<{ queueType: string | null; requestPayload: unknown; correlationKey: string | null }>; payment?: { source: string; xeroRefundCreditNoteId: string | null } | null; claimed?: number } = {}) {
  const db = {
    manualRefundTask: {
      findMany: vi.fn(async ({ select }: { select: { reviewContext?: true; createdAt?: true } }) => {
        // The open hand-backs are the one read that asks when each was raised.
        if (select.createdAt) {
          return (state.handBacks ?? []).map((item, index) => ({
            id: `hand-back-${index}`, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: item.occurrenceKey ?? null, amountCents: item.amountCents,
            createdAt: item.createdAt ?? new Date(RETIRED_AT), booking: { status: "PAID" },
          }));
        }
        return select.reviewContext ? state.otherFollowUps ?? [] : state.followUps ?? [];
      }),
      findUnique: vi.fn(async () => (state.handBackCents === undefined ? null : { amountCents: state.handBackCents })),
    },
    auditLog: { findMany: vi.fn(async (): Promise<Array<{ entityId: string; createdAt: Date }>> => []) },
    paymentTransaction: { aggregate: vi.fn(async () => ({ _sum: { refundedAmountCents: state.refundedCents === undefined ? 12_000 : state.refundedCents } })) },
    xeroObjectLink: { findFirst: vi.fn(async () => (state.newerLink ? { id: "link-newer" } : null)), findMany: vi.fn(async () => state.changeNotes ?? []) },
    xeroSyncOperation: { findFirst: vi.fn(async () => (state.newerResolved ? { id: "op-newer" } : null)), findMany: vi.fn(async () => state.changeCreates ?? []) },
    payment: {
      findUnique: vi.fn(async () => (state.payment === undefined ? { source: "STRIPE", xeroRefundCreditNoteId: null } : state.payment)),
      findMany: vi.fn(async (): Promise<Array<{ id: string; bookingId: string }>> => []),
      findUniqueOrThrow: vi.fn(async () => ({ id: "pay-1", bookingId: "booking-1", amountCents: state.paidCents ?? 20_000, refundedAmountCents: 12_000, source: state.payment?.source ?? "STRIPE" })),
    },
    bookingModification: { findMany: vi.fn(async (): Promise<Array<{ id: string; bookingId: string }>> => []) },
    $executeRaw: vi.fn(async () => state.claimed ?? 1),
  };
  return db;
}
const asTx = (db: ReturnType<typeof fakeDb>) => db as never;
/** The $120 note, asked of a payment that refunded $120 and has no other note. */
const ask = (db: ReturnType<typeof fakeDb>, input: { link?: Link; amountCents?: number; completingTaskId?: string } = {}) =>
  claim.refuseReplacedRetiredNote(asTx(db), { link: input.link ?? link(), amountCents: input.amountCents ?? 12_000, completingTaskId: input.completingTaskId, format: CLUB_FORMAT_TEST });
const refused = (run: Promise<unknown>) => run.then(() => null, (error: { message: string; status: number }) => ({ message: error.message, status: error.status }));
const REPLACED = (because: string) => ({ status: 409, message: `Credit note CN-0120 was replaced after it was retired: ${because}. Counting it again would record one refund twice, so nothing was changed.` });

const REPLACED_BY_ANOTHER = { status: 409, message: `${REPLACED("another credit note was recorded for this payment").message} If it records a refund of its own, have the payment's records checked first.` };

const ALREADY_COVERED = "this payment's other credit notes already cover the refunds its records show";
const LEFT_OUT = "so it may leave out the note's refund";
const TOO_MUCH = "with it, this payment's credit notes would come to more than was refunded";
const CANNOT_COUNT = (because: string) => ({ status: 409, message: `Credit note CN-0120 cannot be counted again: ${because}, so it could record one refund twice. Nothing was changed. If it records a refund of its own, have the payment's records checked first.` });

beforeEach(() => {
  vi.resetAllMocks();
  h.idSets.mockResolvedValue({ live: new Set<string>(), cancelled: new Set<string>() });
  h.blocking.mockResolvedValue(null);
  h.coverage.mockResolvedValue({ unreadableOperationIds: [], countedRows: [] });
  h.coveredElsewhere.mockResolvedValue(0);
  h.eligible.mockResolvedValue({ eligibleCashCents: 12_000 });
  h.requestNotes.mockResolvedValue({ live: false });
  h.noteLinks.mockResolvedValue([]);
  h.otherRoleRefunds.mockResolvedValue(0);
  h.recordedRefunds.mockResolvedValue([]);
  h.handBackOf.mockResolvedValue(null);
  h.bankLines.mockResolvedValue([]);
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

  it("lists a note's open follow-ups in id order, each once, whichever of its payment links reads them", async () => {
    const db = fakeDb({ followUps: [{ id: "task-2", status: "OPEN", amountCents: 7_000 }, { id: "task-1", status: "OPEN", amountCents: 5_000 }, { id: "task-0", status: "COMPLETED", amountCents: 1_000 }] });
    const open = await claim.openFollowUpsOf(asTx(db), [link(), link({ id: "link-request", role: "REFUND_REQUEST_CREDIT_NOTE" }), link({ id: "link-change", localModel: "BookingModification", localId: "mod-1" })]);
    expect(open.map((task) => task.id)).toEqual(["task-1", "task-2"]);
  });

  it("MUTATION: tells the note's own keys on a payment, picks included, from another note's, another payment's and a freed one", () => {
    const own = "bank-refund-void:pay-1:cn-1";
    for (const key of [own, `${own}:line-1`]) expect(isBankRefundVoidKeyOfNote(key, "pay-1", "cn-1")).toBe(true);
    for (const key of [null, `${own}0`, "bank-refund-void:pay-2:cn-1", bankRefundVoidUndoneOccurrenceKey("pay-1", "cn-1", "task-1")]) expect(isBankRefundVoidKeyOfNote(key, "pay-1", "cn-1")).toBe(false);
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
  });

  it("MUTATION: a note marked spare is refused while the notes that covered its refund still do, and not after", async () => {
    const spare = () => withMetadata({ bankRefundVoid: { outcome: "spare", at: "2026-06-30T01:00:00.000Z" } });
    h.coveredElsewhere.mockResolvedValue(12_000);
    expect(await refused(ask(fakeDb(), { link: spare() }))).toEqual(CANNOT_COUNT(ALREADY_COVERED));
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
    // Which hand-back the note names is asked only of a payment's own note.
    expect(h.handBackOf).not.toHaveBeenCalled();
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
    expect(await refused(ask(fakeDb()))).toEqual(CANNOT_COUNT(ALREADY_COVERED));
    // $200 refunded in two parts, an $80 note covers one: the $120 note fits exactly.
    h.coveredElsewhere.mockResolvedValue(8_000);
    await expect(ask(fakeDb({ refundedCents: 20_000 }))).resolves.toBeUndefined();
    // One cent over does not.
    expect(await refused(ask(fakeDb({ refundedCents: 20_000 }), { amountCents: 12_001 }))).toEqual(CANNOT_COUNT(TOO_MUCH));
  });

  it("counts the refund its own open follow-up took back out of the records, which the undo puts back", async () => {
    // The nightly follow-up reversed the $120 bank refund: the detail shows $0 refunded until the item is completed.
    const open = [{ id: "task-1", status: "OPEN", amountCents: 12_000 }];
    const bank = { followUps: open, refundedCents: 0, payment: { source: "INTERNET_BANKING", xeroRefundCreditNoteId: null } };
    await expect(ask(fakeDb(bank), { completingTaskId: "task-other" })).resolves.toBeUndefined();
    h.coveredElsewhere.mockResolvedValue(1);
    expect(await refused(ask(fakeDb(bank)))).toEqual(CANNOT_COUNT(TOO_MUCH));
  });

  it("MUTATION: with no refund on the payment's own records, refuses on any note recorded since the retirement", async () => {
    h.eligible.mockResolvedValue({ eligibleCashCents: 0 });
    h.idSets.mockResolvedValue({ live: new Set(["cn-new"]), cancelled: new Set<string>() });
    h.noteLinks.mockResolvedValue([{ id: "link-new", xeroObjectId: "cn-new" }, { id: "link-dead", xeroObjectId: "cn-dead" }]);
    const quiet = fakeDb({ refundedCents: null });
    await expect(ask(quiet)).resolves.toBeUndefined();
    // Only a LIVE note recorded since the retirement is asked for: a retirement moves the pointer to an older one.
    expect(quiet.xeroObjectLink.findFirst).toHaveBeenCalledWith({ where: { id: { in: ["link-new"] }, createdAt: { gte: new Date(RETIRED_AT) } }, select: { id: true } });
    expect(quiet.xeroSyncOperation.findFirst).toHaveBeenCalledWith({ where: { ...paymentRefundNoteCreateRowsWhere("pay-1"), manuallyResolvedAt: { gte: new Date(RETIRED_AT) } }, select: { id: true } });

    expect(await refused(ask(fakeDb({ refundedCents: null, newerLink: true })))).toEqual(REPLACED_BY_ANOTHER);
    expect(await refused(ask(fakeDb({ refundedCents: null, newerResolved: true })))).toEqual(REPLACED_BY_ANOTHER);
  });

  it("measures 'since' from the link's creation for a note retired before retirements recorded when", async () => {
    h.eligible.mockResolvedValue({ eligibleCashCents: 0 });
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
      reviewContext: bankRefundVoidFollowUpReviewContext({ voidedCreditNoteId: "cn-2", voidedCreditNoteNumber: "CN-0121", voidedAt: RETIRED_AT, originalTaskId: "task-refund", reversedLineId: "line-1", retiredNotFoundInXero: false, refundRequestId: null }),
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
      const unnamed = other({ reviewContext: bankRefundVoidFollowUpReviewContext({ voidedCreditNoteId: "cn-2", voidedCreditNoteNumber: "CN-0121", voidedAt: RETIRED_AT, originalTaskId: "", reversedLineId: "line-1", retiredNotFoundInXero: false, refundRequestId: null }) });
      await expect(claim.followUpsOfRetiredNote(asTx(fakeDb({ otherFollowUps: [unnamed] })), link())).resolves.toEqual([]);
    });

    it("MUTATION (#4391): a refund request's item is about that request's notes only, by the request, and never in doubt beside a payment's own note", async () => {
      const ofRequest = (refundRequestId: string, over: Partial<OtherFollowUp> = {}) => other({
        reviewContext: bankRefundVoidFollowUpReviewContext({ voidedCreditNoteId: "cn-2", voidedCreditNoteNumber: "CN-0121", voidedAt: RETIRED_AT, originalTaskId: "task-request", reversedLineId: "line-1", retiredNotFoundInXero: false, refundRequestId }), ...over,
      });
      const requestLink = link({ role: "REFUND_REQUEST_CREDIT_NOTE", metadata: { status: "DELETED", total: 120, refundRequestId: "rr-1", retiredNotFoundInXero: RETIRED } });
      await expect(claim.followUpsOfRetiredNote(asTx(fakeDb({ otherFollowUps: [ofRequest("rr-1")] })), requestLink)).resolves.toEqual([{ id: "task-other", status: "OPEN", amountCents: 12_000 }]);
      for (const different of [ofRequest("rr-2"), other()]) {
        await expect(claim.followUpsOfRetiredNote(asTx(fakeDb({ otherFollowUps: [different] })), requestLink)).resolves.toEqual([]);
      }
      // The records hold nothing for the payment's note: a payment item would be refused as maybe the same refund, a request's is not one.
      h.eligible.mockResolvedValue({ eligibleCashCents: 0 });
      expect(await refused(ask(fakeDb({ otherFollowUps: [other()], refundedCents: 0 })))).toMatchObject({ message: expect.stringContaining("cannot tell whether") });
      expect(await refused(ask(fakeDb({ otherFollowUps: [ofRequest("rr-1")], refundedCents: 0 })))).toBeNull();
    });

    it("asks for the item being completed too, and never for the note's own items twice", async () => {
      h.handBackOf.mockResolvedValue("task-refund");
      const db = fakeDb({ otherFollowUps: [other({ occurrenceKey: "bank-refund-void:pay-1:cn-1" }), other({ occurrenceKey: "bank-refund-void:pay-1:cn-1:line-1" }), other({ status: "COMPLETED" })] });
      await expect(claim.followUpsOfRetiredNote(asTx(db), link(), "task-other")).resolves.toEqual([{ id: "task-other", status: "COMPLETED", amountCents: 12_000 }]);
      expect(db.manualRefundTask.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ OR: [{ status: { in: ["OPEN", "DISMISSED"] } }, { id: "task-other" }] }) }));
    });

    it("MUTATION: when it cannot be proved the same refund and the records do not hold both, refuses, names it and says what to do", async () => {
      h.eligible.mockResolvedValue({ eligibleCashCents: 0 });
      expect(await refused(ask(fakeDb({ otherFollowUps: [other()], refundedCents: 0 })))).toEqual({ status: 409, message: 'The app cannot tell whether the "Refund to re-confirm" item raised for credit note CN-0121, which is open, is for the same refund as Credit note CN-0120, and the payment\'s records do not hold both, so nothing was changed. If it is the same refund, void CN-0120 in Xero, then answer that item with a new credit note. If they are different refunds, have the payment\'s records checked before undoing.' });
      expect((await refused(ask(fakeDb({ otherFollowUps: [other({ status: "DISMISSED" })], refundedCents: 0 }))))?.message).toContain("which was answered that the club keeps the refund, is for the same refund");
      // The records hold this note's refund beside it: another refund, so no refusal.
      h.eligible.mockResolvedValue({ eligibleCashCents: 12_000 });
      await expect(ask(fakeDb({ otherFollowUps: [other()] }))).resolves.toBeUndefined();
    });

    it("MUTATION: when that other note is only retired here, sends the officer to undo its retirement, never to a new note", async () => {
      h.eligible.mockResolvedValue({ eligibleCashCents: 0 });
      const told = async (row: Link) => (await refused(ask(fakeDb({ otherFollowUps: [other()], refundedCents: 0, changeNotes: [row] }))))?.message;
      const otherNote = { id: "link-2", xeroObjectId: "cn-2", xeroObjectNumber: "CN-0121" };
      const retired = await told(link(otherNote));
      expect(retired).toContain("If it is the same refund, undo the retirement of CN-0121 instead, and void CN-0120 in Xero if it is a duplicate.");
      expect(retired).not.toContain("new credit note");
      // Voided in Xero, or retired on another payment alone: undoing it is no way on here.
      for (const row of [link({ ...otherNote, metadata: { status: "VOIDED", retiredNotFoundInXero: RETIRED } }), link({ ...otherNote, localId: "pay-2" })]) {
        expect(await told(row)).toContain("void CN-0120 in Xero, then answer that item with a new credit note.");
      }
    });

    it("MUTATION: where the note that answered for this one has since been voided, the refusal names that note's open item and the way on", async () => {
      const answered = withMetadata({ bankRefundVoid: { outcome: "recorded-in-xero", at: "2026-06-30T01:00:00.000Z" } });
      const WAY_ON = ' The "Refund to re-confirm" item raised for credit note CN-0121 is open. If it is for the same refund, void CN-0120 in Xero, then answer that item with a new credit note.';
      const because = REPLACED("an officer recorded another credit note for its refund");
      expect(await refused(ask(fakeDb({ otherFollowUps: [other()] }), { link: answered }))).toEqual({ ...because, message: because.message + WAY_ON });
      const otherRetired = await refused(ask(fakeDb({ otherFollowUps: [other()], changeNotes: [link({ id: "link-2", xeroObjectId: "cn-2", xeroObjectNumber: "CN-0121" })] as never }), { link: answered }));
      expect(otherRetired?.message).toContain("If it is for the same refund, undo the retirement of CN-0121 instead, and void CN-0120 in Xero if it is a duplicate.");
      expect(await refused(ask(fakeDb({ otherFollowUps: [other({ status: "DISMISSED" })] }), { link: answered }))).toEqual(because);
      const completed = REPLACED("its refund was re-confirmed with another credit note");
      expect(await refused(ask(fakeDb({ followUps: [{ id: "task-1", status: "COMPLETED", amountCents: 12_000 }], otherFollowUps: [other()] })))).toEqual({ ...completed, message: completed.message + WAY_ON });
    });
  });

  it("MUTATION: refuses while a hand-back worked out after the retirement is open, and says how to go on", async () => {
    // Nothing on record but the note itself: $120.00 of the $200.00 paid, so $80.00 fits.
    const bank = { handBacks: [{ amountCents: 8_000 }], payment: { source: "INTERNET_BANKING", xeroRefundCreditNoteId: null } };
    const answer = await refused(ask(fakeDb({ ...bank, refundedCents: 0 })));
    expect(answer?.status).toBe(409);
    expect(answer?.message).toMatch(/^Credit note CN-0120 cannot be counted again yet: a hand-back of \$80\.00 for cancelled booking \S+ was put on the refund list after the note was retired and is still open, so it may leave out the note's refund\. .*Nothing was changed\.$/);
    // One raised the moment before it was retired is right, and so is a later bank transfer's own, worked out from the new cash.
    await expect(ask(fakeDb({ ...bank, refundedCents: 0, handBacks: [{ amountCents: 8_000, createdAt: new Date(Date.parse(RETIRED_AT) - 1) }] }))).resolves.toBeUndefined();
    await expect(ask(fakeDb({ ...bank, refundedCents: 0, handBacks: [{ amountCents: 8_000, occurrenceKey: laterCashHandBackOccurrenceKey("pay-1", 32_000, null) }] }))).resolves.toBeUndefined();
    // The records hold this note's refund: whatever is left to refund was worked out with it counted.
    await expect(ask(fakeDb(bank))).resolves.toBeUndefined();
    // A refund request's own note has no such measure, so it is always asked about.
    const request = link({ role: "REFUND_REQUEST_CREDIT_NOTE" });
    expect((await refused(ask(fakeDb(bank), { link: request })))?.message).toContain(LEFT_OUT);
    // But never on a card payment, whose total is Stripe's with the note or without it.
    await expect(ask(fakeDb({ handBacks: bank.handBacks }), { link: request })).resolves.toBeUndefined();
    // Retired before retirements recorded when: the item may be the older of the two.
    const undated = link({ metadata: { status: "DELETED", total: 120, retiredNotFoundInXero: { ...RETIRED, retiredAt: undefined } } });
    expect((await refused(ask(fakeDb({ ...bank, refundedCents: 0 }), { link: undated })))?.message).toMatch(/for cancelled booking \S+ may have been put on the refund list after /);
  });

  describe("a bank refund the app knew only from this note, beside a $50 refund with its own note", () => {
    const beside = (state: Parameters<typeof fakeDb>[0] = {}) => {
      h.coveredElsewhere.mockResolvedValue(5_000);
      h.recordedRefunds.mockResolvedValue([5_000]);
      return fakeDb({ refundedCents: 5_000, payment: { source: "INTERNET_BANKING", xeroRefundCreditNoteId: null }, ...state });
    };
    it("comes back", async () => {
      await expect(ask(beside())).resolves.toBeUndefined();
    });
    it.each<[string, () => ReturnType<typeof fakeDb>, string]>([
      ["it names a hand-back", () => { h.handBackOf.mockResolvedValue("task-refund"); return beside(); }, ALREADY_COVERED],
      ["a refund on record is for its amount", () => { const db = beside(); h.recordedRefunds.mockResolvedValue([5_000, 12_000]); return db; }, ALREADY_COVERED],
      ["another live note's amount cannot be read", () => { h.idSets.mockResolvedValue({ live: new Set(["cn-live"]), cancelled: new Set() }); h.noteLinks.mockResolvedValue([{ id: "link-live", xeroObjectId: "cn-live" }]); h.recordedCents.mockResolvedValue(null); return beside(); }, ALREADY_COVERED],
      ["another live note is for its amount", () => { h.idSets.mockResolvedValue({ live: new Set(["cn-live"]), cancelled: new Set() }); h.noteLinks.mockResolvedValue([{ id: "link-live", xeroObjectId: "cn-live" }]); return beside(); }, ALREADY_COVERED],
      ["a note recorded by hand is for its amount", () => { h.coverage.mockResolvedValue({ unreadableOperationIds: [], countedRows: [{ amountCents: 12_000 }] }); return beside(); }, ALREADY_COVERED],
      ["the payment's refunds come to its amount", () => { const db = beside({ refundedCents: 12_000 }); h.coveredElsewhere.mockResolvedValue(12_000); return db; }, ALREADY_COVERED],
      ["the other notes leave part of a refund on record without a note", () => { const db = beside(); h.coveredElsewhere.mockResolvedValue(4_000); return db; }, TOO_MUCH],
      ["it was paid by card, whose refunds Stripe lists", () => { const db = beside({ payment: undefined }); h.eligible.mockResolvedValue({ eligibleCashCents: 5_000 }); return db; }, ALREADY_COVERED],
      ["it would show more refunded than was paid", () => beside({ paidCents: 16_999 }), "with it, this payment would show more refunded than was paid"],
      ["its own item is still open", () => beside({ followUps: [{ id: "task-1", status: "OPEN", amountCents: null }] }), ALREADY_COVERED],
    ])("MUTATION: not when %s", async (_name, state, because) => {
      expect(await refused(ask(state()))).toEqual(CANNOT_COUNT(because));
    });
    it("MUTATION: comes back beside that refund's note recorded since; where the notes already pass the refunds on record, only if that note names its refund", async () => {
      h.idSets.mockResolvedValue({ live: new Set(["cn-newer"]), cancelled: new Set() });
      h.noteLinks.mockResolvedValue([{ id: "link-newer", xeroObjectId: "cn-newer" }]);
      h.recordedCents.mockResolvedValue(5_000);
      await expect(ask(beside({ newerLink: true }))).resolves.toBeUndefined();
      const above = () => { const db = beside({ newerLink: true }); h.coveredElsewhere.mockResolvedValue(5_001); return db; };
      expect(await refused(ask(above()))).toEqual(REPLACED_BY_ANOTHER);
      h.handBackOf.mockImplementation(async (_db: unknown, _id: unknown, note: { xeroObjectId: string }) => (note.xeroObjectId === "cn-newer" ? "task-separate" : null));
      const answersItsRefund = above();
      answersItsRefund.xeroObjectLink.findFirst.mockResolvedValue(null);
      await expect(ask(answersItsRefund)).resolves.toBeUndefined();
      expect(answersItsRefund.xeroObjectLink.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { in: [] } }) }));
      // The same of one an officer resolved by hand since.
      h.noteLinks.mockResolvedValue([]);
      const byHand = (handBackTaskId: string | null) => { const db = above(); db.xeroObjectLink.findFirst.mockResolvedValue(null); h.coverage.mockResolvedValue({ unreadableOperationIds: [], countedRows: [{ operationId: "op-newer", handBackTaskId, amountCents: 5_000 }] }); return db; };
      const resolvedSince = byHand(null);
      resolvedSince.xeroSyncOperation.findFirst.mockResolvedValue({ id: "op-newer" });
      expect(await refused(ask(resolvedSince))).toEqual(REPLACED_BY_ANOTHER);
      expect(resolvedSince.xeroSyncOperation.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { in: ["op-newer"] } }) }));
      const answersItsOwn = byHand("task-separate");
      await expect(ask(answersItsOwn)).resolves.toBeUndefined();
      expect(answersItsOwn.xeroSyncOperation.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { in: [] } }) }));
    });
    it("MUTATION: comes back beside another note's open item for a different amount, counted towards what was paid", async () => {
      const item = (amountCents: number | null) => ({ otherFollowUps: [{ id: "task-other", status: "OPEN", amountCents, occurrenceKey: "bank-refund-void:pay-1:cn-2", reviewContext: null }] });
      await expect(ask(beside(item(3_000)))).resolves.toBeUndefined();
      expect(await refused(ask(beside(item(3_001))))).toEqual(CANNOT_COUNT("with it, this payment would show more refunded than was paid"));
      for (const amount of [12_000, null]) expect((await refused(ask(beside(item(amount)))))?.message).toContain("The app cannot tell whether the");
    });
    it("MUTATION: a booking change's refund on the payment counts towards what was paid", async () => {
      const withChange = (paidCents: number) => { h.otherRoleRefunds.mockResolvedValue(3_000); return beside({ refundedCents: 8_000, paidCents }); };
      await expect(ask(withChange(20_000))).resolves.toBeUndefined();
      expect(await refused(ask(withChange(19_999)))).toEqual(CANNOT_COUNT("with it, this payment would show more refunded than was paid"));
    });
    it("MUTATION: nor while a hand-back raised since is open", async () => {
      expect((await refused(ask(beside({ handBacks: [{ amountCents: 1_000 }] }))))?.message).toContain(LEFT_OUT);
    });
  });

  describe("a booking edit's open hand-back", () => {
    // $400 paid by bank transfer; the $120 this note records is missing from the refunds while it is retired.
    const bank = { payment: { source: "INTERNET_BANKING", xeroRefundCreditNoteId: null }, paidCents: 40_000 };
    const PAST_PAID = "would give back more than was paid";
    it("MUTATION: refuses one that, with the note, would pass what was paid by a cent, and lets one that fits through", async () => {
      await expect(ask(fakeDb({ ...bank, refundedCents: 0, handBacks: [{ amountCents: 28_000, occurrenceKey: EDIT_KEY }] }))).resolves.toBeUndefined();
      const answer = await refused(ask(fakeDb({ ...bank, refundedCents: 0, handBacks: [{ amountCents: 28_001, occurrenceKey: EDIT_KEY }] })));
      expect(answer?.status).toBe(409);
      expect(answer?.message).toContain("a refund of $280.01 from a change to booking");
      expect(answer?.message).toContain("come to $120.00 of the $400.00 paid");
      expect(answer?.message).toContain(PAST_PAID);
    });
    it("MUTATION: counts the note once where the records already hold its refund", async () => {
      await expect(ask(fakeDb({ ...bank, refundedCents: 12_000, handBacks: [{ amountCents: 28_000, occurrenceKey: EDIT_KEY }] }))).resolves.toBeUndefined();
      expect((await refused(ask(fakeDb({ ...bank, refundedCents: 12_000, handBacks: [{ amountCents: 28_001, occurrenceKey: EDIT_KEY }] }))))?.message).toContain(PAST_PAID);
    });
    it("MUTATION: counts a refund request's note as nothing more, for its refund is on record as the request's", async () => {
      const request = link({ role: "REFUND_REQUEST_CREDIT_NOTE" });
      h.otherRoleRefunds.mockResolvedValue(12_000);
      await expect(ask(fakeDb({ ...bank, refundedCents: 12_000, handBacks: [{ amountCents: 28_000, occurrenceKey: EDIT_KEY }] }), { link: request })).resolves.toBeUndefined();
      expect((await refused(ask(fakeDb({ ...bank, refundedCents: 12_000, handBacks: [{ amountCents: 28_001, occurrenceKey: EDIT_KEY }] }), { link: request })))?.message).toContain(PAST_PAID);
    });
    it("MUTATION: asks the same of every other open hand-back, raised before the retirement or since", async () => {
      const older = (amountCents: number) => fakeDb({ ...bank, refundedCents: 0, handBacks: [{ amountCents, createdAt: new Date("2026-06-15T00:00:00.000Z") }] });
      await expect(ask(older(28_000))).resolves.toBeUndefined();
      expect((await refused(ask(older(28_001))))?.message).toContain("a hand-back of $280.01 for cancelled booking");
      expect((await refused(ask(fakeDb({ ...bank, refundedCents: 12_000, handBacks: [{ amountCents: 28_001 }] }))))?.message).toContain(PAST_PAID);
    });
    it("MUTATION: is never asked of a card payment", async () => {
      await expect(ask(fakeDb({ paidCents: 40_000, handBacks: [{ amountCents: 40_000, occurrenceKey: EDIT_KEY }] }))).resolves.toBeUndefined();
    });
  });

  describe("a note that names its own hand-back, beside an older $30 note known only from itself", () => {
    // $120 went back and is on record; the $30 note stood beside it before CN-0120 was retired by mistake.
    const older = { id: "link-older", xeroObjectId: "cn-older", xeroObjectNumber: "CN-0150" };
    const beside = (state: Parameters<typeof fakeDb>[0] = {}, olderCents: number | null = 3_000) => {
      h.coveredElsewhere.mockResolvedValue(olderCents ?? 0);
      h.recordedRefunds.mockResolvedValue([12_000]);
      h.idSets.mockResolvedValue({ live: new Set([older.xeroObjectId]), cancelled: new Set<string>() });
      h.noteLinks.mockResolvedValue([older]);
      h.recordedCents.mockResolvedValue(olderCents);
      h.handBackOf.mockImplementation(async (_db: unknown, _id: unknown, note: { xeroObjectId: string }) => (note.xeroObjectId === "cn-1" ? "task-refund" : null));
      return fakeDb({ refundedCents: 12_000, handBackCents: 12_000, payment: { source: "INTERNET_BANKING", xeroRefundCreditNoteId: null }, ...state });
    };
    it("MUTATION: comes back, as the notes stood before", async () => {
      await expect(ask(beside())).resolves.toBeUndefined();
    });
    it.each<[string, () => ReturnType<typeof fakeDb>, string]>([
      ["the older note is for the same amount, so may be a second copy", () => beside({}, 12_000), ALREADY_COVERED],
      ["its hand-back paid less than the note records", () => beside({ handBackCents: 11_999 }), TOO_MUCH],
      ["a note an officer resolved by hand is for the same amount and names no refund", () => { h.coverage.mockResolvedValue({ unreadableOperationIds: [], countedRows: [{ operationId: "op-1", handBackTaskId: null, amountCents: 12_000 }] }); return beside(); }, TOO_MUCH],
      ["the note names no hand-back", () => { const db = beside(); h.handBackOf.mockResolvedValue(null); return db; }, TOO_MUCH],
      ["with both, more would show refunded than was paid", () => beside({ paidCents: 14_999 }), "with it, this payment would show more refunded than was paid"],
    ])("MUTATION: not when %s", async (_name, state, because) => {
      expect(await refused(ask(state()))).toEqual(CANNOT_COUNT(because));
    });
    it("MUTATION: not once a newer note that names no refund was recorded", async () => {
      expect(await refused(ask(beside({ newerLink: true })))).toEqual(REPLACED_BY_ANOTHER);
    });
  });

  describe("another note naming the same hand-back", () => {
    const ALREADY = (number: string) => ({ status: 409, message: `Credit note CN-0120 cannot be counted again: credit note ${number} already records the same refund. Nothing was changed. Void whichever of the two is the duplicate in Xero. If that is ${number}, then undo the retirement of CN-0120 again.` });
    /** The records have room for both, so only the hand-back both name can tell. */
    const named = (handBackCents: number | null) => {
      h.handBackOf.mockResolvedValue("task-refund");
      h.eligible.mockResolvedValue({ eligibleCashCents: 24_000 });
      return fakeDb({ refundedCents: 24_000, handBackCents });
    };
    it("MUTATION: refuses beside a live one, or one an officer resolved by hand, that already records it", async () => {
      h.idSets.mockResolvedValue({ live: new Set(["cn-2"]), cancelled: new Set<string>() });
      h.noteLinks.mockResolvedValue([{ id: "link-2", xeroObjectId: "cn-2", xeroObjectNumber: "CN-0121" }]);
      expect(await refused(ask(named(12_000)))).toEqual(ALREADY("CN-0121"));
      h.idSets.mockResolvedValue({ live: new Set<string>(), cancelled: new Set(["cn-2"]) });
      const byHand = (...taskIds: string[]) => h.coverage.mockResolvedValue({ unreadableOperationIds: [], countedRows: taskIds.map((handBackTaskId) => ({ handBackTaskId, amountCents: 12_000, xeroObjectNumber: null })) });
      byHand("task-another");
      await expect(ask(named(12_000))).resolves.toBeUndefined();
      byHand("task-refund", "task-another");
      expect(await refused(ask(named(12_000)))).toEqual({ status: 409, message: "Credit note CN-0120 cannot be counted again: another credit note already records the same refund. Nothing was changed. If it records a refund of its own, have the payment's records checked first." });
    });
    it("MUTATION: measures a review's notes against the bank refund it made, where netting left that below the amount confirmed", async () => {
      h.idSets.mockResolvedValue({ live: new Set(["cn-2"]), cancelled: new Set<string>() });
      h.noteLinks.mockResolvedValue([{ id: "link-2", xeroObjectId: "cn-2", xeroObjectNumber: "CN-0121" }]);
      const line = (anchorKind: string, anchorId: string) => ({ id: `line-${anchorId}`, reversesLineId: null, kind: "BANK_REFUND", anchorKind, anchorId, quantity: 1, unitCents: 12_000, sign: -1 });
      h.bankLines.mockResolvedValue([line("REVIEW_TASK", "task-another"), line("REFUND_TASK", "task-refund")]);
      await expect(ask(named(24_000))).resolves.toBeUndefined();
      h.bankLines.mockResolvedValue([line("REVIEW_TASK", "task-refund")]);
      expect(await refused(ask(named(24_000)))).toEqual(ALREADY("CN-0121"));
    });
    it("MUTATION: comes back where the notes share the hand-back between them, name different ones, or it has no amount", async () => {
      h.idSets.mockResolvedValue({ live: new Set(["cn-2"]), cancelled: new Set<string>() });
      h.noteLinks.mockResolvedValue([{ id: "link-2", xeroObjectId: "cn-2", xeroObjectNumber: "CN-0121" }]);
      for (const cents of [24_000, null]) await expect(ask(named(cents))).resolves.toBeUndefined();
      const apart = named(12_000);
      h.handBackOf.mockImplementation(async (_db: unknown, _id: unknown, note: { xeroObjectId: string }) => `task-${note.xeroObjectId}`);
      await expect(ask(apart)).resolves.toBeUndefined();
    });
  });

  describe("a bank payment that also refunded $60 with a note of another role", () => {
    // $120 went back: $60 noted CN-0120, now retired, and $60 for a booking change, with that change's own note.
    const paid = (state: Parameters<typeof fakeDb>[0] = {}) => {
      h.otherRoleRefunds.mockResolvedValue(6_000);
      h.coveredElsewhere.mockResolvedValue(6_000);
      return fakeDb({ refundedCents: 12_000, payment: { source: "INTERNET_BANKING", xeroRefundCreditNoteId: null }, ...state });
    };
    it("MUTATION: the other refund makes no room for a note that was replaced", async () => {
      expect(await refused(ask(paid({ newerLink: true }), { amountCents: 6_000 }))).toEqual(REPLACED_BY_ANOTHER);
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
      expect(await refused(ask(db))).toEqual(REPLACED_BY_ANOTHER);
      expect(h.eligible).toHaveBeenCalledWith(expect.objectContaining({ source: "STRIPE" }), db);
      expect(await refused(ask(replacedByEqualNote({ newerResolved: true })))).toEqual(REPLACED_BY_ANOTHER);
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
      const queued = (requestPayload: Record<string, unknown> = {}, queueType: string | null = "MODIFICATION_CREDIT_NOTE", correlationKey: string | null = null) => fakeDb({ changeCreates: [{ queueType, requestPayload, correlationKey }] });
      const db = queued();
      expect(await refused(ask(db, { link: change() }))).toEqual(WAITING);
      expect(db.xeroSyncOperation.findMany).toHaveBeenCalledWith({
        where: {
          direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "BookingModification", localId: "mod-1",
          AND: [rerunnableOperationWhere(), { OR: [{ xeroObjectId: null }, { xeroObjectId: { not: "cn-1" } }] }],
        },
        select: { queueType: true, requestPayload: true, correlationKey: true },
      });
      // A row from before queue types were kept could be the change's own note.
      expect(await refused(ask(queued({}, null), { link: change() }))).toEqual(WAITING);
      expect(await refused(ask(queued({ reviewTaskId: "review-1" }), { link: change({ reviewTaskId: "review-1" }) }))).toEqual(WAITING);
      // A review's share, and the change's account-credit note, record something else.
      await expect(ask(queued({ reviewTaskId: "review-1" }), { link: change() })).resolves.toBeUndefined();
      await expect(ask(queued({}, "MODIFICATION_ACCOUNT_CREDIT_NOTE"), { link: change() })).resolves.toBeUndefined();
      // Nor does a Retry of that one from before ALP-1270, which says so in its key alone.
      await expect(ask(queued({}, null, "booking-mod:mod-1:mod-unapplied-credit-note:3000:v1"), { link: change() })).resolves.toBeUndefined();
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
  it("MUTATION: clears only the links whose undo still owes one, each by its own statement and its own undo", async () => {
    const db = fakeDb();
    await claim.clearRecountOwed(asTx(db), [{ id: "link-1", ...undone(true, "u-1") }, { id: "link-2", ...undone(false, "u-2") }, { id: "link-3", metadata: { status: "AUTHORISED" } }, { id: "link-4", ...undone(true, "u-4") }]);
    const calls = db.$executeRaw.mock.calls as unknown as Array<[TemplateStringsArray, ...unknown[]]>;
    expect(calls).toHaveLength(2);
    expect(calls[0]![0].join("?").replace(/\s+/g, " ")).toContain(`WHERE "id" = ? AND "metadata" -> ?::text ->> 'undoneAt' = ?`);
    expect(calls.map(([, ...values]) => [values[1], values[3]])).toEqual([["link-1", "u-1"], ["link-4", "u-4"]]);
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

  it("MUTATION: writes one row on each booking, a booking change's with its own booking", async () => {
    const db = fakeDb();
    db.payment.findMany.mockResolvedValue([{ id: "pay-1", bookingId: "booking-1" }, { id: "pay-2", bookingId: "booking-2" }]);
    db.bookingModification.findMany.mockResolvedValue([{ id: "mod-1", bookingId: "booking-2" }]);
    const by = { actorId: "officer-2", reason: "Wrong organisation", bookingId: "booking-1", organisationName: "Example Club", tenantId: "tenant-club" };
    const lifted = [link(), link({ id: "link-2", localId: "pay-2" }), link({ id: "link-3", localModel: "BookingModification", localId: "mod-1", role: "MODIFICATION_CREDIT_NOTE" })];
    await claim.recordRetirementUndoneBy(asTx(db), by, { creditNoteId: "cn-1", creditNoteNumber: "CN-0120", amountCents: 12_000, status: "AUTHORISED", total: 120, updatedDateUTC: null }, lifted);
    expect(h.audit.mock.calls.map(([row]) => [row.targetId, row.metadata.retirements.map((one: { linkId: string }) => one.linkId)])).toEqual([["booking-1", ["link-1"]], ["booking-2", ["link-2", "link-3"]]]);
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
    await expect(claim.restoreRetiredRefundNoteLinks(asTx(fakeDb({ changeNotes: [{ metadata: {} }] })), [link(), change], reading, CLUB_FORMAT_TEST)).rejects.toMatchObject({ status: 409 });
    expect(h.upsert).not.toHaveBeenCalled();
    await claim.restoreRetiredRefundNoteLinks(asTx(fakeDb()), [change, link()], reading, CLUB_FORMAT_TEST);
    expect(h.upsert.mock.calls.map(([input]) => (input as { localId: string }).localId)).toEqual(["pay-1", "mod-1"]);
  });

  it("MUTATION: the item the caller is closing never reads as the answer that replaced the note's other link on the payment", async () => {
    const request = link({ id: "link-request", role: "REFUND_REQUEST_CREDIT_NOTE" });
    const closing = () => fakeDb({ followUps: [{ id: "task-1", status: "COMPLETED", amountCents: 12_000 }] });
    const reading = { ...live, amountCents: 12_000 };
    await expect(claim.restoreRetiredRefundNoteLinks(asTx(closing()), [request], reading, CLUB_FORMAT_TEST, "task-1")).resolves.toBeUndefined();
    expect(h.upsert).toHaveBeenCalledTimes(1);
    await expect(claim.restoreRetiredRefundNoteLinks(asTx(closing()), [request], reading, CLUB_FORMAT_TEST)).rejects.toMatchObject({ status: 409 });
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
