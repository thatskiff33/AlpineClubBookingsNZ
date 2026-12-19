/**
 * Real-PostgreSQL proof that a cancellation's or an edit's card refund, closed after a newer appeal's row was raised
 * on the same charge for the same amount, stays the door's own refund (`INV-PAY-118`, `INV-PAY-130`; Sekreton
 * ALP-1006, the follow-up to #5877 review M1).
 *
 * Each door writes its refund row before Stripe is asked, then closes it after the inline attempt. "Refunds owed"
 * fills a slice with the refund that made it when the slice is marked (`madeRefundId`); an unmarked one is matched by
 * amount to the NEWEST open row with a same-sized slice raised before the refund was made. So the door's refund, held
 * at Stripe until an equal appeal's row exists and then closed unmarked, is read as the appeal's: the appeal reads
 * paid while its own refund is unmade, the refund cash cap (`refundAppealApprovalCeiling`) frees that cash, and a
 * third appeal is approved that the club cannot pay. Each case holds the door's Stripe call, raises the equal
 * appeal, releases the door, and reads the cap and the next approval while the appeal's own refund is still held.
 *
 * Ordinary Vitest runs skip the whole file. `concurrency-lock-races.realdb.test.ts` imports it and
 * `scripts/ci/kept-change-realdb.sh` names it; it owns and cleans its own `race-alp1006-` fixtures.
 */
import { NextRequest } from "next/server";
import { Role, type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { netCollectedPaymentSelect } from "@/lib/additional-ledger-gap";
import { bookingCancelRefundStripeKeyPrefix } from "@/lib/card-refund-stripe-key-prefix";
import { getNetCollectedCashParts, refundsOwedOfCashParts } from "@/lib/payment-net-collected";
import { cleanHistories, createHistoryBooking, historyNames, seedHistoryFixtures, settleHistoryByCard } from "@/lib/__tests__/support/booking-ledger-history";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { raceSession } from "@/lib/__tests__/support/race-session-double";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

vi.hoisted(() => {
  if (process.env.RUN_CONCURRENCY_RACE_TESTS === "1" && process.env.CONCURRENCY_RACE_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.CONCURRENCY_RACE_DATABASE_URL;
  }
});

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "race-alp1006-";
const NAMES = historyNames(PREFIX);
/** The history booking's four $100.00 nights, settled by card. */
const PAID_CENTS = 40_000;
let sequence = 0;
let prisma: PrismaClient;

/** A card booking settled for $400.00, nothing refunded. */
async function cardBooking(): Promise<string> {
  const id = `${PREFIX}${++sequence}`;
  const night = { priceCents: 10_000, priceSource: "SOLD" as const };
  await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: PAID_CENTS, source: "STRIPE", intent: `pi_${id}` }, guests: [[night, night], [night, night]] });
  await settleHistoryByCard(id, PAID_CENTS);
  return id;
}

async function fileAppeal(bookingId: string, tag: string, cents: number): Promise<string> {
  const requestId = `${bookingId}-appeal-${tag}`;
  await prisma.refundRequest.create({ data: { id: requestId, bookingId, memberId: NAMES.memberId, reason: "ALP-1006 appeal", requestedAmountCents: cents } });
  return requestId;
}

/** An officer approves the appeal through the real admin route. */
async function putApproval(requestId: string, cents: number): Promise<{ status: number; body: Record<string, unknown> }> {
  const email = await import("@/lib/email");
  const spy = vi.spyOn(email, "sendEmail").mockResolvedValue(undefined as never);
  raceSession.current = { user: { id: NAMES.officerId, role: "ADMIN" } };
  try {
    const { PUT } = await import("@/app/api/admin/refund-requests/[id]/route");
    const response = await PUT(new NextRequest(`http://localhost/api/admin/refund-requests/${requestId}`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "APPROVED", approvedAmountCents: cents, notifyMember: false }),
    }), { params: Promise.resolve({ id: requestId }) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  } finally {
    raceSession.current = null;
    spy.mockRestore();
  }
}

