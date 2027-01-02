import type { Prisma } from "@prisma/client";
import { readLateCaptureCardNotesInXero } from "@/lib/late-capture-card-notes-in-xero";
import { lateCaptureNotableRefundCents, readLateCaptureXeroReceipt } from "@/lib/late-capture-xero-receipt";
import { readPaymentVoids } from "@/lib/card-refund-void-cover";
import { prisma } from "@/lib/prisma";
import { findLateCaptureIntentsOnPayment, readRecordedRefundCentsByIntent } from "@/lib/refund-note-eligible-cash";

/** Late captures on the payment whose refunds no note of their own covers, net of what a voided note of theirs already holds back. */
export async function readLateCaptureNoteGaps(paymentId: string, db: Prisma.TransactionClient = prisma): Promise<Array<{ paymentIntentId: string; cents: number }>> {
  const byIntent = await readRecordedRefundCentsByIntent(paymentId, db);
  const gaps: Array<{ paymentIntentId: string; cents: number }> = [];
  let held: NonNullable<Awaited<ReturnType<typeof readPaymentVoids>>>["notes"] | null = null;
  for (const intent of await findLateCaptureIntentsOnPayment(paymentId, [...byIntent.keys()], db)) {
    const notable = lateCaptureNotableRefundCents(await readLateCaptureXeroReceipt(intent, db), byIntent.get(intent) ?? 0);
    const { inXeroCents } = await readLateCaptureCardNotesInXero(paymentId, intent, db);
    if (notable <= inXeroCents) continue;
    held ??= (await readPaymentVoids(db, paymentId))?.notes ?? [];
    const heldCents = held.filter((n) => n.paymentIntentId === intent).reduce((s, n) => s + n.awaitingOfficerCents + n.noneNeededCents, 0);
    const cents = notable - inXeroCents - heldCents;
    if (cents > 0) gaps.push({ paymentIntentId: intent, cents });
  }
  return gaps;
}
export const sumCents = (gaps: Array<{ cents: number }>) => gaps.reduce((s, g) => s + g.cents, 0);
