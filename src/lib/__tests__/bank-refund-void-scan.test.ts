/**
 * #4162, #4391 (`INV-ADDPAY-042`, `INV-PAY-118`): what a voided bank-transfer refund note calls for, decided by the real
 * classifier over an in-memory store: a payment's own note and a refund request's, the list a person answers, the
 * owner's count, and whether the inbound floor may stay quiet. The real-PostgreSQL suites prove the writes, the locks
 * and the scan's own SQL (`refund-request-void-follow-up.realdb.test.ts`, `bank-refund-void-follow-up.realdb.test.ts`).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { hasVoidAwaitingFollowUp } from "@/lib/bank-refund-void-awaiting";
import { countBankRefundVoids, formatBankRefundVoidCount } from "@/lib/bank-refund-void-count";
import { bankRefundVoidFollowUpReviewContext, waitsForAnAnswer } from "@/lib/bank-refund-void-follow-up-copy";
import { bankRefundVoidFollowUpOccurrenceKey, bankRefundVoidPickOccurrenceKey, bankRefundVoidUndoneOccurrenceKey } from "@/lib/bank-refund-void-follow-up-key";
import { listBankRefundVoidsForAPerson, resolvePickedUndo } from "@/lib/bank-refund-void-for-a-person";
import { BANK_REFUND_VOID_MARKER_KEY } from "@/lib/bank-refund-void-marker";
import { bankRefundsOfOtherNotesCents, classifyVoidedBankRefundNote, recordedBankRefundsCents, refundNoteHandBackTasks } from "@/lib/bank-refund-void-scan";
import { isStandingRetirement, RETIRED_NOT_FOUND_IN_XERO_KEY } from "@/lib/xero-missing-refund-note";
import { refundRequestHandBackOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { enqueueXeroRefundRequestCreditNoteOperation } from "@/lib/xero-refund-request-credit-note-outbox";
import { matchesWhere, type WhereInput } from "./support/prisma-where";

type Row = Record<string, unknown>;
const NIGHT = new Date("2026-06-30T00:00:00.000Z");
/** When the notes and the hand-backs they record were made, and when a note asked for after the night of the undo was. */
const RAISED = new Date("2026-03-14T00:00:00.000Z");
const SINCE = new Date("2026-06-30T12:00:00.000Z");
const PAYMENT = "pay-1";
const BOOKING = "booking-1";
const PAID = 50_000;

const MODELS = ["payment", "paymentTransaction", "paymentRefund", "xeroObjectLink", "manualRefundTask", "bookingLedgerLine", "xeroSyncOperation", "memberCredit"] as const;
type Model = (typeof MODELS)[number];
let tables: Record<Model, Row[]>;

/** The reads the classifier makes, answered by the shared `where` evaluator. Rows keep insertion order, which every `orderBy` here follows. */
function delegate(model: Model) {
  const find = (where?: WhereInput) => tables[model].filter((row) => matchesWhere(row, where, { label: `void scan store (${model})` }));
  return {
    findMany: async (args: { where?: WhereInput } = {}) => find(args.where),
    findFirst: async (args: { where?: WhereInput } = {}) => find(args.where)[0] ?? null,
    findUnique: async (args: { where?: WhereInput }) => find(args.where)[0] ?? null,
    count: async (args: { where?: WhereInput }) => find(args.where).length,
    aggregate: async (args: { where?: WhereInput }) => ({ _sum: { refundedAmountCents: find(args.where).reduce((sum, row) => sum + Number(row.refundedAmountCents), 0) } }),
    create: async ({ data }: { data: Row }) => {
      const row = { id: `created-${tables[model].length}`, createdAt: NIGHT, xeroObjectId: null, manuallyResolvedAt: null, responsePayload: null, ...data };
      tables[model].push(row);
      return row;
    },
    groupBy: async () => tables[model].map((row) => ({ paymentId: row.paymentId, _sum: { refundedAmountCents: row.refundedAmountCents } })),
  };
}
const db = {
  ...Object.fromEntries(MODELS.map((model) => [model, delegate(model)])),
  // `readVoidedBankRefundNoteLinkIds`' statement is proved on PostgreSQL: here, every link recorded voided.
  $queryRaw: async () => tables.xeroObjectLink.filter((link) => (link.metadata as Row).status === "VOIDED").map(({ id }) => ({ id })),
} as never;

