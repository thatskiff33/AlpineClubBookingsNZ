/**
 * ALP-1424 (`INV-PAY-195`): the one rule for "this card payment settled this group", and the cap on a refund sent out
 * of it, over a fake transaction whose rows are filtered as the queries ask. `member-money-group-refunds.realdb.test.ts`
 * proves the send and the close on PostgreSQL.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { memberMoneyEventKeys as keys } from "@/lib/member-money";
import { groupCardReceiptKeyPrefix } from "@/lib/member-money/internal/keys";
import { ORGANISER_CARD_APPEAL_REFUND_KEY_PREFIX, ORGANISER_CHILD_REFUND_KEY_PREFIX } from "@/lib/payment-recovery-keys";

vi.mock("server-only", () => ({}));

import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const A = "pi_first";
const B = "pi_second";
const SETTLEMENT = "settle-1";
const GROUP = "group-1";
const BOOKING = { organiserSettled: true, parentBookingId: "organiser-booking" };

interface Receipt { eventKey: string; account: string; amountCents: number; evidence: Record<string, unknown> }
interface Debt { id: string; paymentId: string; paymentIntentId: string; idempotencyKey: string; amountCents: number; status: string; createdAt: Date }

const rows = vi.hoisted(() => ({
  settlement: null as Record<string, unknown> | null,
  receipts: [] as Receipt[],
  /** Payments the journal recorded as settling nothing, and whether that record has since been reversed. */
  settledNothing: {} as Record<string, "stands" | "reversed">,
  refunds: [] as { stripePaymentIntentId: string; amountCents: number }[],
  debts: [] as Debt[],
  /** What a bank transfer paid of a closed debt, by debt id. */
  bankPaid: {} as Record<string, number>,
  lockStatements: 0,
}));

vi.mock("@/lib/prisma", () => {
  const db = {
    $executeRaw: async () => { rows.lockStatements += 1; return 1; },
    groupBookingSettlement: {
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
    paymentRefund: {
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
      findFirst: async ({ where, orderBy }: { where: { paymentId: string; OR: { idempotencyKey: { startsWith: string } }[] }; orderBy: { createdAt?: "asc" | "desc" }[] }) => {
        const found = rows.debts
          .filter((row) => row.paymentId === where.paymentId && where.OR.some(({ idempotencyKey }) => row.idempotencyKey.startsWith(idempotencyKey.startsWith)))
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
        return (orderBy[0]?.createdAt === "desc" ? found.at(-1) : found[0]) ?? null;
      },
      findMany: async ({ where }: { where: { paymentIntentId: string; status: string | { not: string }; OR: { idempotencyKey: { startsWith: string } }[] } }) =>
        rows.debts.filter((row) => row.paymentIntentId === where.paymentIntentId
          && (typeof where.status === "string" ? row.status === where.status : row.status !== where.status.not)
          && where.OR.some(({ idempotencyKey }) => row.idempotencyKey.startsWith(idempotencyKey.startsWith))),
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
  findEarlierCardPaymentOfChild,
  findGroupCardPaymentOfChild,
  readGroupCardPaymentEvidence,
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
  rows.lockStatements = 0;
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
