import type { PrismaClient } from "@prisma/client";
import { getMemberCreditBalance } from "@/lib/member-credit";

export async function refundMoneySnapshot(db: PrismaClient, memberId: string, bookingId: string) {
  const orderBy = { id: "asc" } as const;
  const payment = await db.payment.findUniqueOrThrow({ where: { bookingId } });
  const paymentId = payment.id;
  return {
    payment,
    balance: await getMemberCreditBalance(memberId, db),
    credits: await db.memberCredit.findMany({ where: { memberId }, orderBy }),
    captures: await db.paymentTransaction.findMany({ where: { paymentId }, orderBy }),
    refunds: await db.paymentRefund.findMany({ where: { paymentId }, orderBy }),
    tasks: await db.manualRefundTask.findMany({ where: { bookingId }, orderBy }),
    recovery: await db.paymentRecoveryOperation.findMany({ where: { bookingId }, orderBy }),
    documents: await db.xeroObjectLink.findMany({ orderBy }),
    outbox: await db.xeroSyncOperation.findMany({ orderBy }),
  };
}