const linkOf = (noteId: string, role: string) => `${noteId}:${role}`;
const OWN = "REFUND_CREDIT_NOTE";
const REQUEST = "REFUND_REQUEST_CREDIT_NOTE";

function note(noteId: string, role: string, metadata: Row, overrides: Row = {}) {
  tables.xeroObjectLink.push({
    id: linkOf(noteId, role), localModel: "Payment", localId: PAYMENT, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, xeroObjectNumber: noteId.toUpperCase(),
    role, active: false, metadata: { status: "VOIDED", ...metadata }, createdAt: RAISED, updatedAt: NIGHT, ...overrides,
  });
  return linkOf(noteId, role);
}
const requestNote = (noteId: string, cents: number | null, overrides: Row = {}, requestId: string | null = "rr-1") =>
  note(noteId, REQUEST, { ...(cents === null ? {} : { amountCents: cents }), ...(requestId ? { refundRequestId: requestId } : {}) }, overrides);
const ownNote = (noteId: string, cents: number | null, metadata: Row = {}, overrides: Row = {}) => note(noteId, OWN, { ...(cents === null ? {} : { amountCents: cents }), ...metadata }, overrides);

function task(id: string, overrides: Row) {
  tables.manualRefundTask.push({ id, paymentId: PAYMENT, bookingId: BOOKING, kind: "CANCELLED_BOOKING_HAND_BACK", status: "COMPLETED", occurrenceKey: null, amountCents: null, raisedAmountCents: null, reviewContext: null, reason: "", createdAt: RAISED, ...overrides });
}
function line(taskId: string, cents: number) {
  tables.bookingLedgerLine.push({ id: `line-${taskId}`, bookingId: BOOKING, postingKey: `handback:${taskId}`, reversesLineId: null, kind: "BANK_REFUND", sign: -1, quantity: 1, unitCents: cents, anchorKind: "REVIEW_TASK", anchorId: taskId, settlementMethod: "INTERNET_BANKING", narration: "" });
}
/** A hand-back the treasurer completed, with its live bank line: a refund request's, or a cancellation's. */
function paidBack(taskId: string, cents: number, requestId: string | null = null) {
  task(taskId, { amountCents: cents, occurrenceKey: requestId === null ? null : refundRequestHandBackOccurrenceKey(requestId) });
  line(taskId, cents);
}
/** The nightly undo of one request's note: its line gone, its question raised. */
function undoneBy(noteId: string, originalTaskId: string, cents: number, status = "OPEN", requestId = "rr-1") {
  tables.bookingLedgerLine = tables.bookingLedgerLine.filter((row) => row.anchorId !== originalTaskId);
  const id = `follow-up-${noteId}`;
  task(id, {
    status, createdAt: NIGHT, amountCents: cents, raisedAmountCents: cents, occurrenceKey: bankRefundVoidFollowUpOccurrenceKey(PAYMENT, noteId),
    reviewContext: bankRefundVoidFollowUpReviewContext({ voidedCreditNoteId: noteId, voidedCreditNoteNumber: null, voidedAt: NIGHT.toISOString(), originalTaskId, reversedLineId: `line-${originalTaskId}`, retiredNotFoundInXero: false, refundRequestId: requestId }),
  });
  return id;
}
function operation(id: string, overrides: Row) {
  tables.xeroSyncOperation.push({
    id, direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: PAYMENT, queueType: "REFUND_CREDIT_NOTE", status: "SUCCEEDED", replayable: true,
    manuallyResolvedAt: null, requestPayload: null, responsePayload: null, correlationKey: id, idempotencyKey: id, xeroObjectId: null, xeroObjectNumber: null, lastErrorCode: null, createdAt: NIGHT, ...overrides,
  });
}
/** What the payment's rows and its total say has been refunded. */
function refunded(cents: number) {
  Object.assign(tables.payment[0]!, { refundedAmountCents: cents });
  Object.assign(tables.paymentTransaction[0]!, { refundedAmountCents: cents });
}
const classify = async (linkId: string) => (await classifyVoidedBankRefundNote(db, linkId))?.classification;
const listed = async () => (await listBankRefundVoidsForAPerson(db, new Date("2026-07-01T00:00:00.000Z"))).map(({ creditNoteId, reason, pickableLines }) => ({ creditNoteId, reason, pickable: pickableLines.map((row) => row.amountCents) }));

