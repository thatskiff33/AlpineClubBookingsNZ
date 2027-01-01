import type { Prisma } from "@prisma/client";
import { ADMIN_GRANT_CREDIT_NOTE_ROLE } from "@/lib/admin-grant-credit-note";
import { readAdminGrantCreditNotePayload } from "@/lib/admin-grant-credit-note-payload";
import { readPaymentHandMadeNoteExpectation, reconcileHandMadeNoteAfterRecording, verifyHandMadeRefundNote } from "@/lib/bank-refund-void-answer";
import { EXAMPLE_CREDIT_NOTE_NUMBER, handMadeNoteAlreadyRecordedMessage, offeredHandMadeNoteNumber } from "@/lib/bank-refund-void-follow-up-copy";
import { bookingOwner } from "@/lib/booking-owner";
import { clubFormatValues } from "@/lib/club-format-server";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { lockMemberCreditLedger } from "@/lib/member-credit-ledger-lock";
import { lockPaymentForRefundedTotal } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { accountCreditNoteHeld, stampBookingModificationCreditXeroNote, stampCancellationCreditXeroNote } from "@/lib/xero-account-credit-note-stamp";
import { stampAdminGrantCreditNote } from "@/lib/xero-admin-grant-credit-note";
import { appliedCreditSettledByCancel, unallocatedAppliedCents } from "@/lib/xero-applied-credit-ledger-state";
import { APPLIED_CREDIT_REMAINDER_NOTE_ROLE } from "@/lib/xero-applied-credit-link-roles";
import { ACCOUNT_CREDIT_NOTE_ROLE, MODIFICATION_ACCOUNT_CREDIT_NOTE_ROLE } from "@/lib/xero-booking-credit-note-link-roles";
import { notifyXeroSyncError } from "@/lib/xero-error-alert";
import { asRecord, readNumber, readString } from "@/lib/xero-json";
import { readAccountCreditNoteCredit, XERO_OUTBOX_MODIFICATION_ACCOUNT_CREDIT_NOTE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { getOperationQueueTypeHint } from "@/lib/xero-operation-queue-type-hint";
import { findQueuedLiveCopy, findRetryOverlappingMark, findRetryRunningOrSince, QUEUED_LIVE_COPY_REFUSAL, resolvePrecheckRefusal, retryRunningRefusal } from "@/lib/xero-operation-resolve-guards";
import { isAccountCreditNotePayload } from "@/lib/xero-payment-credit-note-payload";
import type { VerifiedHandMadeRefundNote } from "@/lib/xero-refund-note-check";
import { creditNoteCreateRowsRecordingWhere, xeroCreditNoteSnapshotMetadata } from "@/lib/xero-refund-note-status";
import { isRemainderNoteCreate, remainderNoteCents } from "@/lib/xero-remainder-note";
import { auditResolveAnswer, refusedAnswer, RESOLVE_ROW_CHANGED_MESSAGE, type ResolveAnswer, type ResolveAnswerInput, type ResolveAudit } from "@/lib/xero-resolve-answer";
import { upsertXeroObjectLink } from "@/lib/xero-sync";

/**
 * ALP-1198 (`INV-INT-028`, `INV-INT-058`): "RESOLVE" ON THE CREDIT NOTE THAT
 * BACKS A MEMBER'S ACCOUNT CREDIT RECORDS WHICH NOTE IT IS.
 *
 * Account credit is spent from the Xero note behind it. A note the app never
 * learnt the number of backs nothing here: an approved grant would wait for it
 * for ever, and any other credit would get a second note when it is spent. So,
 * as for a refund's note (`xero-resolve-refund-note.ts`), Resolve takes the
 * note's number, the note is checked in Xero outside any transaction, and it is
 * recorded with the mark exactly as the create would have recorded it.
 */

type Row = {
  entityType: string;
  operationType: string;
  localModel: string | null;
  localId: string | null;
  status: string;
  queueType: string | null;
  requestPayload: unknown;
  correlationKey: string | null;
  xeroObjectId: string | null;
};

/** Whose credit the note backs, and where the app records it. */
type NoteRecord = { localModel: string; localId: string; role: string; amountCents: number; paymentId: string | null } & (
  | { backs: "grant" | "remainder" | "cancellation"; memberCreditId?: string }
  | { backs: "edit"; ownForReview: boolean }
);

/** The record this row's note needs, or null where the row asks for no number: it names its note, or it is another document. */
export function memberCreditNoteRecord(row: Row): NoteRecord | null {
  if (row.status !== "FAILED" || row.xeroObjectId || row.entityType !== "CREDIT_NOTE" || row.operationType !== "CREATE" || !row.localModel || !row.localId) return null;
  const { localModel, localId } = row;
  const grant = readAdminGrantCreditNotePayload(row.requestPayload);
  if (grant) return { backs: "grant", localModel, localId, role: ADMIN_GRANT_CREDIT_NOTE_ROLE, amountCents: grant.amountCents, paymentId: null };
  if (isRemainderNoteCreate(row)) {
    const amountCents = remainderNoteCents(row);
    return amountCents === null ? null : { backs: "remainder", localModel, localId, role: APPLIED_CREDIT_REMAINDER_NOTE_ROLE, amountCents, paymentId: localId };
  }
  const payload = asRecord(row.requestPayload);
  const amountCents = readNumber(payload?.refundAmountCents);
  if (!payload || amountCents === null || amountCents <= 0) return null;
  if (getOperationQueueTypeHint(row) === XERO_OUTBOX_MODIFICATION_ACCOUNT_CREDIT_NOTE_TYPE) {
    return {
      backs: "edit", localModel, localId, role: MODIFICATION_ACCOUNT_CREDIT_NOTE_ROLE, amountCents,
      paymentId: readString(payload.paymentId), ownForReview: readString(payload.reviewTaskId) !== null,
    };
  }
  if (localModel !== "Payment" || !isAccountCreditNotePayload(payload)) return null;
  return { backs: "cancellation", localModel, localId, role: ACCOUNT_CREDIT_NOTE_ROLE, amountCents, paymentId: localId, ...readAccountCreditNoteCredit(payload) };
}

const NUMBER_NEEDED = `This credit note backs a member's account credit. Look for it in Xero and type its credit note number (for example ${EXAMPLE_CREDIT_NOTE_NUMBER}), so the app can check it and record which note it is.`;
const NOT_THERE = " If it is not in Xero, press Retry instead and the app makes it.";
const NOT_THERE_RESOLVED = " If it is not in Xero, make one there for the same amount and give its number.";
export const memberCreditNoteAlreadyOnRecord = (resolved: boolean) =>
  `The app already has this credit note's number, so nothing was recorded. ${resolved ? "There is nothing more to do here." : "Press Retry to finish this operation: it does not make another note."}`;
const NO_LONGER_NEEDED = "This booking no longer needs this credit note, so it was not recorded. Void it in Xero if it is there, then press Retry: nothing more is sent.";
const RETRY_RAN = "A retry of this credit note ran while you were resolving it, and it may have made one in Xero. Nothing was recorded. Wait for it to finish and check Xero before resolving again.";

type Reader = Pick<Prisma.TransactionClient, "memberCredit" | "payment">;

/** The row's record. A change's Retry from before ALP-1270 names no payment, so it is its booking's, as the Retry itself takes it. */
async function readNoteRecord(row: Row, db: Pick<Prisma.TransactionClient, "bookingModification">): Promise<NoteRecord | null> {
  const record = memberCreditNoteRecord(row);
  if (record?.backs !== "edit" || record.paymentId) return record;
  const change = await db.bookingModification.findUnique({ where: { id: record.localId }, select: { booking: { select: { payment: { select: { id: true } } } } } });
  return { ...record, paymentId: change?.booking.payment?.id ?? null };
}

/** The member whose credit the note backs, with their booking. Null for an organisation's booking, which holds no member credit. */
async function creditOwner(record: NoteRecord, db: Reader): Promise<{ memberId: string; bookingId: string | null } | null> {
  if (record.backs === "grant") {
    const credit = await db.memberCredit.findUnique({ where: { id: record.localId }, select: { memberId: true } });
    return credit && { memberId: credit.memberId, bookingId: null };
  }
  const payment = record.paymentId
    ? await db.payment.findUnique({ where: { id: record.paymentId }, select: { booking: { select: { id: true, memberId: true } } } })
    : null;
  const memberId = payment ? bookingOwner(payment.booking).memberId : null;
  return payment && memberId ? { memberId, bookingId: payment.booking.id } : null;
}

/** The Xero contact of the member a grant credits, which its create sends the note to. */
async function grantContactId(creditId: string): Promise<string | null> {
  const credit = await prisma.memberCredit.findUnique({ where: { id: creditId }, select: { member: { select: { xeroContactId: true } } } });
  return credit?.member.xeroContactId ?? null;
}

/** The note as Xero holds it, checked: the amount, the currency and the contact this row's create sent it to. */
async function checkedNote(record: NoteRecord, creditNoteNumber: string): Promise<VerifiedHandMadeRefundNote> {
  // Only the remainder note is made for the booking's own invoice; the others float on the contact.
  const payment = record.paymentId ? await readPaymentHandMadeNoteExpectation(record.paymentId) : null;
  const target =
    record.backs === "grant"
      ? { xeroInvoiceId: null, ownerXeroContactId: await grantContactId(record.localId) }
      : payment && (record.backs === "remainder" ? payment : { ...payment, xeroInvoiceId: null });
  if (!target) throw new ManualBookingPaymentError("The booking this credit note belongs to no longer exists, so there is nothing to check the note against.", 409);
  return verifyHandMadeRefundNote({ creditNoteNumber, format: await clubFormatValues(), expectedAmountCents: record.amountCents, records: "credit", ...target });
}

const sameRecord = (record: NoteRecord) => ({ localModel: record.localModel, localId: record.localId, role: record.role, xeroObjectType: "CREDIT_NOTE" });

/** What the create does once Xero answers: the credit names its note. */
async function stampCredit(record: NoteRecord, creditNoteId: string, tx: Prisma.TransactionClient): Promise<void> {
  if (record.backs === "remainder") return;
  if (record.backs === "grant") return stampAdminGrantCreditNote(record.localId, record.amountCents, creditNoteId, tx);
  const owner = await creditOwner(record, tx);
  if (!owner?.bookingId) return;
  const stamp = { memberId: owner.memberId, bookingId: owner.bookingId, refundAmountCents: record.amountCents, creditNoteId };
  if (record.backs === "edit") return stampBookingModificationCreditXeroNote({ ...stamp, bookingModificationId: record.localId }, tx);
  await stampCancellationCreditXeroNote({ ...stamp, memberCreditId: record.memberCreditId }, tx);
}

/** `lock(1)`, the owner's credit ledger, then the payment's row (`INV-LOCK-002`). */
async function lockMemberCreditNoteRecord(record: NoteRecord, tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
  const owner = await creditOwner(record, tx);
  if (owner) await lockMemberCreditLedger(owner.memberId, tx);
  if (record.paymentId) await lockPaymentForRefundedTotal(tx, record.paymentId);
}

type Mark = { resolvedAt: Date; markedNow: boolean };

/** The mark, the note on the row, its link and the credit's stamp, together or not at all. */
async function recordMemberCreditNote(input: { operationId: string; note: VerifiedHandMadeRefundNote; readAt: Date; reason: string; resolvedById: string; record: NoteRecord }): Promise<Mark> {
  const { note, operationId } = input;
  const refuse = (message: string): never => {
    throw new ManualBookingPaymentError(message, 409);
  };
  return prisma.$transaction(async (tx) => {
    await lockMemberCreditNoteRecord(input.record, tx);
    const row = await tx.xeroSyncOperation.findUnique({ where: { id: operationId } });
    const record = row && (await readNoteRecord(row, tx));
    if (!row || !record || record.localId !== input.record.localId || record.amountCents !== note.amountCents) return refuse(RESOLVE_ROW_CHANGED_MESSAGE);
    if (await findRetryRunningOrSince(operationId, input.readAt, tx)) return refuse(RETRY_RAN);
    if (await findQueuedLiveCopy(row, tx)) return refuse(QUEUED_LIVE_COPY_REFUSAL);
    if (await noteOnRecord(record, tx)) return refuse(memberCreditNoteAlreadyOnRecord(row.manuallyResolvedAt !== null));
    if (record.backs === "remainder" && !(await bookingStillNeedsNote(record.localId, tx))) return refuse(NO_LONGER_NEEDED);
    const recordedByRow = await tx.xeroSyncOperation.findFirst({ where: { ...creditNoteCreateRowsRecordingWhere(note.creditNoteId), id: { not: operationId } }, select: { id: true } });
    // A link this record's own withdrawn mark retired is taken back below; any other says the note is something else's.
    const recordedByLink = await tx.xeroObjectLink.findFirst({
      where: { xeroObjectType: "CREDIT_NOTE", xeroObjectId: note.creditNoteId, NOT: { ...sameRecord(record), active: false } },
      select: { id: true },
    });
    if (recordedByRow || recordedByLink || (await accountCreditNoteHeld(note.creditNoteId, tx))) return refuse(handMadeNoteAlreadyRecordedMessage(note.creditNoteNumber));
    // A row resolved before the app asked for the number keeps the mark it has.
    const markedNow = row.manuallyResolvedAt === null;
    const resolvedAt = row.manuallyResolvedAt ?? new Date();
    const claimed = await tx.xeroSyncOperation.updateMany({
      where: { id: operationId, status: "FAILED", manuallyResolvedAt: row.manuallyResolvedAt, xeroObjectId: null },
      data: {
        ...(markedNow ? { manuallyResolvedAt: resolvedAt, manuallyResolvedReason: input.reason, manuallyResolvedById: input.resolvedById } : {}),
        xeroObjectType: "CREDIT_NOTE", xeroObjectId: note.creditNoteId, xeroObjectNumber: note.creditNoteNumber,
      },
    });
    if (claimed.count !== 1) return refuse(RESOLVE_ROW_CHANGED_MESSAGE);
    await stampCredit(record, note.creditNoteId, tx);
    await upsertXeroObjectLink(
      { ...sameRecord(record), xeroObjectId: note.creditNoteId, xeroObjectNumber: note.creditNoteNumber, active: true, metadata: { ...xeroCreditNoteSnapshotMetadata(note), recordedByHand: true }, mergeMetadata: true },
      { store: tx },
    );
    return { resolvedAt, markedNow };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

/** Whether the app already has this document's note on record, whose create adopts it. One raised for its own review never does. */
async function noteOnRecord(record: NoteRecord, db: Pick<Prisma.TransactionClient, "xeroObjectLink" | "memberCredit">): Promise<boolean> {
  if (record.backs === "edit" && record.ownForReview) return false;
  if (await db.xeroObjectLink.findFirst({ where: { ...sameRecord(record), active: true }, select: { id: true } })) return true;
  if (record.backs !== "grant") return false;
  // A grant's create finds its note through the credit too, which names it before the link does.
  return (await db.memberCredit.findFirst({ where: { id: record.localId, xeroCreditNoteId: { not: null } }, select: { id: true } })) !== null;
}

/** The rows of one page of the Xero operations list whose note is already on record, so that Resolve asks for no number (`resolveCreditNotePrompt`). */
export async function findMemberCreditNotesOnRecord(operations: Array<Row & { id: string }>): Promise<Set<string>> {
  const onRecord = new Set<string>();
  for (const operation of operations) {
    const record = memberCreditNoteRecord(operation);
    if (record && (await noteOnRecord(record, prisma))) onRecord.add(operation.id);
  }
  return onRecord;
}

/** The allocation that makes a remainder note stops once the booking's credit is applied, given back or settled by its cancel. */
async function bookingStillNeedsNote(paymentId: string, tx: Prisma.TransactionClient): Promise<boolean> {
  const payment = await tx.payment.findUnique({ where: { id: paymentId }, select: { bookingId: true } });
  return payment !== null && (await unallocatedAppliedCents(payment.bookingId, tx)) > 0 && !(await appliedCreditSettledByCancel(payment.bookingId, tx));
}

/** Everything `recordMemberCreditNote` wrote, taken back under the same locks: a retry was running beside the mark. */
async function withdrawMemberCreditNote(operationId: string, record: NoteRecord, note: VerifiedHandMadeRefundNote, resolvedAt: Date): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockMemberCreditNoteRecord(record, tx);
    const withdrawn = await tx.xeroSyncOperation.updateMany({
      where: { id: operationId, manuallyResolvedAt: resolvedAt, xeroObjectId: note.creditNoteId },
      data: { manuallyResolvedAt: null, manuallyResolvedReason: null, manuallyResolvedById: null, xeroObjectId: null, xeroObjectNumber: null },
    });
    if (withdrawn.count !== 1) return;
    await tx.xeroObjectLink.updateMany({ where: { ...sameRecord(record), xeroObjectId: note.creditNoteId }, data: { active: false } });
    await tx.memberCredit.updateMany({ where: { xeroCreditNoteId: note.creditNoteId }, data: { xeroCreditNoteId: null } });
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}

/**
 * The resolve route's answer for such a row, or null where the row is not one.
 * A row resolved earlier without its note's number (the app did not ask then)
 * is answered here too, so its credit does not wait for ever.
 */
export async function answerMemberCreditNoteResolve(input: ResolveAnswerInput<{ creditNoteNumber?: string }>, audits: ResolveAudit): Promise<ResolveAnswer | null> {
  const record = await readNoteRecord(input.operation, prisma);
  if (!record) return null;
  const number = offeredHandMadeNoteNumber(input.offered.creditNoteNumber);
  return auditResolveAnswer(
    await recordAnswer(input, record, number),
    input,
    { refused: "Xero operation not marked resolved: its credit note was refused", recorded: "Xero operation marked resolved in Xero", offered: { creditNoteNumber: number ?? null } },
    audits,
  );
}

async function recordAnswer(input: ResolveAnswerInput<unknown>, record: NoteRecord, number: string | undefined): Promise<ResolveAnswer> {
  const { operation } = input;
  const precheck = await resolvePrecheckRefusal(operation);
  if (precheck) return refusedAnswer(409, precheck);
  if (await noteOnRecord(record, prisma)) return refusedAnswer(409, memberCreditNoteAlreadyOnRecord(operation.manuallyResolvedAt !== null));
  if (!number) return refusedAnswer(400, NUMBER_NEEDED + (operation.manuallyResolvedAt ? NOT_THERE_RESOLVED : NOT_THERE));

  let note: VerifiedHandMadeRefundNote;
  let mark: Mark;
  try {
    note = await checkedNote(record, number);
    mark = await recordMemberCreditNote({ ...input, operationId: operation.id, note, record });
  } catch (error) {
    if (error instanceof ManualBookingPaymentError) return refusedAnswer(error.status, error.message);
    throw error;
  }
  const retry = mark.markedNow ? await findRetryOverlappingMark(operation.id, mark.resolvedAt) : null;
  if (retry) {
    try {
      await withdrawMemberCreditNote(operation.id, record, note, mark.resolvedAt);
    } catch (error) {
      await notifyXeroSyncError({
        errorType: "refund-ledger-divergence",
        operation: `xero-resolve-withdraw:${operation.id}`,
        errorMessage: `Xero operation ${operation.id} was marked resolved by hand, recording credit note ${note.creditNoteNumber}, while a retry of it was running, and the app could not take that mark back. The retry may make a second credit note for the same credit: check Xero for two notes and void one.`,
      }).catch(() => undefined);
      throw error;
    }
    return refusedAnswer(409, retryRunningRefusal(retry));
  }
  // Outside any lock: a void since the check marks the new link voided at once.
  await reconcileHandMadeNoteAfterRecording(note, { alertKey: "xero-resolve-hand-made-note", recordedFor: "a member's account credit" });
  return {
    message: `Xero operation marked resolved, recording credit note ${note.creditNoteNumber}; it will drop off the active failure list.`,
    metadata: { creditNoteId: note.creditNoteId, creditNoteNumber: note.creditNoteNumber, amountCents: note.amountCents },
  };
}
