/**
 * ALP-1424 (`INV-PAY-195`): the one rule for "this card payment settled this group", and the cap on a refund sent out
 * of it, over a fake transaction whose rows are filtered as the queries ask. `member-money-group-refunds.realdb.test.ts`
 * proves the send and the close on PostgreSQL.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { memberMoneyEventKeys as keys } from "@/lib/member-money";
import { groupCardReceiptKeyPrefix } from "@/lib/member-money/internal/keys";
import { ORGANISER_EXTRA_RECEIPT_REASON } from "@/lib/organiser-extra-state";
import { ORGANISER_CARD_APPEAL_REFUND_KEY_PREFIX, ORGANISER_CHILD_REFUND_KEY_PREFIX } from "@/lib/payment-recovery-keys";

vi.mock("server-only", () => ({}));

import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import type { GroupCardPaymentRows } from "./support/group-card-payment-fake";
import { matchesWhere, type WhereInput } from "./support/prisma-where";

const A = "pi_first";
const B = "pi_second";
const SETTLEMENT = "settle-1";
const GROUP = "group-1";
const BOOKING = { organiserSettled: true, parentBookingId: "organiser-booking" };

interface Receipt { eventKey: string; account: string; amountCents: number; evidence: Record<string, unknown> }
type Debt = GroupCardPaymentRows["debts"][number];

const rows = vi.hoisted(() => ({
  settlement: null as Record<string, unknown> | null,
  receipts: [] as Receipt[],
  /** Payments the journal recorded as settling nothing, and whether that record has since been reversed. */
  settledNothing: {} as Record<string, "stands" | "reversed">,
  refunds: [] as { paymentId?: string; stripePaymentIntentId: string; amountCents: number; status?: string }[],
  debts: [] as Debt[],
  /** Each joiner's payment of $45.00, and what the organiser has paid for them later on an invoice of its own. */
  extras: {} as Record<string, number>,
  /** What a bank transfer paid of a closed debt, by debt id. */
  bankPaid: {} as Record<string, number>,
  lockStatements: 0,
}));

vi.mock("@/lib/prisma", () => {
  const db = {
    $executeRaw: async () => { rows.lockStatements += 1; return 1; },
    groupBookingSettlement: {
      updateMany: async ({ where, data }: { where: WhereInput; data: { status: string } }) => {
        if (rows.settlement && matchesWhere(rows.settlement, where)) Object.assign(rows.settlement, data);
      },
      findFirst: async ({ where }: { where: { groupBooking: { organiserBookingId: string } } }) =>
        where.groupBooking.organiserBookingId === "organiser-booking" ? rows.settlement : null,
    },
    memberMoneyEvent: {
      findMany: async () => rows.receipts.map(({ eventKey, ...line }) => ({ eventKey, journal: { lines: [line] } })),
      findUnique: async ({ where }: { where: { eventKey: string } }) => {
        const entry = Object.entries(rows.settledNothing).find(([intent]) => `capture:${intent}` === where.eventKey);
        return entry ? { journal: { id: "j-1", reversedBy: entry[1] === "reversed" ? { id: "r-1" } : null, applications: [], lines: [] } } : null;
      },
    },
    payment: {
      findMany: async ({ where }: { where: WhereInput }) => ["one", "two"].map((id) => ({
        id, amountCents: 4_500 + (rows.extras[id] ?? 0),
        transactions: rows.extras[id] ? [{ amountCents: rows.extras[id], status: "SUCCEEDED", reason: ORGANISER_EXTRA_RECEIPT_REASON }] : [],
      })).filter((row) => matchesWhere(row, where)),
    },
    paymentRefund: {
      groupBy: async ({ where }: { where: WhereInput }) => {
        const totals = new Map<string, number>();
        for (const row of rows.refunds) {
          if (row.paymentId && matchesWhere(row, where)) totals.set(row.paymentId, (totals.get(row.paymentId) ?? 0) + row.amountCents);
        }
        return [...totals].map(([paymentId, amountCents]) => ({ paymentId, _sum: { amountCents } }));
      },
      aggregate: async ({ where }: { where: { stripePaymentIntentId: string } }) => ({
        _sum: { amountCents: rows.refunds.filter((row) => row.stripePaymentIntentId === where.stripePaymentIntentId).reduce((sum, row) => sum + row.amountCents, 0) },
      }),
    },
    paymentRecoveryOperation: {
      findUniqueOrThrow: async ({ where }: { where: { id: string } }) => {
        const row = rows.debts.find(({ id }) => id === where.id);
        if (!row) throw new Error(`no debt ${where.id}`);
        return row;
      },
      findMany: async ({ where }: { where: WhereInput }) => rows.debts.filter((row) => matchesWhere(row, where)),
    },
    manualRefundTask: {
      findMany: async ({ where }: { where: { occurrenceKey: { in: string[] } } }) =>
        Object.entries(rows.bankPaid)
          .map(([id, amountCents]) => ({ kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: `card-refund-paid-another-way:${id}`, createdAt: new Date("2026-07-01T00:00:00.000Z"), amountCents, raisedAmountCents: null }))
          .filter((row) => where.occurrenceKey.in.includes(row.occurrenceKey)),
    },
  };
  return { prisma: { ...db, $transaction: (run: (tx: typeof db) => Promise<unknown>) => run(db) } };
});

