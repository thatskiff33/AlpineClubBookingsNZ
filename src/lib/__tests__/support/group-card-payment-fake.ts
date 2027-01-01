import { memberMoneyEventKeys } from "@/lib/member-money";
import { groupCardReceiptKeyPrefix } from "@/lib/member-money/internal/keys";

export interface GroupCardPaymentRows {
  settlement: Record<string, unknown> | null;
  receipts: { eventKey: string; account: string; amountCents: number; evidence: Record<string, unknown> }[];
  refunds: { paymentId: string; stripePaymentIntentId: string; amountCents: number }[];
  debts: { id: string; paymentId: string; paymentIntentId: string; idempotencyKey: string; amountCents: number; status: string; createdAt: Date }[];
}

const SETTLEMENT = "settle-1";
const cardReceipt = (eventKey: string, intent: string, amountCents: number) => ({ eventKey, account: "STRIPE_CLEARING", amountCents, evidence: { stripePaymentIntentId: intent } });

/** ALP-1433: a group whose first card payment (`pi_first`) took $90.00, now on a second (`pi_second`) of $45.00. Each has its receipt. */
export const groupPaidAgainRows = (): GroupCardPaymentRows => ({
  settlement: { id: SETTLEMENT, groupBookingId: "group-1", source: "STRIPE", stripePaymentIntentId: "pi_second", amountCents: 4_500, status: "SUCCEEDED", refundPlan: null },
  receipts: [
    cardReceipt(memberMoneyEventKeys.groupReceipt(SETTLEMENT), "pi_first", 9_000),
    cardReceipt(`${groupCardReceiptKeyPrefix(SETTLEMENT)}pi_second`, "pi_second", 4_500),
  ],
  refunds: [],
  debts: [],
});

type KeyArms = { idempotencyKey: { startsWith: string } }[];
const matchesKey = (key: string, arms: KeyArms) => arms.some(({ idempotencyKey }) => key.startsWith(idempotencyKey.startsWith));

/** The transaction a joiner's card payment is read from, its rows filtered and ordered as each query asks. */
export const groupCardPaymentFake = (rows: GroupCardPaymentRows) => ({
  groupBookingSettlement: {
    findFirst: async ({ where }: { where: { source?: string; stripePaymentIntentId?: { not: null } } }) => {
      const row = rows.settlement;
      if (row && where.source && row.source !== where.source) return null;
      if (row && where.stripePaymentIntentId && row.stripePaymentIntentId === null) return null;
      return row;
    },
  },
  memberMoneyEvent: {
    findMany: async () => rows.receipts.map(({ eventKey, ...line }) => ({ eventKey, journal: { lines: [line] } })),
    findUnique: async () => null,
  },
  paymentRefund: {
    aggregate: async ({ where }: { where: { stripePaymentIntentId?: string; paymentId?: string } }) => ({
      _sum: {
        amountCents: rows.refunds
          .filter((row) => (!where.stripePaymentIntentId || row.stripePaymentIntentId === where.stripePaymentIntentId) && (!where.paymentId || row.paymentId === where.paymentId))
          .reduce((sum, row) => sum + row.amountCents, 0),
      },
    }),
  },
  paymentRecoveryOperation: {
    findUnique: async ({ where }: { where: { idempotencyKey: string } }) => rows.debts.find((row) => row.idempotencyKey === where.idempotencyKey) ?? null,
    findFirst: async ({ where, orderBy }: { where: { paymentId: string; OR: KeyArms }; orderBy: { createdAt?: "asc" | "desc" }[] }) => {
      const found = rows.debts
        .filter((row) => row.paymentId === where.paymentId && matchesKey(row.idempotencyKey, where.OR))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      return (orderBy[0]?.createdAt === "desc" ? found.at(-1) : found[0]) ?? null;
    },
    findMany: async ({ where }: { where: { paymentIntentId: string; status: { not: string }; OR: KeyArms } }) =>
      rows.debts.filter((row) => row.paymentIntentId === where.paymentIntentId && row.status !== where.status.not && matchesKey(row.idempotencyKey, where.OR)),
  },
});