beforeEach(() => {
  vi.unstubAllEnvs();
  tables = Object.fromEntries(MODELS.map((model) => [model, []])) as never;
  tables.payment.push({ id: PAYMENT, bookingId: BOOKING, source: "INTERNET_BANKING", amountCents: PAID, refundedAmountCents: 35_000, booking: { lodgeId: "lodge-1" } });
  tables.paymentTransaction.push({ id: "tx-1", paymentId: PAYMENT, source: "INTERNET_BANKING", kind: "PRIMARY", status: "SUCCEEDED", amountCents: PAID, refundedAmountCents: 35_000, stripePaymentIntentId: null, reason: null });
});

describe("a refund request's own voided note (#4391)", () => {
  it("is undone against the hand-back that paid its request, whether or not its link is still marked active", async () => {
    paidBack("hand-back", 35_000, "rr-1");
    paidBack("other", 35_000, "rr-2");
    for (const active of [false, true]) {
      tables.xeroObjectLink = [];
      const linkId = requestNote("cn-1", 35_000, { active });
      expect(await classify(linkId)).toMatchObject({ kind: "undo", amountCents: 35_000, taskId: "hand-back", refundRequestId: "rr-1" });
    }
  });

  it("takes its request from the row that raised it where its link names none, and goes to a person where neither does", async () => {
    paidBack("hand-back", 35_000, "rr-1");
    const linkId = requestNote("cn-1", 35_000, {}, null);
    expect(await classify(linkId)).toMatchObject({ kind: "unmatched", reason: "no-line" });
    operation("raised", { xeroObjectId: "cn-1", requestPayload: { refundRequestId: "rr-1" } });
    expect(await classify(linkId)).toMatchObject({ kind: "undo", taskId: "hand-back" });
  });

  it("is a spare only beside another live note of the same request, never beside the payment's own", async () => {
    paidBack("hand-back", 35_000, "rr-1");
    const linkId = requestNote("cn-1", 35_000);
    ownNote("cn-own", 35_000, { status: "AUTHORISED" }, { active: true });
    requestNote("cn-other", 35_000, { active: true, metadata: { amountCents: 35_000, refundRequestId: "rr-2", status: "AUTHORISED" } });
    expect(await classify(linkId)).toMatchObject({ kind: "undo" });
    requestNote("cn-live", 35_000, { active: true, metadata: { amountCents: 35_000, refundRequestId: "rr-1", status: "AUTHORISED" } });
    expect(await classify(linkId)).toMatchObject({ kind: "spare" });
  });

  it("waits only for a create of its own request that could still raise a note", async () => {
    paidBack("hand-back", 35_000, "rr-1");
    const linkId = requestNote("cn-1", 35_000);
    operation("other-request", { status: "PENDING", requestPayload: { refundRequestId: "rr-2" } });
    // A failed row from before the void is refused by every Retry, so it holds nothing back.
    operation("stale", { status: "FAILED", requestPayload: { refundRequestId: "rr-1" } });
    expect(await classify(linkId)).toMatchObject({ kind: "undo" });
    operation("fresh", { status: "FAILED", requestPayload: { refundRequestId: "rr-1", afterVoidCreditNoteIds: ["cn-1"] } });
    expect(await classify(linkId)).toEqual({ kind: "deferred", blockingOperationId: "fresh" });
    operation("queued", { status: "PENDING", requestPayload: { refundRequestId: "rr-1" } });
    tables.xeroSyncOperation = tables.xeroSyncOperation.filter((row) => row.id !== "fresh");
    expect(await classify(linkId)).toEqual({ kind: "deferred", blockingOperationId: "queued" });
  });

  it("goes to a person, with the reason, where the refund cannot be told or taken back", async () => {
    paidBack("hand-back", 35_000, "rr-1");
    const wrongAmount = requestNote("cn-amount", 20_000);
    expect(await classify(wrongAmount)).toMatchObject({ kind: "unmatched", reason: "no-line", remainingCents: 20_000 });
    const unread = requestNote("cn-unread", null);
    expect(await classify(unread)).toEqual({ kind: "unmatched", reason: "amount-unknown", amountCents: null, remainingCents: null });

    const linkId = requestNote("cn-1", 35_000);
    refunded(10_000);
    expect(await classify(linkId)).toMatchObject({ kind: "unmatched", reason: "detail-short" });
    refunded(35_000);
    operation("by-hand", { status: "FAILED", manuallyResolvedAt: NIGHT, requestPayload: { refundRequestId: "rr-1" } });
    expect(await classify(linkId)).toMatchObject({ kind: "unmatched", reason: "resolved-by-hand" });
  });

  it("linked as the payment's own too, goes to a person from either row; one answer on either settles both", async () => {
    paidBack("hand-back", 35_000, "rr-1");
    const links = [requestNote("cn-1", 35_000), ownNote("cn-1", 35_000)];
    for (const linkId of links) expect(await classify(linkId)).toMatchObject({ kind: "unmatched", reason: "linked-twice" });
    Object.assign(tables.xeroObjectLink[1]!.metadata as Row, { [BANK_REFUND_VOID_MARKER_KEY]: { outcome: "answered", at: NIGHT.toISOString() } });
    for (const linkId of links) expect(await classify(linkId)).toMatchObject({ kind: "handled", by: "answered" });
  });

  it("a person's picks count against its amount, and it is handled once they add up to it", async () => {
    paidBack("hand-back", 35_000, "rr-1");
    const linkId = requestNote("cn-1", 50_000);
    const pick = (taskId: string, cents: number) => task(`pick-${taskId}`, { status: "OPEN", amountCents: cents, raisedAmountCents: cents, occurrenceKey: bankRefundVoidPickOccurrenceKey(PAYMENT, "cn-1", `line-${taskId}`) });
    pick("x", 15_000);
    expect(await classify(linkId)).toMatchObject({ kind: "unmatched", reason: "partly-picked", remainingCents: 35_000 });
    expect(await listed()).toEqual([{ creditNoteId: "cn-1", reason: "partly-picked", pickable: [35_000] }]);
    pick("y", 35_000);
    expect(await classify(linkId)).toMatchObject({ kind: "handled", by: "picked" });
  });
});