import { prisma } from "@/lib/prisma";
import {
  assertGroupCardPaymentCoversDebts,
  cardPaymentIntentOfChild,
  findEarlierCardPaymentOfChild,
  findGroupCardPaymentOfChild,
  readGroupCardPaymentEvidence,
  settleGroupCardPaymentStatus,
  type GroupCardPaymentEvidence,
} from "@/lib/organiser-child-refund-source";

const receipt = (intent: string, cents: number, eventKey: string = keys.groupReceipt(SETTLEMENT)): Receipt =>
  ({ eventKey, account: "STRIPE_CLEARING", amountCents: cents, evidence: { stripePaymentIntentId: intent } });
const laterReceipt = (intent: string, cents: number) => receipt(intent, cents, `${groupCardReceiptKeyPrefix(SETTLEMENT)}${intent}`);
const intentOf = (overrides: Partial<Record<keyof GroupCardPaymentEvidence, unknown>> = {}) =>
  ({ id: A, status: "succeeded", amount_received: 9_000, metadata: { type: "group_settlement", groupBookingId: GROUP }, ...overrides }) as GroupCardPaymentEvidence;
const debt = (id: string, overrides: Partial<Debt> = {}): Debt =>
  ({ id, paymentId: `pay-${id}`, paymentIntentId: A, idempotencyKey: `${ORGANISER_CHILD_REFUND_KEY_PREFIX}cancel_${id}`, amountCents: 4_500, status: "PROCESSING", createdAt: new Date("2026-06-01T00:00:00.000Z"), ...overrides });
const proven = (evidence: GroupCardPaymentEvidence | null = null, intent = A) => findGroupCardPaymentOfChild(prisma as never, BOOKING, intent, evidence);

beforeEach(() => {
  // The group's first card payment took $90.00; it is on the second, of $45.00, now.
  rows.settlement = { id: SETTLEMENT, groupBookingId: GROUP, source: "STRIPE", stripePaymentIntentId: B, amountCents: 4_500 };
  rows.receipts = [receipt(A, 9_000), laterReceipt(B, 4_500)];
  rows.settledNothing = {};
  rows.refunds = [];
  rows.debts = [];
  rows.bankPaid = {};
  rows.extras = {};
  rows.lockStatements = 0;
});

describe("which disputed card payment reaches a joiner", () => {
  const payment = { id: "pay-one", source: "STRIPE", status: "REFUNDED" };
  const intent = (changes = {}) => cardPaymentIntentOfChild(prisma, { ...BOOKING, payment: { ...payment, ...changes } });

  it("uses the earlier payment for a refunded joiner even before the first receipt", async () => {
    rows.receipts = [];
    rows.debts = [debt("one")];
    expect(await intent()).toBe(A);
    expect(await intent({ id: "pay-two", status: "SUCCEEDED" })).toBe(B);
  });

  it("does not give a pending or bank joiner the card dispute", async () => {
    expect(await intent({ status: "PENDING" })).toBeNull();
    expect(await intent({ source: "INTERNET_BANKING" })).toBeNull();
    rows.settlement = { ...rows.settlement, source: "INTERNET_BANKING" };
    expect(await intent()).toBeNull();
  });
});

