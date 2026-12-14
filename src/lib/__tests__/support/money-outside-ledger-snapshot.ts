/**
 * EVERYTHING ABOUT A BOOKING'S MONEY THAT IS NOT A BOOKING-LEDGER LINE, for a
 * real-PostgreSQL suite proving that a ledger-only writer (the back-post) or a
 * read-only report (an audit) moved none of it: the payment and its captures
 * and refunds, the member's credit rows and balance, hand-backs, refund debts,
 * and Xero's documents and outbox. Taken before and after, the two must be
 * equal.
 *
 * The Xero tables are read whole: the suites run one at a time on a disposable
 * database, and "no document or outbox row was written by anyone" is the claim.
 */
import type { PrismaClient } from "@prisma/client";

export async function moneyOutsideLedgerSnapshot(db: PrismaClient, memberId: string, bookingId: string) {
  // Imported here, never at the top: `@/lib/member-credit` builds the app's
  // Prisma client from DATABASE_URL when first loaded, and a real-PostgreSQL
  // suite points DATABASE_URL at its race database only in its own setup, after
  // every static import has run.
  const { getMemberCreditBalance } = await import("@/lib/member-credit");
  const orderBy = { id: "asc" } as const;
  const payment = await db.payment.findUniqueOrThrow({ where: { bookingId } });
  const paymentId = payment.id;
  return {
    payment,
    creditBalanceCents: await getMemberCreditBalance(memberId, db),
    credits: await db.memberCredit.findMany({ where: { memberId }, orderBy }),
    captures: await db.paymentTransaction.findMany({ where: { paymentId }, orderBy }),
    refunds: await db.paymentRefund.findMany({ where: { paymentId }, orderBy }),
    handBacks: await db.manualRefundTask.findMany({ where: { bookingId }, orderBy }),
    refundDebts: await db.paymentRecoveryOperation.findMany({ where: { bookingId }, orderBy }),
    xeroDocuments: await db.xeroObjectLink.findMany({ orderBy }),
    xeroOutbox: await db.xeroSyncOperation.findMany({ orderBy }),
  };
}