type RefundArgs = Parameters<NonNullable<typeof stripeRaceHooks.refund>>[0];

/** When Stripe made each key's refund, in whole seconds: a replay of the key is answered with the original. */
const madeAtByKey = new Map<string, number>();

/**
 * Stripe's answer for one key: the same refund id and `created` for the same key, as Stripe replays an idempotent
 * request. `created` follows the order the calls are answered in, on the clock the rows' `createdAt` is stamped by,
 * so a refund answered after the appeal's row was raised reads as made after it.
 */
async function stripeRefund(args: RefundArgs) {
  const key = args.idempotencyKey ?? "";
  if (!madeAtByKey.has(key)) {
    // A whole second after the newest row, so "made after that row was raised" reads true however fast the case ran.
    await prisma.$executeRaw`SELECT pg_sleep(1.05)`;
    const [{ seconds }] = await prisma.$queryRaw<[{ seconds: number }]>`SELECT floor(extract(epoch FROM clock_timestamp()))::int AS seconds`;
    madeAtByKey.set(key, seconds);
  }
  return {
    id: `re_${key}`.slice(0, 200), object: "refund", amount: args.amountCents, currency: "nzd", status: "succeeded",
    created: madeAtByKey.get(key), payment_intent: args.paymentIntentId, charge: `ch_${args.paymentIntentId}`, metadata: args.metadata ?? {},
  };
}

type Hold = { reached: Promise<void>; release: () => void };

/** Stripe's refund calls, each answered at once unless `hold(fragment)` is waiting for the next key containing it. */
function refundGates() {
  const waiting: Array<{ fragment: string; arrive: () => void; gate: Promise<void> }> = [];
  stripeRaceHooks.refund = async (args) => {
    const key = args.idempotencyKey ?? "";
    const index = waiting.findIndex((each) => key.includes(each.fragment));
    if (index >= 0) {
      const [hold] = waiting.splice(index, 1);
      hold!.arrive();
      await hold!.gate;
    }
    return stripeRefund(args);
  };
  return {
    hold(fragment: string): Hold {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let arrive!: () => void;
      const reached = new Promise<void>((resolve) => { arrive = resolve; });
      waiting.push({ fragment, arrive, gate });
      return { reached, release };
    },
  };
}

const payment = (bookingId: string) =>
  prisma.payment.findUniqueOrThrow({ where: { bookingId }, select: { id: true, refundedAmountCents: true } });

/** The approval cap's ceiling for the payment, read as the next approval would read it (`refundAppealApprovalCeiling`). */
async function ceiling(bookingId: string): Promise<number> {
  const { refundAppealApprovalCeiling } = await import("@/lib/edit-refund-hand-back");
  const paid = await payment(bookingId);
  return prisma.$transaction(async (tx) => (await refundAppealApprovalCeiling(tx, { id: paid.id, bookingId })).ceilingCents);
}

/** "Refunds owed" for the payment: the one per-payment rule the screens read. */
async function refundsOwed(bookingId: string): Promise<number> {
  return refundsOwedOfCashParts(getNetCollectedCashParts(await prisma.payment.findUniqueOrThrow({ where: { bookingId }, select: netCollectedPaymentSelect })));
}

/** The door's own refund row: the one on the booking that is not an appeal's. */
const doorRow = (bookingId: string, idempotencyKey: { startsWith: string }) =>
  prisma.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId, idempotencyKey }, select: { status: true, amountCents: true, allocationPlan: true } });

/**
 * The shared shape: the door's refund is held at Stripe, an equal appeal is approved (its own refund held too), the
 * door's refund is released and its row closes. The cap must still count the appeal: a third appeal is refused.
 */