describe("one refund is asked about in one place (#4391)", () => {
  /** A $350.00 request with two voided notes: the newer undone and asked about, the older left with no refund to match. */
  function twoVoidedNotes(status = "OPEN") {
    paidBack("hand-back", 35_000, "rr-1");
    const older = requestNote("cn-older", 35_000);
    requestNote("cn-newer", 35_000);
    const question = undoneBy("cn-newer", "hand-back", 35_000, status);
    refunded(0);
    return { older, question };
  }

  it("MUTATION: while the treasurer's question is open the older note is not on Stuck States; once the club keeps the money it is a person's", async () => {
    const { older, question } = twoVoidedNotes();
    expect(await classify(older)).toEqual({ kind: "asked", followUpTaskId: question, amountCents: 35_000 });
    expect(await listed()).toEqual([]);
    Object.assign(tables.manualRefundTask.find((row) => row.id === question)!, { status: "DISMISSED" });
    expect(await classify(older)).toMatchObject({ kind: "unmatched", reason: "no-line" });
    expect(await listed()).toEqual([{ creditNoteId: "cn-older", reason: "no-line", pickable: [] }]);
  });

  it("answered with a fresh note, the older one is a spare", async () => {
    const { older, question } = twoVoidedNotes();
    Object.assign(tables.manualRefundTask.find((row) => row.id === question)!, { status: "COMPLETED" });
    line(question, 35_000);
    requestNote("cn-fresh", 35_000, { active: true, metadata: { amountCents: 35_000, refundRequestId: "rr-1", status: "AUTHORISED" } });
    expect(await classify(older)).toMatchObject({ kind: "spare" });
  });

  it("MUTATION: a confirmed refund is never undone for the older note, even once the fresh note can no longer be made", async () => {
    const { older, question } = twoVoidedNotes("COMPLETED");
    line(question, 35_000);
    refunded(35_000);
    operation("fresh", { status: "FAILED", replayable: false, requestPayload: { refundRequestId: "rr-1", afterVoidCreditNoteIds: ["cn-newer", "cn-older"] } });
    expect(await classify(older)).toMatchObject({ kind: "unmatched", reason: "no-line" });
    expect(await listed()).toEqual([{ creditNoteId: "cn-older", reason: "no-line", pickable: [] }]);
  });

  it("a note made for the confirmed refund, by the app, by hand or put back by an Undo, is matched to it when voided in its turn", async () => {
    const { question } = twoVoidedNotes("COMPLETED");
    line(question, 35_000);
    refunded(35_000);
    expect(await classify(requestNote("cn-fresh", 35_000, { createdAt: SINCE }))).toMatchObject({ kind: "undo", taskId: question });
    const byHand = note("cn-hand", REQUEST, { amountCents: 35_000, refundRequestId: "rr-1", handBackTaskId: question });
    expect(await classify(byHand)).toMatchObject({ kind: "undo", taskId: question });
    Object.assign(tables.manualRefundTask.find((row) => row.id === question)!, { occurrenceKey: bankRefundVoidUndoneOccurrenceKey(PAYMENT, "cn-newer", question) });
    expect(await classify(linkOf("cn-newer", REQUEST))).toMatchObject({ kind: "undo", taskId: question });
  });

  it("while the question is open: a note part picked or linked twice keeps its row, one beside a live note is a spare, and a retired one is listed for its Undo", async () => {
    const { older } = twoVoidedNotes();
    const row = tables.xeroObjectLink.find((link) => link.id === older)!;
    Object.assign(row, { metadata: { amountCents: 20_000, refundRequestId: "rr-1", status: "DELETED", [RETIRED_NOT_FOUND_IN_XERO_KEY]: { tenantId: "tenant", actorId: "officer", retiredAt: NIGHT.toISOString() } } });
    expect(isStandingRetirement(row as never)).toBe(true);
    const [item] = await listBankRefundVoidsForAPerson({ ...(db as object), $queryRaw: async () => [{ id: older }] } as never);
    expect(item).toMatchObject({ creditNoteId: "cn-older", reason: "asked", retiredNotFoundInXero: true, amountCents: 20_000, pickableLines: [] });
    // Shown, but not counted among the notes waiting here.
    expect(waitsForAnAnswer(item!)).toBe(false);

    const twin = ownNote("cn-older", 35_000);
    expect(await classify(older)).toMatchObject({ kind: "unmatched", reason: "linked-twice" });
    tables.xeroObjectLink = tables.xeroObjectLink.filter((link) => link.id !== twin);
    const pick = { status: "DISMISSED", amountCents: 5_000, raisedAmountCents: 5_000, occurrenceKey: bankRefundVoidPickOccurrenceKey(PAYMENT, "cn-older", "line-x") };
    task("pick", pick);
    expect(await classify(older)).toMatchObject({ kind: "unmatched", reason: "partly-picked" });
    tables.manualRefundTask.pop();
    requestNote("cn-live", 35_000, { active: true, metadata: { amountCents: 35_000, refundRequestId: "rr-1", status: "AUTHORISED" } });
    expect(await classify(older)).toMatchObject({ kind: "spare" });
  });

  it("another request's open question, or a refund still on the books, leaves the note as it was", async () => {
    const { older } = twoVoidedNotes();
    const elsewhere = requestNote("cn-elsewhere", 12_000, {}, "rr-2");
    expect(await classify(elsewhere)).toMatchObject({ kind: "unmatched", reason: "no-line" });
    line("hand-back", 35_000);
    refunded(35_000);
    expect(await classify(older)).toMatchObject({ kind: "undo", taskId: "hand-back" });
  });

  it("the count says so on the requests' own lines", async () => {
    twoVoidedNotes();
    ownNote("cn-own", 20_000);
    const count = await countBankRefundVoids(db);
    expect(count.requestNotes.buckets).toMatchObject({ asked: { count: 1, linkIds: [linkOf("cn-older", REQUEST)] }, "handled-follow-up": { count: 1 } });
    expect(count.buckets).toMatchObject({ "unmatched-no-line": { count: 1, amountCents: 20_000 } });
    expect(count.paymentsWithSeveralVoids).toBe(1);
    const report = formatBankRefundVoidCount(count, { list: true });
    expect(report).toContain("Already asked: another voided note of the same refund request has its refund on the refund list: 1");
    expect(report).toContain(`link ${linkOf("cn-older", REQUEST)}`);
  });
});

