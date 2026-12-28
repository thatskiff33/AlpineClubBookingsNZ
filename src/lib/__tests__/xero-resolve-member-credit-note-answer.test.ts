/**
 * ALP-1198 (`INV-INT-028`, `INV-INT-058`): what an officer's answer writes about
 * the note behind a member's credit, and what a refusal leaves alone. The locks,
 * the races and the credit then being spent are proved on a real database in
 * `xero-unanswered-answers.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  prisma: {
    memberCredit: { findUnique: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
    payment: { findUnique: vi.fn() },
    xeroSyncOperation: { findUnique: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
    xeroObjectLink: { findFirst: vi.fn(), updateMany: vi.fn() },
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
  },
  order: [] as string[],
  expectation: vi.fn(), verify: vi.fn(), recheck: vi.fn(), held: vi.fn(),
  stampCancellation: vi.fn(), stampEdit: vi.fn(), stampGrant: vi.fn(),
  precheck: vi.fn(), overlapping: vi.fn(), since: vi.fn(), queuedCopy: vi.fn(),
  unallocated: vi.fn(), settledByCancel: vi.fn(), upsertLink: vi.fn(), alert: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: m.prisma }));
vi.mock("@/lib/bank-refund-void-answer", () => ({
  readPaymentHandMadeNoteExpectation: m.expectation,
  verifyHandMadeRefundNote: m.verify, reconcileHandMadeNoteAfterRecording: m.recheck,
}));
vi.mock("@/lib/member-credit-ledger-lock", () => ({ lockMemberCreditLedger: async (memberId: string) => void m.order.push(`credit ledger of ${memberId}`) }));
vi.mock("@/lib/payment-transactions", () => ({ lockPaymentForRefundedTotal: async () => void m.order.push("payment row") }));
vi.mock("@/lib/xero-account-credit-note-stamp", () => ({ accountCreditNoteHeld: m.held, stampCancellationCreditXeroNote: m.stampCancellation, stampBookingModificationCreditXeroNote: m.stampEdit }));
vi.mock("@/lib/xero-admin-grant-credit-note", () => ({ stampAdminGrantCreditNote: m.stampGrant }));
vi.mock("@/lib/xero-applied-credit-ledger-state", () => ({ unallocatedAppliedCents: m.unallocated, appliedCreditSettledByCancel: m.settledByCancel }));
vi.mock("@/lib/xero-error-alert", () => ({ notifyXeroSyncError: m.alert }));
vi.mock("@/lib/xero-operation-resolve-guards", () => ({
  resolvePrecheckRefusal: m.precheck, findRetryOverlappingMark: m.overlapping, findRetryRunningOrSince: m.since, findQueuedLiveCopy: m.queuedCopy,
  QUEUED_LIVE_COPY_REFUSAL: "A copy is queued.", retryRunningRefusal: () => "A retry is running.",
}));
vi.mock("@/lib/xero-sync", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/xero-sync")), upsertXeroObjectLink: m.upsertLink }));

import { buildAdminGrantCreditNotePayload } from "@/lib/admin-grant-credit-note-payload";
import { handMadeNoteAlreadyRecordedMessage } from "@/lib/bank-refund-void-follow-up-copy";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { remainderNoteKey } from "@/lib/xero-remainder-note";
import { answerMemberCreditNoteResolve, findMemberCreditNotesOnRecord, memberCreditNoteAlreadyOnRecord } from "@/lib/xero-resolve-member-credit-note";

const NOW = new Date("2026-07-01T00:00:00.000Z");
type Operation = Parameters<typeof answerMemberCreditNoteResolve>[0]["operation"];
const row = (over: object = {}) =>
  ({ id: "op_1", direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", status: "FAILED", localModel: "Payment", localId: "pay_1", queueType: null, requestPayload: null, correlationKey: null, xeroObjectId: null, manuallyResolvedAt: null, ...over }) as unknown as Operation;
const grant = (over: object = {}) => row({ localModel: "MemberCredit", localId: "credit_1", queueType: "ADMIN_GRANT_CREDIT_NOTE", requestPayload: buildAdminGrantCreditNotePayload({ amountCents: 4_000, mappingKey: "hutFeeRefunds", memberCreditId: "credit_1" }), ...over });
const remainder = () => row({ correlationKey: remainderNoteKey("pay_1", 4_000) });
const cancellation = () => row({ queueType: "ACCOUNT_CREDIT_NOTE", requestPayload: { queueType: "ACCOUNT_CREDIT_NOTE", refundAmountCents: 4_000, memberCreditId: "credit_2" } });
const edit = (over: object = {}) => row({ queueType: "MODIFICATION_ACCOUNT_CREDIT_NOTE", localModel: "BookingModification", localId: "edit_1", requestPayload: { queueType: "MODIFICATION_ACCOUNT_CREDIT_NOTE", refundAmountCents: 4_000, paymentId: "pay_1", ...over } });
const NOTE = { creditNoteId: "cn-1", creditNoteNumber: "CN-0040", amountCents: 4_000, status: "AUTHORISED", total: 40, updatedDateUTC: null };

const audits = { audit: vi.fn(async (..._entry: unknown[]) => undefined), auditFailure: vi.fn(async (..._entry: unknown[]) => undefined) };
const answer = (operation: Operation, creditNoteNumber: string | undefined = "CN-0040") => {
  m.prisma.xeroSyncOperation.findUnique.mockResolvedValue(operation);
  return answerMemberCreditNoteResolve({ operation, offered: { creditNoteNumber }, readAt: NOW, reason: "Found it", resolvedById: "officer" }, audits);
};

beforeEach(() => {
  vi.resetAllMocks();
  m.order.length = 0;
  m.prisma.$transaction.mockImplementation(async (run: (tx: typeof m.prisma) => unknown) => run(m.prisma));
  m.prisma.$executeRaw.mockImplementation(async () => m.order.push("lock(1)"));
  m.prisma.memberCredit.findUnique.mockResolvedValue({ memberId: "member_1", member: { xeroContactId: "contact-1" } });
  m.prisma.memberCredit.findFirst.mockResolvedValue(null);
  m.prisma.payment.findUnique.mockResolvedValue({ bookingId: "booking_1", booking: { id: "booking_1", memberId: "member_1", member: { id: "member_1" }, organisationId: null, organisation: null } });
  m.prisma.xeroSyncOperation.findFirst.mockResolvedValue(null);
  m.prisma.xeroSyncOperation.updateMany.mockImplementation(async () => (m.order.push("claim"), { count: 1 }));
  m.prisma.xeroObjectLink.findFirst.mockResolvedValue(null);
  m.expectation.mockResolvedValue({ xeroInvoiceId: "inv-1", ownerXeroContactId: "contact-1" });
  m.verify.mockResolvedValue(NOTE);
  m.held.mockResolvedValue(false);
  for (const clear of [m.precheck, m.overlapping, m.since, m.queuedCopy]) clear.mockResolvedValue(null);
  m.unallocated.mockResolvedValue(4_000);
  m.settledByCancel.mockResolvedValue(false);
  m.alert.mockResolvedValue(undefined);
});

describe("the note is checked for its own cents, then recorded as its create would have", () => {
  it.each([
    { name: "an approved grant", operation: grant(), invoice: null, stamped: () => expect(m.stampGrant).toHaveBeenCalledWith("credit_1", 4_000, "cn-1", m.prisma), link: { localModel: "MemberCredit", localId: "credit_1" }, locks: ["lock(1)", "credit ledger of member_1", "claim"] },
    { name: "a cancellation", operation: cancellation(), invoice: null, stamped: () => expect(m.stampCancellation).toHaveBeenCalledWith(expect.objectContaining({ memberId: "member_1", bookingId: "booking_1", refundAmountCents: 4_000, creditNoteId: "cn-1", memberCreditId: "credit_2" }), m.prisma), link: { localModel: "Payment", localId: "pay_1" }, locks: ["lock(1)", "credit ledger of member_1", "payment row", "claim"] },
    { name: "an edit", operation: edit(), invoice: null, stamped: () => expect(m.stampEdit).toHaveBeenCalledWith(expect.objectContaining({ bookingModificationId: "edit_1", refundAmountCents: 4_000, creditNoteId: "cn-1" }), m.prisma), link: { localModel: "BookingModification", localId: "edit_1" }, locks: ["lock(1)", "credit ledger of member_1", "payment row", "claim"] },
    { name: "a booking's own credit", operation: remainder(), invoice: "inv-1", stamped: () => [m.stampGrant, m.stampCancellation, m.stampEdit].forEach((stamp) => expect(stamp).not.toHaveBeenCalled()), link: { localModel: "Payment", localId: "pay_1", role: "APPLIED_CREDIT_REMAINDER_NOTE" }, locks: ["lock(1)", "credit ledger of member_1", "payment row", "claim"] },
  ])("$name", async ({ operation, invoice, stamped, link, locks }) => {
    expect(await answer(operation)).toMatchObject({ message: "Xero operation marked resolved, recording credit note CN-0040; it will drop off the active failure list." });
    expect(m.verify).toHaveBeenCalledWith(expect.objectContaining({ creditNoteNumber: "CN-0040", expectedAmountCents: 4_000, records: "credit", xeroInvoiceId: invoice, ownerXeroContactId: "contact-1" }));
    expect(m.order).toEqual(locks);
    expect(m.prisma.xeroSyncOperation.updateMany).toHaveBeenCalledWith({
      where: { id: "op_1", status: "FAILED", manuallyResolvedAt: null, xeroObjectId: null },
      data: expect.objectContaining({ manuallyResolvedReason: "Found it", manuallyResolvedById: "officer", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-1", xeroObjectNumber: "CN-0040" }),
    });
    stamped();
    expect(m.upsertLink).toHaveBeenCalledWith(expect.objectContaining({ ...link, xeroObjectId: "cn-1", active: true, metadata: expect.objectContaining({ recordedByHand: true }) }), { store: m.prisma });
    expect(m.recheck).toHaveBeenCalledTimes(1);
    expect(audits.audit.mock.calls).toEqual([[{
      outcome: "success", summary: "Xero operation marked resolved in Xero", details: "Found it",
      metadata: { operationId: "op_1", localModel: operation.localModel, localId: operation.localId, previousStatus: "FAILED", creditNoteId: "cn-1", creditNoteNumber: "CN-0040", amountCents: 4_000 },
    }]]);
  });

  it("a row resolved before the app asked keeps its mark, and its number is recorded", async () => {
    await answer(grant({ manuallyResolvedAt: NOW }));
    const claim = m.prisma.xeroSyncOperation.updateMany.mock.calls[0]![0];
    expect(claim.where.manuallyResolvedAt).toEqual(NOW);
    expect(claim.data).toEqual({ xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-1", xeroObjectNumber: "CN-0040" });
    expect(m.overlapping).not.toHaveBeenCalled();
  });

  it("any other row is not this module's", async () => expect(await answer(row({ entityType: "INVOICE" }))).toBeNull());
});

describe("a refusal records nothing and is audited", () => {
  it.each<[string, () => void, Operation, string | undefined, number, string | RegExp]>([
    ["no number", () => undefined, grant(), "", 400, /^This credit note backs a member's account credit\..*press Retry instead and the app makes it\.$/],
    ["no number, on a row resolved already", () => undefined, grant({ manuallyResolvedAt: NOW }), "", 400, /make one there for the same amount and give its number\.$/],
    ["a run still going", () => m.precheck.mockResolvedValue("A retry is running."), grant(), "CN-0040", 409, "A retry is running."],
    ["a note already on record", () => m.prisma.xeroObjectLink.findFirst.mockResolvedValue({ id: "link" }), cancellation(), "CN-0040", 409, memberCreditNoteAlreadyOnRecord(false)],
    ["a grant whose credit already names its note", () => m.prisma.memberCredit.findFirst.mockResolvedValue({ id: "credit_1" }), grant({ manuallyResolvedAt: NOW }), "CN-0040", 409, memberCreditNoteAlreadyOnRecord(true)],
    ["a booking that has gone", () => m.expectation.mockResolvedValue(null), cancellation(), "CN-0040", 409, /no longer exists/],
    ["a note Xero does not match", () => m.verify.mockRejectedValue(new ManualBookingPaymentError("It is for 30 dollars.", 409)), grant(), "CN-0030", 409, "It is for 30 dollars."],
    ["a retry that ran since", () => m.since.mockResolvedValue({ id: "retry" }), grant(), "CN-0040", 409, /^A retry of this credit note ran while/],
    ["a queued copy", () => m.queuedCopy.mockResolvedValue({ id: "copy" }), grant(), "CN-0040", 409, "A copy is queued."],
    ["a booking that needs the note no longer", () => m.unallocated.mockResolvedValue(0), remainder(), "CN-0040", 409, /^This booking no longer needs this credit note/],
    ["a booking whose cancel settled its credit", () => m.settledByCancel.mockResolvedValue(true), remainder(), "CN-0040", 409, /^This booking no longer needs this credit note/],
    ["a note another job made", () => m.prisma.xeroSyncOperation.findFirst.mockResolvedValue({ id: "op_2" }), grant(), "CN-0040", 409, handMadeNoteAlreadyRecordedMessage("CN-0040")],
    ["a note another credit names", () => m.held.mockResolvedValue(true), grant(), "CN-0040", 409, handMadeNoteAlreadyRecordedMessage("CN-0040")],
  ])("%s", async (_name, arrange, operation, number, status, message) => {
    arrange();
    expect(await answer(operation, number)).toEqual({ refused: { status, message: typeof message === "string" ? message : expect.stringMatching(message) } });
    expect(m.prisma.xeroSyncOperation.updateMany).not.toHaveBeenCalled();
    expect(m.upsertLink).not.toHaveBeenCalled();
    expect(audits.auditFailure.mock.calls).toEqual([["Xero operation not marked resolved: its credit note was refused", typeof message === "string" ? message : expect.stringMatching(message), { operationId: "op_1", creditNoteNumber: number || null, status }]]);
    expect(audits.audit).not.toHaveBeenCalled();
  });

  it("a claim that is lost rolls the whole record back", async () => {
    m.prisma.xeroSyncOperation.updateMany.mockResolvedValue({ count: 0 });
    expect(await answer(grant())).toEqual({ refused: { status: 409, message: expect.stringMatching(/changed while it was being resolved/) } });
    expect(m.stampGrant).not.toHaveBeenCalled();
    expect(m.upsertLink).not.toHaveBeenCalled();
  });

  it("an error nobody expected is thrown on", async () => {
    m.verify.mockRejectedValue(new Error("database gone"));
    await expect(answer(grant())).rejects.toThrow("database gone");
  });
});

describe("a retry that ran beside the mark takes it all back", () => {
  beforeEach(() => m.overlapping.mockResolvedValue({ id: "retry", status: "RUNNING", startedAt: NOW }));

  it("the mark, the link and the stamp", async () => {
    expect(await answer(grant())).toEqual({ refused: { status: 409, message: "A retry is running." } });
    expect(m.prisma.xeroSyncOperation.updateMany).toHaveBeenLastCalledWith({ where: expect.objectContaining({ id: "op_1", xeroObjectId: "cn-1" }), data: { manuallyResolvedAt: null, manuallyResolvedReason: null, manuallyResolvedById: null, xeroObjectId: null, xeroObjectNumber: null } });
    expect(m.prisma.xeroObjectLink.updateMany).toHaveBeenCalledWith({ where: expect.objectContaining({ localId: "credit_1", xeroObjectId: "cn-1" }), data: { active: false } });
    expect(m.prisma.memberCredit.updateMany).toHaveBeenCalledWith({ where: { xeroCreditNoteId: "cn-1" }, data: { xeroCreditNoteId: null } });
    expect(m.alert).not.toHaveBeenCalled();
  });

  it("leaves a mark that somebody has changed since", async () => {
    m.prisma.xeroSyncOperation.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await answer(grant());
    expect(m.prisma.xeroObjectLink.updateMany).not.toHaveBeenCalled();
  });

  it("tells the officers when it could not be taken back, and still fails", async () => {
    m.prisma.xeroSyncOperation.updateMany.mockResolvedValueOnce({ count: 1 }).mockRejectedValueOnce(new Error("database gone"));
    await expect(answer(grant())).rejects.toThrow("database gone");
    expect(m.alert).toHaveBeenCalledWith(expect.objectContaining({ errorType: "refund-ledger-divergence", errorMessage: expect.stringContaining("CN-0040") }));
  });
});

it("the list asks for no number where the note is on record, and an edit's own review always asks", async () => {
  m.prisma.xeroObjectLink.findFirst.mockResolvedValue({ id: "link" });
  const rows = [{ ...cancellation(), id: "on-record" }, { ...edit({ reviewTaskId: "task_1" }), id: "own-review" }, { ...row({ entityType: "INVOICE" }), id: "invoice" }];
  expect([...(await findMemberCreditNotesOnRecord(rows))]).toEqual(["on-record"]);
});
