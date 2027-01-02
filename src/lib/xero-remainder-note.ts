import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { exactPrefix } from "@/lib/prisma-exact-prefix";
import { APPLIED_CREDIT_REMAINDER_ALLOCATION_ROLE, APPLIED_CREDIT_REMAINDER_NOTE_ROLE } from "@/lib/xero-applied-credit-link-roles";
import { XeroRemainderNoteUnansweredError } from "@/lib/xero-applied-credit-operation-serialization";
import { buildXeroIdempotencyKey } from "@/lib/xero-sync";
import { firstUnsettledUnansweredCreate } from "@/lib/xero-unanswered-write";

/**
 * The credit note an applied-credit allocation makes for the part of a booking's
 * credit that no Xero note backs yet: its key, its row, and what is done when
 * Xero never answered for it (`INV-INT-058`, ALP-1198). The allocation that needs
 * the note makes it (`mintAppliedCreditRemainderNote`), so its row is never sent
 * again by itself: a retry of the row lets the allocation make it again.
 */

const KEY_PART = "applied-credit-remainder-note";

export const remainderNoteKey = (paymentId: string, amountCents: number) => buildXeroIdempotencyKey("payment", paymentId, KEY_PART, amountCents, "v1");

/** Every row that sent this payment's remainder note, whatever the amount. */
const remainderNoteCreatesWhere = (paymentId: string) =>
  ({
    direction: "OUTBOUND",
    entityType: "CREDIT_NOTE",
    operationType: "CREATE",
    localModel: "Payment",
    localId: paymentId,
    correlationKey: exactPrefix(`payment:${paymentId}:${KEY_PART}:`),
  }) satisfies Prisma.XeroSyncOperationWhereInput;

export function isRemainderNoteCreate<Row extends { entityType: string; operationType: string; localModel: string | null; localId: string | null; correlationKey: string | null }>(
  row: Row,
): row is Row & { localId: string } {
  return (
    row.entityType === "CREDIT_NOTE" &&
    row.operationType === "CREATE" &&
    row.localModel === "Payment" &&
    row.localId !== null &&
    Boolean(row.correlationKey?.startsWith(`payment:${row.localId}:${KEY_PART}:`))
  );
}

/** The note's amount, which its key carries (`remainderNoteKey`). */
export function remainderNoteCents(row: { correlationKey: string | null }): number | null {
  const cents = Number(row.correlationKey?.split(":").at(-2));
  return Number.isInteger(cents) && cents > 0 ? cents : null;
}

/** The remainder note this payment already has, if any. */
export async function existingRemainderNoteId(paymentId: string): Promise<string | null> {
  const link = await prisma.xeroObjectLink.findFirst({
    where: { localModel: "Payment", localId: paymentId, xeroObjectType: "CREDIT_NOTE", role: APPLIED_CREDIT_REMAINDER_NOTE_ROLE, active: true },
    select: { xeroObjectId: true },
  });
  return link?.xeroObjectId ?? null;
}

/**
 * The booking the app made this note for, where that booking is the member's,
 * or null: the question the other way round. Such a note's credit is the
 * member's own lots, which carry no note id, so nothing else says whose it is.
 */
export async function bookingOfMembersRemainderNote(
  db: Pick<Prisma.TransactionClient, "xeroObjectLink" | "payment">,
  xeroCreditNoteId: string,
  memberId: string,
): Promise<string | null> {
  const link = await db.xeroObjectLink.findFirst({
    where: { localModel: "Payment", xeroObjectType: "CREDIT_NOTE", xeroObjectId: xeroCreditNoteId, role: APPLIED_CREDIT_REMAINDER_NOTE_ROLE, active: true },
    select: { localId: true },
  });
  if (!link) return null;
  const payment = await db.payment.findFirst({ where: { id: link.localId, booking: { memberId } }, select: { bookingId: true } });
  return payment?.bookingId ?? null;
}

/** Whether that note's one allocation is recorded. */
export async function remainderNoteAllocated(paymentId: string): Promise<boolean> {
  const link = await prisma.xeroObjectLink.findFirst({
    where: { localModel: "Payment", localId: paymentId, xeroObjectType: "ALLOCATION", role: APPLIED_CREDIT_REMAINDER_ALLOCATION_ROLE, active: true },
    select: { id: true },
  });
  return link !== null;
}

/** No second note is made while Xero may already hold the first: the allocation waits, naming the note's own operation. */
export async function assertNoUnansweredRemainderNote(paymentId: string): Promise<void> {
  const note = await firstUnsettledUnansweredCreate(remainderNoteCreatesWhere(paymentId), prisma);
  if (note && !(await existingRemainderNoteId(paymentId))) throw new XeroRemainderNoteUnansweredError(paymentId, note.id);
}

/**
 * An officer's retry of the note's own row. It sends nothing: the row stops
 * holding the booking's allocation, which makes the note once on its next run.
 */
export async function releaseRemainderNote(operationId: string): Promise<{ message: string }> {
  const message = "Nothing was sent. The booking's credit allocation makes this credit note on its next run. If that allocation has failed, retry it too.";
  const released = await prisma.xeroSyncOperation.updateMany({
    where: { id: operationId, status: "FAILED", manuallyResolvedAt: null, xeroObjectId: null },
    data: { status: "CANCELLED", responsePayload: { skipped: "made-by-the-allocation", reason: message } },
  });
  return { message: released.count === 1 ? message : "Nothing was sent: this credit note's operation has moved on." };
}