describe("whether the inbound floor may stay quiet: only for a void the nightly job settles by itself", () => {
  const cases: Array<[string, () => void, boolean]> = [
    ["an undo", () => { paidBack("hand-back", 35_000, "rr-1"); requestNote("cn-1", 35_000); }, true],
    ["a spare", () => { requestNote("cn-1", 35_000); requestNote("cn-live", 35_000, { active: true, metadata: { refundRequestId: "rr-1", status: "AUTHORISED" } }); }, true],
    ["a deferred note", () => { requestNote("cn-1", 35_000); operation("queued", { status: "PENDING", requestPayload: { refundRequestId: "rr-1" } }); }, true],
    ["a payment's own note awaiting the heal", () => { ownNote("cn-own", 35_000, {}, { active: true }); }, true],
    ["a payment's own undo", () => { paidBack("hand-back", 35_000); ownNote("cn-own", 35_000); }, true],
    ["MUTATION: a request's note that waits on a person", () => void requestNote("cn-1", 35_000), false],
    ["MUTATION: a payment's own note that waits on a person", () => { ownNote("cn-own", 35_000); }, false],
    ["MUTATION: a note whose refund is already asked about", () => {
      paidBack("hand-back", 35_000, "rr-1");
      requestNote("cn-older", 35_000);
      requestNote("cn-newer", 35_000);
      undoneBy("cn-newer", "hand-back", 35_000);
    }, false],
    ["a live note", () => void requestNote("cn-1", 35_000, { active: true, metadata: { refundRequestId: "rr-1", status: "AUTHORISED" } }), false],
    ["no note", () => undefined, false],
  ];
  it.each(cases)("%s", async (_name, seed, quiet) => {
    vi.stubEnv("XERO_ENABLE_BANK_REFUND_VOID_WRITES", "true");
    seed();
    expect(await hasVoidAwaitingFollowUp(db, PAYMENT)).toBe(quiet);
  });

  it("MUTATION: while the switch is off a payment's own unsettled note keeps it quiet, as its row takes no answer; a request's does not", async () => {
    requestNote("cn-1", 35_000);
    expect(await hasVoidAwaitingFollowUp(db, PAYMENT)).toBe(false);
    ownNote("cn-own", 35_000);
    expect(await hasVoidAwaitingFollowUp(db, PAYMENT)).toBe(true);
    Object.assign(tables.xeroObjectLink[1]!.metadata as Row, { [BANK_REFUND_VOID_MARKER_KEY]: { outcome: "answered", at: NIGHT.toISOString() } });
    expect(await hasVoidAwaitingFollowUp(db, PAYMENT)).toBe(false);
  });
});

