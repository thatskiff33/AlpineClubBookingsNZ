/**
 * ALP-1455 (`INV-PAY-154`, `INV-PAY-195`): a dispute on a group organiser's card payment reaches the group and the joiners
 * THAT payment paid for, and no others. The settlement names only the payment the group is on now, so an earlier one is
 * found by the refund debts that came out of it and proven by the one rule (`findGroupCardPaymentOfChild`).
 */
import type { Prisma } from "@prisma/client";

import { isCurrentGroupCardPayment } from "@/lib/group-joiner-payment";
import { groupSettlementOfOrganiserWhere } from "@/lib/group-organiser-paid";
import {
  cardPaymentIntentOfChild,
  findGroupCardPaymentOfChild,
  readGroupCardPaymentEvidence,
  type GroupCardPaymentEvidence,
  type PaidJoiner,
} from "@/lib/organiser-child-refund-source";
import { ORGANISER_CHILD_REFUND_KEY_WHERE } from "@/lib/payment-recovery-keys";
import { prisma } from "@/lib/prisma";
import { readDisputesByBookingId, type DisputeMarker } from "@/lib/stripe-dispute-hold";

type Db = Prisma.TransactionClient;

/** The organiser's booking of the group this card payment settled, now or earlier; null when it settled none. Reads Stripe only for an earlier payment the app's own rows do not prove. */
export async function organiserBookingOfGroupCardPayment(
  paymentIntentId: string,
  getPaymentIntent: (id: string) => Promise<GroupCardPaymentEvidence>,
): Promise<string | null> {
  const current = await prisma.groupBookingSettlement.findUnique({
    where: { stripePaymentIntentId: paymentIntentId },
    select: { groupBooking: { select: { organiserBookingId: true } } },
  });
  if (current) return current.groupBooking.organiserBookingId;
  const debt = await prisma.paymentRecoveryOperation.findFirst({
    where: { paymentIntentId, ...ORGANISER_CHILD_REFUND_KEY_WHERE },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { booking: { select: { organiserSettled: true, parentBookingId: true } } },
  });
  if (!debt) return null;
  const evidence = await readGroupCardPaymentEvidence(debt.booking, paymentIntentId, getPaymentIntent);
  return (await findGroupCardPaymentOfChild(prisma, debt.booking, paymentIntentId, evidence)) ? debt.booking.parentBookingId : null;
}

/** Whether a dispute recorded on the organiser's booking is on a card payment the group has since moved on from. */
export async function isEarlierGroupPayment(db: Db, organiserBookingId: string, paymentIntentId: string | null): Promise<boolean> {
  if (!paymentIntentId) return false;
  const settlement = await db.groupBookingSettlement.findFirst({ where: groupSettlementOfOrganiserWhere(organiserBookingId), select: { source: true, stripePaymentIntentId: true } });
  return settlement !== null && !isCurrentGroupCardPayment(settlement, paymentIntentId);
}

export type ShownDispute = Pick<DisputeMarker, "stripeDisputeId" | "status"> & { on: "this-booking" | "earlier-group-payment" | "organiser-payment" };

/** What the booking page shows an officer: the booking's own disputes, and a joiner's those on the card payment that paid for them. */
export async function readDisputesShownOnBooking(db: Db, booking: PaidJoiner & { id: string }): Promise<ShownDispute[]> {
  const own = (await readDisputesByBookingId(db, [booking.id])).get(booking.id) ?? [];
  const shown: ShownDispute[] = [];
  for (const { stripeDisputeId, status, paymentId, stripePaymentIntentId } of own) {
    const earlier = paymentId === null && (await isEarlierGroupPayment(db, booking.id, stripePaymentIntentId));
    shown.push({ stripeDisputeId, status, on: earlier ? "earlier-group-payment" : "this-booking" });
  }
  const intent = await cardPaymentIntentOfChild(db, booking);
  if (!intent) return shown;
  const group = await db.stripeDispute.findMany({ where: { stripePaymentIntentId: intent }, orderBy: [{ stripeCreatedAt: "desc" }, { stripeDisputeId: "asc" }], select: { stripeDisputeId: true, status: true } });
  return [...shown, ...group.map((dispute) => ({ ...dispute, on: "organiser-payment" as const }))];
}