describe("what the organiser has had back", () => {
  const payment = { settlementId: SETTLEMENT, paymentIntentId: A, capturedCents: 9_000 };
  const refresh = () => settleGroupCardPaymentStatus(prisma as never, payment);

  beforeEach(() => {
    rows.settlement = { id: SETTLEMENT, stripePaymentIntentId: A, status: "SUCCEEDED" };
    rows.debts = [debt("first", { paymentId: "one", status: "SUCCEEDED" }), debt("rest", { paymentId: "one", status: "SUCCEEDED" }),
      debt("other", { paymentId: "two", status: "SUCCEEDED", paymentIntentId: B }), debt("open", { paymentId: "two" })];
    rows.bankPaid = { first: 2_000, rest: 2_500, other: 4_500, open: 4_500 };
    rows.refunds = [{ paymentId: "two", stripePaymentIntentId: B, status: "succeeded", amountCents: 4_500 },
      { paymentId: "two", stripePaymentIntentId: A, status: "failed", amountCents: 4_500 }];
  });

  it("counts both bank closes and only this payment's counted refunds to the last cent", async () => {
    await refresh();
    expect(rows.settlement?.status).toBe("PARTIALLY_REFUNDED");
    rows.refunds.push({ paymentId: "two", stripePaymentIntentId: A, status: "succeeded", amountCents: 4_499 });
    expect(await refresh()).toBe(4_499);
    expect(rows.settlement?.status).toBe("PARTIALLY_REFUNDED");
    rows.refunds.push({ paymentId: "two", stripePaymentIntentId: A, status: "succeeded", amountCents: 1 });
    expect(await refresh()).toBe(4_500);
    expect(rows.settlement?.status).toBe("REFUNDED");
  });

  it("never credits a double return to the other joiner", async () => {
    rows.refunds.push({ paymentId: "one", stripePaymentIntentId: A, status: "succeeded", amountCents: 4_500 });
    expect(await refresh()).toBe(4_500);
    expect(rows.settlement?.status).toBe("PARTIALLY_REFUNDED");
  });

  it("MUTATION: an extra the organiser paid later is no part of the share a bank close gives back", async () => {
    // Ana's $45.00 went back twice and Ben had $35.00, so $10.00 of Ben's is still held. Read raw, Ana's payment says $55.00.
    rows.extras = { one: 1_000 };
    rows.refunds.push({ paymentId: "one", stripePaymentIntentId: A, status: "succeeded", amountCents: 4_500 },
      { paymentId: "two", stripePaymentIntentId: A, status: "succeeded", amountCents: 3_500 });
    expect(await refresh()).toBe(8_000);
    expect(rows.settlement?.status).toBe("PARTIALLY_REFUNDED");
  });

  it("a card return over one share cannot subtract a cent from recorded card cash", async () => {
    rows.refunds.push({ paymentId: "one", stripePaymentIntentId: A, status: "succeeded", amountCents: 4_501 },
      { paymentId: "two", stripePaymentIntentId: A, status: "succeeded", amountCents: 4_499 });
    expect(await refresh()).toBe(9_000);
    expect(rows.settlement?.status).toBe("REFUNDED");
  });

  it.each([[SETTLEMENT, B, "SUCCEEDED"], ["other", A, "SUCCEEDED"], [SETTLEMENT, A, "PENDING"], [SETTLEMENT, A, "REFUNDED"]])(
    "leaves a different settlement, intent or starting status alone: %s %s %s", async (id, stripePaymentIntentId, status) => {
      rows.settlement = { id, stripePaymentIntentId, status };
      await refresh();
      expect(rows.settlement.status).toBe(status);
    });
});