describe("the payment's own voided note (#4162)", () => {
  it("is matched to the one hand-back of its amount, and never to a request's", async () => {
    paidBack("request", 35_000, "rr-1");
    const linkId = ownNote("cn-own", 35_000);
    expect(await classify(linkId)).toMatchObject({ kind: "unmatched", reason: "no-line" });
    paidBack("own", 15_000);
    refunded(50_000);
    Object.assign(tables.xeroObjectLink[0]!.metadata as Row, { amountCents: 15_000 });
    expect(await classify(linkId)).toMatchObject({ kind: "undo", taskId: "own", refundRequestId: null });
  });

  it("is a person's where two hand-backs share its amount, until it names one of them", async () => {
    paidBack("first", 10_000);
    paidBack("second", 10_000);
    const linkId = ownNote("cn-own", 10_000);
    expect(await classify(linkId)).toMatchObject({ kind: "unmatched", reason: "ambiguous" });
    Object.assign(tables.xeroObjectLink[0]!.metadata as Row, { handBackTaskId: "second" });
    expect(await classify(linkId)).toMatchObject({ kind: "undo", taskId: "second" });
    refunded(5_000);
    expect(await classify(linkId)).toMatchObject({ kind: "unmatched", reason: "detail-short" });
  });

  it("is a spare while live notes still cover every hand-back, and recorded card money is never matched to a bank refund", async () => {
    paidBack("own", 35_000);
    const linkId = ownNote("cn-own", 35_000);
    ownNote("cn-live", 35_000, { status: "AUTHORISED" }, { active: true });
    expect(await classify(linkId)).toMatchObject({ kind: "spare", coverageCents: 35_000, requiredCents: 35_000 });
    tables.xeroObjectLink.pop();
    operation("card", { xeroObjectId: "cn-own", requestPayload: { refundAmountCents: 35_000, refundMethod: "internet-banking", queueType: "REFUND_CREDIT_NOTE", cardRefundId: "refund-1" } });
    expect(await classify(linkId)).toMatchObject({ kind: "unmatched", reason: "card-refund" });
    expect(await listed()).toEqual([{ creditNoteId: "cn-own", reason: "card-refund", pickable: [] }]);
  });

  it("a person picks the refund it recorded; one larger than the note, or of a request, is refused", async () => {
    paidBack("own", 20_000);
    paidBack("request", 15_000, "rr-1");
    const linkId = ownNote("cn-own", null);
    const picked = async (lineId: string) => resolvePickedUndo(db, (await classifyVoidedBankRefundNote(db, linkId))!, lineId);
    expect(await picked("line-own")).toMatchObject({ undo: { amountCents: 20_000, taskId: "own", refundRequestId: null }, remainingCents: null });
    expect(await picked("line-request")).toEqual({ refusal: "line-not-pickable" });
    Object.assign(tables.xeroObjectLink[0]!.metadata as Row, { amountCents: 18_000 });
    expect(await picked("line-own")).toEqual({ refusal: "too-large" });
    refunded(1_000);
    Object.assign(tables.xeroObjectLink[0]!.metadata as Row, { amountCents: 30_000 });
    expect(await picked("line-own")).toEqual({ refusal: "detail-short" });
  });

  it("is nothing on a card payment, and nothing once it is not recorded voided", async () => {
    const linkId = ownNote("cn-own", 35_000);
    Object.assign(tables.payment[0]!, { source: "STRIPE" });
    expect(await classify(linkId)).toEqual({ kind: "not-in-scope" });
    Object.assign(tables.payment[0]!, { source: "INTERNET_BANKING" });
    Object.assign(tables.xeroObjectLink[0]!.metadata as Row, { status: "PAID" });
    expect(await classify(linkId)).toEqual({ kind: "not-in-scope" });
    expect(await classify("gone")).toBeUndefined();
  });
});