async function doorThenEqualAppeal(bookingId: string, door: { cents: number; stripeFragment: string; rowKey: { startsWith: string }; run: () => Promise<unknown> }) {
  const { cents } = door;
  const gates = refundGates();
  const heldDoor = gates.hold(door.stripeFragment);
  const doorRun = door.run();
  await heldDoor.reached;
  expect(await doorRow(bookingId, door.rowKey)).toMatchObject({ status: "PENDING", amountCents: cents });
  expect(await ceiling(bookingId)).toBe(PAID_CENTS - cents);

  const appeal = await fileAppeal(bookingId, "b", cents);
  const heldAppeal = gates.hold(appeal);
  const approval = putApproval(appeal, cents);
  await heldAppeal.reached;
  expect(await ceiling(bookingId)).toBe(PAID_CENTS - 2 * cents);

  heldDoor.release();
  await doorRun;
  expect(await doorRow(bookingId, door.rowKey)).toMatchObject({ status: "SUCCEEDED" });
  expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: cents });

  // Unmarked, the door's refund is read as the appeal's: the appeal owes nothing, the ceiling reads the appeal's
  // cash as free again and a third appeal for it is approved, more promised back than the payment holds (the
  // mutation probe's red).
  expect(await refundsOwed(bookingId)).toBe(cents);
  expect(await ceiling(bookingId)).toBe(PAID_CENTS - 2 * cents);
  const third = await fileAppeal(bookingId, "c", PAID_CENTS - cents);
  const answer = await putApproval(third, PAID_CENTS - cents);
  expect(answer.status).toBe(400);
  // What keeps it the door's: each slice marked with the refund that made it, in the close.
  expect(((await doorRow(bookingId, door.rowKey)).allocationPlan as Array<{ madeRefundId?: string }>).every((slice) => slice.madeRefundId)).toBe(true);

  heldAppeal.release();
  expect((await approval).status).toBe(200);
  expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: 2 * cents });
  expect(await refundsOwed(bookingId)).toBe(0);
}