describe("which card payment settled a joiner's group", () => {
  it("is the payment the settlement is on now, for what the settlement took", async () => {
    rows.receipts = [];
    expect(await proven(null, B)).toEqual({ settlementId: SETTLEMENT, paymentIntentId: B, capturedCents: 4_500 });
  });

  it("is an earlier payment its own receipt names, for what that receipt took and never the later one's cents", async () => {
    expect(await proven()).toEqual({ settlementId: SETTLEMENT, paymentIntentId: A, capturedCents: 9_000 });
    // The same once the group has been paid again by bank transfer.
    rows.settlement = { ...rows.settlement, source: "INTERNET_BANKING", stripePaymentIntentId: null };
    expect(await proven()).toEqual({ settlementId: SETTLEMENT, paymentIntentId: A, capturedCents: 9_000 });
  });

  it.each([
    ["no receipt at all", () => []],
    ["the later payment's receipt under the settlement's own key", () => [receipt(B, 4_500)]],
    ["a receipt that does not say which payment it was", () => [{ ...receipt(A, 9_000), evidence: {} }, laterReceipt(B, 4_500)]],
  ])("with %s, is the payment Stripe says carries this group's id, for what Stripe received", async (_name, receipts) => {
    rows.receipts = receipts();
    expect(await proven()).toBeNull();
    expect(await proven(intentOf())).toEqual({ settlementId: SETTLEMENT, paymentIntentId: A, capturedCents: 9_000 });
  });

  it.each([
    ["another group's payment", { metadata: { type: "group_settlement", groupBookingId: "another-group" } }],
    ["a payment that is not a group's", { metadata: { type: "additional", groupBookingId: GROUP } }],
    ["a payment Stripe never completed", { status: "canceled" }],
    ["Stripe's copy of a different payment", { id: "pi_other" }],
  ])("is never %s", async (_name, overrides) => {
    rows.receipts = [];
    expect(await proven(intentOf(overrides))).toBeNull();
  });

  it("is never one the journal holds as settling nothing, unless that record was reversed", async () => {
    rows.receipts = [];
    rows.settledNothing = { [A]: "stands" };
    expect(await proven(intentOf())).toBeNull();
    rows.settledNothing = { [A]: "reversed" };
    expect(await proven(intentOf())).toMatchObject({ capturedCents: 9_000 });
  });

  it("is none for a booking the organiser did not settle, or with no settlement", async () => {
    expect(await findGroupCardPaymentOfChild(prisma as never, { ...BOOKING, organiserSettled: false }, A, intentOf())).toBeNull();
    rows.settlement = null;
    expect(await proven(intentOf())).toBeNull();
  });
});

describe("the earlier payment that paid for a joiner, once the group has been paid again (ALP-1433)", () => {
  const JOINER_PAYMENT = "pay-joiner";
  const earlier = (booking = BOOKING) => findEarlierCardPaymentOfChild(prisma as never, booking, JOINER_PAYMENT);
  const owed = (id: string, intent: string, day: string, overrides: Partial<Debt> = {}) =>
    debt(id, { paymentId: JOINER_PAYMENT, paymentIntentId: intent, createdAt: new Date(`${day}T00:00:00.000Z`), ...overrides });

  it("is none for a joiner with no refund debt of their own", async () => {
    rows.debts = [debt("another-joiner"), owed("not-a-joiner-refund", A, "2026-06-01", { idempotencyKey: "booking_cancel_refund_recovery_b" })];
    expect(await earlier()).toBeNull();
  });

  it("MUTATION: is none while the settlement is still on the payment the debt names", async () => {
    rows.debts = [owed("mine", B, "2026-06-10")];
    expect(await earlier()).toBeNull();
  });

  it.each([
    ["by card", {}],
    ["by bank transfer", { source: "INTERNET_BANKING", stripePaymentIntentId: null }],
  ])("is the payment the debt names, for what its own receipt took, when the group was paid again %s", async (_name, now) => {
    rows.settlement = { ...rows.settlement, ...now };
    for (const status of ["SUCCEEDED", "PENDING"]) {
      rows.debts = [owed("mine", A, "2026-06-01", { status })];
      expect(await earlier()).toEqual({ paymentIntentId: A, payment: { settlementId: SETTLEMENT, paymentIntentId: A, capturedCents: 9_000 } });
    }
  });

  it("is unproven when no receipt names it, and never sized from the later payment", async () => {
    rows.receipts = [receipt(B, 4_500)];
    rows.debts = [owed("mine", A, "2026-06-01")];
    expect(await earlier()).toEqual({ paymentIntentId: A, payment: null });
  });

  it("MUTATION: is the one the oldest debt names, when a later debt names another", async () => {
    rows.debts = [owed("wrong", B, "2026-06-20"), owed("first", A, "2026-06-01")];
    expect(await earlier()).toMatchObject({ paymentIntentId: A, payment: { capturedCents: 9_000 } });
  });

  it("uses the lower debt id when both debts have the same timestamp", async () => {
    rows.debts = [owed("debt-2", B, "2026-06-01"), owed("debt-1", A, "2026-06-01")];
    expect(await earlier()).toMatchObject({ paymentIntentId: A });
  });

  it("is none for a booking the organiser did not settle", async () => {
    rows.debts = [owed("mine", A, "2026-06-01")];
    expect(await earlier({ ...BOOKING, organiserSettled: false })).toBeNull();
  });
});