describe("whose note records which refund (#4391, #5678)", () => {
  it("a request's refund is another role's until a void undoes it, and never one of the payment's own", async () => {
    paidBack("request", 35_000, "rr-1");
    paidBack("own", 10_000);
    refunded(45_000);
    const payment = { id: PAYMENT, bookingId: BOOKING, refundedAmountCents: 45_000 };
    expect([...(await refundNoteHandBackTasks(db, PAYMENT)).keys()]).toEqual(["own"]);
    expect(await recordedBankRefundsCents(db, payment)).toEqual([35_000, 10_000, 35_000, 10_000]);
    expect(await bankRefundsOfOtherNotesCents(db, payment, 45_000)).toBe(35_000);
    undoneBy("cn-1", "request", 35_000);
    refunded(10_000);
    expect(await bankRefundsOfOtherNotesCents(db, { ...payment, refundedAmountCents: 10_000 }, 10_000)).toBe(0);
  });
});

describe("queueing a refund request's note, and the fresh one a person asks for after a void (#4391, `INV-ADDPAY-041`)", () => {
  const enqueue = (reRaise?: { documentDate: string; voidedCreditNoteId: string }) =>
    enqueueXeroRefundRequestCreditNoteOperation({ paymentId: PAYMENT, refundRequestId: "rr-1", amountCents: 35_000, store: db, ...(reRaise ? { reRaise } : {}) });
  const queued = () => tables.xeroSyncOperation.map((row) => ({ key: row.correlationKey, payload: row.requestPayload }));

  it("a fresh note takes a key and a date of its own, is queued once, and the voided note's own row never stands for it", async () => {
    const first = await enqueue();
    expect(await enqueue()).toMatchObject({ queueOperationId: first.queueOperationId });
    requestNote("cn-1", 35_000);
    const reRaise = { documentDate: "2026-03-14", voidedCreditNoteId: "cn-1" };
    const fresh = await enqueue(reRaise);
    expect(fresh.queueOperationId).not.toBeNull();
    expect(fresh.queueOperationId).not.toBe(first.queueOperationId);
    const [original, raised] = queued();
    expect(raised!.key).toBe(`${original!.key}:after-void:cn-1`);
    expect(original!.payload).not.toHaveProperty("documentDate");
    expect(raised!.payload).toMatchObject({ refundRequestId: "rr-1", refundAmountCents: 35_000, documentDate: "2026-03-14", afterVoidCreditNoteIds: ["cn-1"] });
    expect(await enqueue(reRaise)).toMatchObject({ queueOperationId: null, message: expect.stringContaining("was queued before") });
    expect(queued()).toHaveLength(2);
  });

  it("refuses, queueing nothing, where the void names no request or an officer resolved the fresh note by hand", async () => {
    requestNote("cn-1", 35_000, {}, null);
    const reRaise = { documentDate: "2026-03-14", voidedCreditNoteId: "cn-1" };
    expect(await enqueue(reRaise)).toMatchObject({ queueOperationId: null, message: expect.stringContaining("does not say which refund request") });
    Object.assign(tables.xeroObjectLink[0]!.metadata as Row, { refundRequestId: "rr-1" });
    await enqueue(reRaise);
    Object.assign(tables.xeroSyncOperation[0]!, { manuallyResolvedAt: NIGHT });
    expect(await enqueue(reRaise)).toMatchObject({ queueOperationId: null, message: expect.stringContaining("resolved this refund request's Xero credit note by hand") });
    expect(queued()).toHaveLength(1);
  });
});
