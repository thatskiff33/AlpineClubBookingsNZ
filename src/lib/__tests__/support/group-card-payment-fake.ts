import { memberMoneyEventKeys } from "@/lib/member-money";
import { groupCardReceiptKeyPrefix } from "@/lib/member-money/internal/keys";
import { matchesWhere, type WhereInput } from "./prisma-where";

export interface GroupCardPaymentRows {
  settlement: Record<string, unknown> | null;
  receipts: { eventKey: string; account: string; amountCents: number; evidence: Record<string, unknown> }[];
  refunds: { paymentId: string; stripePaymentIntentId: string; amountCents: number; status?: string }[];
  debts: { id: string; paymentId: string; paymentIntentId: string; idempotencyKey: string; amountCents: number; status: string; createdAt: Date }[];
}

const SETTLEMENT = "settle-1";
const cardReceipt = (eventKey: string, intent: string, amountCents: number) => ({ eventKey, account: "STRIPE_CLEARING", amountCents, evidence: { stripePaymentIntentId: intent } });

/** ALP-1433: a group whose first card payment (`pi_first`) took $90.00, now on a second (`pi_second`) of $45.00. Each has its receipt. */
export const groupPaidAgainRows = (): GroupCardPaymentRows => ({
  settlement: { id: SETTLEMENT, groupBookingId: "group-1", groupBooking: { organiserBookingId: "organiser-1" }, source: "STRIPE", stripePaymentIntentId: "pi_second", amountCents: 4_500, status: "SUCCEEDED", refundPlan: null },
  receipts: [
    cardReceipt(memberMoneyEventKeys.groupReceipt(SETTLEMENT), "pi_first", 9_000),
    cardReceipt(`${groupCardReceiptKeyPrefix(SETTLEMENT)}pi_second`, "pi_second", 4_500),
  ],
  refunds: [],
  debts: [],
});

export function firstGroupDebt(debts: GroupCardPaymentRows["debts"], { where, orderBy }: {
  where: WhereInput;
  orderBy: { createdAt?: "asc" | "desc"; id?: "asc" | "desc" }[];
}) {
  return debts.filter((row) => matchesWhere(row, where)).sort((left, right) => {
    for (const { createdAt, id } of orderBy) {
      const difference = createdAt ? left.createdAt.getTime() - right.createdAt.getTime() : left.id.localeCompare(right.id);
      if (difference) return (createdAt ?? id) === "desc" ? -difference : difference;
    }
    return 0;
  })[0] ?? null;
}

/** The transaction a joiner's card payment is read from, its rows filtered and ordered as each query asks. */
export const groupCardPaymentFake = (rows: GroupCardPaymentRows) => ({
  groupBookingSettlement: {
    findFirst: async ({ where }: { where: WhereInput }) => {
      const row = rows.settlement;
      return row && matchesWhere(row, where) ? row : null;
    },
  },
  memberMoneyEvent: {
    findMany: async () => rows.receipts.map(({ eventKey, ...line }) => ({ eventKey, journal: { lines: [line] } })),
    findUnique: async () => null,
  },
  paymentRefund: {
    aggregate: async ({ where }: { where: WhereInput }) => ({
      _sum: {
        amountCents: rows.refunds
          .filter((row) => matchesWhere({ status: "succeeded", ...row }, where))
          .reduce((sum, row) => sum + row.amountCents, 0),
      },
    }),
  },
  paymentRecoveryOperation: {
    findUnique: async ({ where }: { where: WhereInput }) => rows.debts.find((row) => matchesWhere(row, where)) ?? null,
    findFirst: async (query: Parameters<typeof firstGroupDebt>[1]) => firstGroupDebt(rows.debts, query),
    findMany: async ({ where }: { where: WhereInput }) => rows.debts.filter((row) => matchesWhere(row, where)),
  },
});