describe("reading Stripe for the proof", () => {
  it("asks only when the app's own rows do not prove the payment", async () => {
    const getPaymentIntent = vi.fn(async () => intentOf());
    expect(await readGroupCardPaymentEvidence(BOOKING, A, getPaymentIntent)).toBeNull();
    expect(await readGroupCardPaymentEvidence(BOOKING, B, getPaymentIntent)).toBeNull();
    expect(await readGroupCardPaymentEvidence({ ...BOOKING, organiserSettled: false }, A, getPaymentIntent)).toBeNull();
    expect(getPaymentIntent).not.toHaveBeenCalled();
    rows.receipts = [];
    expect(await readGroupCardPaymentEvidence(BOOKING, A, getPaymentIntent)).toEqual(intentOf());
    expect(getPaymentIntent.mock.calls).toEqual([[A]]);
  });

  it("throws when Stripe cannot be read", async () => {
    rows.receipts = [];
    await expect(readGroupCardPaymentEvidence(BOOKING, A, async () => { throw new Error("stripe down"); })).rejects.toThrow("stripe down");
  });
});

describe("the cap before a refund is sent out of a group card payment", () => {
  const THIS = debt("this");
  const check = () => assertGroupCardPaymentCoversDebts(THIS, BOOKING, null, CLUB_FORMAT_TEST);

  // $90.00 was taken and this refund is $45.00, so $45.00 is the most that may already be spoken for.
  it.each([
    ["refunds already made", (cents: number) => { rows.refunds = [{ stripePaymentIntentId: A, amountCents: cents }]; }],
    ["other debts still owed", (cents: number) => { rows.debts.push(debt("other", { amountCents: cents, status: "FAILED", idempotencyKey: `${ORGANISER_CARD_APPEAL_REFUND_KEY_PREFIX}other` })); }],
    ["debts a bank transfer paid", (cents: number) => { rows.debts.push(debt("closed", { amountCents: cents, status: "SUCCEEDED" })); rows.bankPaid = { closed: cents }; }],
  ])("MUTATION: counts %s, to the cent", async (_name, speakFor) => {
    rows.debts = [THIS];
    speakFor(4_500);
    await expect(check()).resolves.toBeUndefined();
    rows.debts = [THIS];
    speakFor(4_501);
    await expect(check()).rejects.toThrow("$90.01 is refunded, owed or paid by bank out of a group card payment that took $90.00");
  });

  it.each([["by a bank transfer", 4_500], ["by another sender", 0]])("MUTATION: refuses a debt closed %s since it was claimed, though the sums leave room", async (_name, bankCents) => {
    rows.debts = [debt("this", { status: "SUCCEEDED" })];
    rows.bankPaid = { this: bankCents };
    await expect(check()).rejects.toThrow("it has been closed since this attempt began");
  });

  it("counts nothing of the later payment's", async () => {
    rows.debts = [THIS, debt("later", { paymentIntentId: B, amountCents: 4_500 }), debt("later-closed", { paymentIntentId: B, status: "SUCCEEDED" })];
    rows.refunds = [{ stripePaymentIntentId: A, amountCents: 4_500 }, { stripePaymentIntentId: B, amountCents: 4_500 }];
    rows.bankPaid = { "later-closed": 4_500 };
    await expect(check()).resolves.toBeUndefined();
    expect(rows.lockStatements).toBe(1);
  });

  it("holds for a payment only Stripe proves, and refuses one nothing proves", async () => {
    rows.receipts = [];
    rows.debts = [THIS];
    await expect(assertGroupCardPaymentCoversDebts(THIS, BOOKING, intentOf({ amount_received: 4_500 }), CLUB_FORMAT_TEST)).resolves.toBeUndefined();
    await expect(assertGroupCardPaymentCoversDebts(THIS, BOOKING, intentOf({ amount_received: 4_499 }), CLUB_FORMAT_TEST)).rejects.toThrow("$45.00 is refunded");
    await expect(check()).rejects.toThrow("does not match its group's combined card payment");
  });
});