(RUN ? describe : describe.skip)("ALP-1006: a door's card refund closed after an equal appeal's row stays the door's, against PostgreSQL", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "door card refund attribution (ALP-1006)");
    ({ prisma } = await import("@/lib/prisma"));
    await cleanup();
    await seedHistoryFixtures(prisma, PREFIX);
    // The edit's date change checks the lodge's beds for the dates it keeps.
    await prisma.lodgeSettings.create({ data: { id: NAMES.lodgeId, lodgeId: NAMES.lodgeId, capacity: 20 } });
    await prisma.member.update({ where: { id: NAMES.officerId }, data: { canLogin: true, accessRoles: { create: { role: "ADMIN" } } } });
  }, 300_000);

  afterEach(() => resetStripeRaceHooks());

  afterAll(async () => {
    resetStripeRaceHooks();
    if (prisma) await cleanup();
  }, 120_000);

  async function cleanup() {
    // Audit rows are keyed by request id, which restarts at the same `race-alp1006-<n>` each time the file runs.
    await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { startsWith: PREFIX } }, { targetId: { startsWith: PREFIX } }] } });
    await prisma.refundRequest.deleteMany({ where: { bookingId: { startsWith: PREFIX } } });
    await prisma.bookingModification.deleteMany({ where: { bookingId: { startsWith: PREFIX } } });
    await prisma.lodgeSettings.deleteMany({ where: { id: NAMES.lodgeId } });
    await cleanHistories(prisma, PREFIX);
  }

  it("the cancellation's refund, made after an equal appeal's row was raised: the cap still counts the appeal", async () => {
    const bookingId = await cardBooking();
    const { cancelBooking } = await import("@/lib/booking-cancel");
    await doorThenEqualAppeal(bookingId, {
      // The fixture's one cancellation tier: half back.
      cents: 20_000,
      stripeFragment: bookingCancelRefundStripeKeyPrefix(bookingId),
      rowKey: { startsWith: "booking_cancel_refund_recovery_" },
      run: async () => expect((await cancelBooking(bookingId, NAMES.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")).status).toBe(200),
    });
  }, 300_000);

  // The other order of the runner against the door (the concurrency review): the runner replays the cancel's row
  // while the inline call is held, marks every slice and closes it. The door's close then loses its compare-and-set
  // on the plan it sent and writes nothing: one refund, one REFUNDED event, the row closed marked.
  it("the runner marks and closes the cancellation's row while its inline refund is held: the door's close writes nothing", async () => {
    const bookingId = await cardBooking();
    const gates = refundGates();
    const inline = gates.hold(bookingCancelRefundStripeKeyPrefix(bookingId));
    const { cancelBooking } = await import("@/lib/booking-cancel");
    const cancel = cancelBooking(bookingId, NAMES.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card");
    await inline.reached;

    const { processPaymentRecoveryOperations } = await import("@/lib/payment-recovery");
    await processPaymentRecoveryOperations({ limit: 50 });
    const closed = await doorRow(bookingId, { startsWith: "booking_cancel_refund_recovery_" });
    expect(closed).toMatchObject({ status: "SUCCEEDED" });
    expect((closed.allocationPlan as Array<{ madeRefundId?: string }>).every((slice) => slice.madeRefundId)).toBe(true);

    inline.release();
    expect((await cancel).status).toBe(200);
    expect(await doorRow(bookingId, { startsWith: "booking_cancel_refund_recovery_" })).toEqual(closed);
    expect(await prisma.bookingEvent.count({ where: { bookingId, type: "REFUNDED" } })).toBe(1);
    expect(await prisma.paymentRefund.count({ where: { payment: { bookingId } } })).toBe(1);
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: 20_000 });
    expect(await refundsOwed(bookingId)).toBe(0);
  }, 300_000);

  // ALP-1006 fix rounds 1-2, the remaining order: the runner claims the door's row and its replay is held at Stripe
  // while the door's inline call is answered. The door's close (fenced on the plan it sent, not the claim) marks and
  // closes the row; the runner, answered with the same refund, then loses its mark and its close. The loss is the
  // expected race - the row reads back closed with the same refunds marked - so it is no warning, and it writes
  // nothing: one refund (and, for the cancellation, one REFUNDED event).
  async function doorFirstWhileRunnerHolds(bookingId: string, door: { cents: number; stripeFragment: string; rowKey: { startsWith: string }; run: () => Promise<unknown> }) {
    const gates = refundGates();
    const inline = gates.hold(door.stripeFragment);
    const doorRun = door.run();
    await inline.reached;

    const replayed = gates.hold(door.stripeFragment);
    const { processPaymentRecoveryOperations } = await import("@/lib/payment-recovery");
    const runner = processPaymentRecoveryOperations({ limit: 50 });
    await replayed.reached;
    expect(await doorRow(bookingId, door.rowKey)).toMatchObject({ status: "PROCESSING" });

    const { default: logger } = await import("@/lib/logger");
    const warn = vi.spyOn(logger, "warn");
    try {
      inline.release();
      await doorRun;
      const closed = await doorRow(bookingId, door.rowKey);
      expect(closed).toMatchObject({ status: "SUCCEEDED", amountCents: door.cents });
      expect((closed.allocationPlan as Array<{ madeRefundId?: string }>).every((slice) => slice.madeRefundId)).toBe(true);

      replayed.release();
      await runner;
      expect(await doorRow(bookingId, door.rowKey)).toEqual(closed);
      // MUTATION (ALP-1006 fix rounds 1-2): a lost mark or close on a settled door's row warned, for the expected race.
      const lost = ([, message]: unknown[]) => typeof message === "string" && (message.includes("was not marked") || message.includes("completion matched no live claim"));
      expect(warn.mock.calls.filter(lost)).toEqual([]);
    } finally {
      warn.mockRestore();
    }
    expect(await prisma.paymentRefund.count({ where: { payment: { bookingId } } })).toBe(1);
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: door.cents });
    expect(await refundsOwed(bookingId)).toBe(0);
  }

  it("the cancellation's close lands while the runner holds its row: the door marks and closes it, the runner writes nothing", async () => {
    const bookingId = await cardBooking();
    const { cancelBooking } = await import("@/lib/booking-cancel");
    await doorFirstWhileRunnerHolds(bookingId, {
      cents: 20_000,
      stripeFragment: bookingCancelRefundStripeKeyPrefix(bookingId),
      rowKey: { startsWith: "booking_cancel_refund_recovery_" },
      run: async () => expect((await cancelBooking(bookingId, NAMES.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")).status).toBe(200),
    });
    expect(await prisma.bookingEvent.count({ where: { bookingId, type: "REFUNDED" } })).toBe(1);
  }, 300_000);

  it("the edit's close lands while the runner holds its row: the door marks and closes it, the runner writes nothing", async () => {
    const bookingId = await cardBooking();
    const { modifyBookingDates } = await import("@/lib/booking-date-modification-service");
    await doorFirstWhileRunnerHolds(bookingId, {
      cents: 10_000,
      stripeFragment: `_${bookingId}_`,
      rowKey: { startsWith: "payment_recovery_modification_refund_" },
      run: () => modifyBookingDates({
        bookingId, actor: { id: NAMES.officerId, role: Role.ADMIN },
        input: { checkIn: "2027-08-01", checkOut: "2027-08-02", settlementMethod: "card" }, ipAddress: "127.0.0.1",
      }),
    });
  }, 300_000);

  // ALP-1006 fix round: the runner first on an EDIT row, as above for the cancellation - the runner marks and closes
  // the edit's row while the inline call is held; the door's close then loses its compare-and-set and writes nothing.
  it("the runner marks and closes the edit's row while its inline refund is held: the door's close writes nothing", async () => {
    const bookingId = await cardBooking();
    const rowKey = { startsWith: "payment_recovery_modification_refund_" };
    const gates = refundGates();
    const inline = gates.hold(`_${bookingId}_`);
    const { modifyBookingDates } = await import("@/lib/booking-date-modification-service");
    const edit = modifyBookingDates({
      bookingId, actor: { id: NAMES.officerId, role: Role.ADMIN },
      input: { checkIn: "2027-08-01", checkOut: "2027-08-02", settlementMethod: "card" }, ipAddress: "127.0.0.1",
    });
    await inline.reached;

    const { processPaymentRecoveryOperations } = await import("@/lib/payment-recovery");
    await processPaymentRecoveryOperations({ limit: 50 });
    const closed = await doorRow(bookingId, rowKey);
    expect(closed).toMatchObject({ status: "SUCCEEDED", amountCents: 10_000 });
    expect((closed.allocationPlan as Array<{ madeRefundId?: string }>).every((slice) => slice.madeRefundId)).toBe(true);

    inline.release();
    await edit;
    expect(await doorRow(bookingId, rowKey)).toEqual(closed);
    expect(await prisma.paymentRefund.count({ where: { payment: { bookingId } } })).toBe(1);
    expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: 10_000 });
    expect(await refundsOwed(bookingId)).toBe(0);
  }, 300_000);

  it("the edit's refund, made after an equal appeal's row was raised: the cap still counts the appeal", async () => {
    const bookingId = await cardBooking();
    const { modifyBookingDates } = await import("@/lib/booking-date-modification-service");
    await doorThenEqualAppeal(bookingId, {
      // The night dropped, less what the edit keeps.
      cents: 10_000,
      stripeFragment: `_${bookingId}_`,
      rowKey: { startsWith: "payment_recovery_modification_refund_" },
      // One night of the two, refunded to the card.
      run: () => modifyBookingDates({
        bookingId, actor: { id: NAMES.officerId, role: Role.ADMIN },
        input: { checkIn: "2027-08-01", checkOut: "2027-08-02", settlementMethod: "card" }, ipAddress: "127.0.0.1",
      }),
    });
  }, 300_000);
});
