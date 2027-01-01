import type { PrismaClient } from "@prisma/client";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildBookingModificationRefundRecoveryIdempotencyKey, buildSupersededPaymentRefundRecoveryIdempotencyKey, cardRefundOperationRefundMetadata } from "@/lib/payment-recovery-keys";
import { REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";
import { MAX_PAYMENT_RECOVERY_ATTEMPTS } from "@/lib/payment-recovery-constants";
import { cleanHistories, createHistoryBooking, historyNames, seedHistoryFixtures } from "./support/booking-ledger-history";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { raiseRaceTransactionBudget } from "./support/race-lock-waits";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/** ALP-1203 point 5: a whole refund arriving after the rest went is told, through the real webhook and PostgreSQL. */
vi.hoisted(() => {
  if (process.env.RUN_CONCURRENCY_RACE_TESTS === "1" && process.env.CONCURRENCY_RACE_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.CONCURRENCY_RACE_DATABASE_URL;
  }
});
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const PREFIX = "race-1203-webhook-";
const names = historyNames(PREFIX);
const OWED = 8_000;
const HAND = 5_000;
const REST = OWED - HAND;
let db: PrismaClient;
let webhook: typeof import("@/lib/stripe-webhook-service");
let recovery: typeof import("@/lib/payment-recovery");
let officer: typeof import("@/lib/card-refund-dashboard-answer-officer");
let closeCardRefundPaidAnotherWay: typeof import("@/lib/card-refund-paid-another-way").closeCardRefundPaidAnotherWay;
let email: typeof import("@/lib/email");
let startSeconds: number;
let sequence = 0;
const clock = (minute: number) => vi.setSystemTime(new Date((startSeconds + minute * 60) * 1000));

/** `superseded`: the row is of a card payment an edit replaced, which keeps no plan until it is cut. `loseReply`: Stripe makes the rest, its reply never comes. */
async function fixture({ sendRest = true, superseded = false, loseReply = false } = {}) {
  const id = `${PREFIX}${++sequence}`;
  const paymentId = `${id}-payment`;
  const intentId = `${id}-intent`;
  const chargeId = `${id}-charge`;
  const operationId = `${id}-refund`;
  const stripeKeyPrefix = `modify_dates_refund_${operationId}`;
  const refunds: Stripe.Refund[] = [];
  const asked: number[] = [];
  await createHistoryBooking(db, names, id, { payment: { amountCents: 60_000, source: "STRIPE", intent: intentId } });
  await db.booking.update({ where: { id }, data: { status: "PAID" } });
  await db.payment.update({ where: { id: paymentId }, data: { status: "SUCCEEDED" } });
  const charge = await db.paymentTransaction.create({ data: {
    paymentId, source: "STRIPE", kind: "PRIMARY", status: "SUCCEEDED", amountCents: 60_000, stripePaymentIntentId: intentId,
  } });
  const supersededKey = buildSupersededPaymentRefundRecoveryIdempotencyKey(charge.id, intentId);
  const operation = await db.paymentRecoveryOperation.create({ data: {
    id: operationId, bookingId: id, paymentId, paymentIntentId: intentId, amountCents: OWED, status: "FAILED", attempts: 1, nextRetryAt: new Date(startSeconds * 1000),
    ...(superseded
      ? { type: "REFUND_SUPERSEDED_PAYMENT", idempotencyKey: supersededKey, paymentTransactionId: charge.id }
      : {
          type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: buildBookingModificationRefundRecoveryIdempotencyKey(operationId), stripeKeyPrefix,
          allocationPlan: [{ paymentTransactionId: charge.id, amountCents: OWED }],
        }),
  } });
  const refund = (name: string, amount: number, metadata: Stripe.Metadata = {}) => ({
    id: `re_${id}_${name}`, object: "refund", amount, currency: "nzd", status: "succeeded", payment_intent: intentId,
    charge: chargeId, created: startSeconds + 120, metadata,
  }) as Stripe.Refund;
  stripeRaceHooks.listRefunds = async () => refunds;
  stripeRaceHooks.listChargeRefunds = async () => refunds;
  stripeRaceHooks.refund = async (args) => {
    asked.push(args.amountCents!);
    const made = refund("rest", args.amountCents!, args.metadata);
    refunds.push(made);
    if (loseReply) throw new Error("socket hang up");
    return made;
  };
  const deliver = async () => {
    const eventId = `${id}-event-${++sequence}`;
    const event = { id: eventId, type: "charge.refunded", data: { object: {
      id: chargeId, payment_intent: intentId, amount_refunded: refunds.reduce((cents, each) => cents + (each.status === "succeeded" ? each.amount : 0), 0),
      refunds: { data: refunds },
    } } } as Stripe.Event;
    expect(await webhook.processStripeWebhookEvent(event)).toMatchObject({ body: { received: true } });
    return event;
  };
  const hand = refund("hand", HAND);
  refunds.push(hand);
  clock(3);
  await deliver();
  clock(4);
  await recovery.runPaymentRecoveryOperationNow(operationId, CLUB_FORMAT_TEST);
  expect(asked).toEqual([]);
  // The runner's real claim sets the wait's start. Make it explicit on the frozen clock.
  await db.paymentRecoveryOperation.update({ where: { id: operationId }, data: { updatedAt: new Date((startSeconds + 240) * 1000) } });
  clock(60);
  if (!sendRest) vi.spyOn(recovery, "runPaymentRecoveryOperationNow").mockResolvedValueOnce("failed");
  // Any refund on its own charge counts on a refund that keeps no plan, so the officer is shown $30.00 owed there.
  expect(await officer.answerDashboardRefund({
    operationId, stripeRefundId: hand.id, actingMemberId: names.officerId, expectedOwedCents: superseded ? REST : OWED, paysNone: false,
  })).toMatchObject([{ kind: "part", sendCents: REST }]);
  expect(asked).toEqual(sendRest ? [REST] : []);
  const whole = refund("whole", OWED, { [REFUND_SLICE_KEY_METADATA]: superseded ? supersededKey : `${stripeKeyPrefix}_${charge.id}_${OWED}` });
  return { id, paymentId, operationId, operation, charge, hand, whole, refunds, asked, deliver };
}

(RUN ? describe : describe.skip)("late whole card refund after an answered part refund - real webhook (ALP-1203)", { timeout: 60_000 }, () => {
  let found: Date;
  let restoreBudget = () => {};
  beforeAll(async () => {
    const url = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
    assertSafeRaceDbUrl(url, "ALP-1203 late whole webhook");
    process.env.DATABASE_URL = url;
    ({ prisma: db } = await import("@/lib/prisma"));
    webhook = await import("@/lib/stripe-webhook-service");
    recovery = await import("@/lib/payment-recovery");
    officer = await import("@/lib/card-refund-dashboard-answer-officer");
    ({ closeCardRefundPaidAnotherWay } = await import("@/lib/card-refund-paid-another-way"));
    email = await import("@/lib/email");
    const migrations = await db.$queryRaw<Array<{ finished_at: Date | null }>>`
      SELECT "finished_at" FROM "_prisma_migrations" WHERE "migration_name" IN
      ('20260509090000_enrich_payment_refund_ledger', '20261115010000_card_refund_failed_later_cutoff')`;
    if (migrations.length !== 2 || migrations.some((row) => row.finished_at === null)) throw new Error("Migrate the isolated race database first.");
    startSeconds = Math.max(...migrations.map((row) => Math.floor(row.finished_at!.getTime() / 1000))) + 3_600;
    await cleanHistories(db, PREFIX);
    await seedHistoryFixtures(db, PREFIX);
  }, 60_000);
  beforeEach(() => {
    found = new Date();
    clock(0);
    restoreBudget = raiseRaceTransactionBudget(db);
    vi.spyOn(email, "sendAdminPaymentFailureAlert").mockResolvedValue({ deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0, failedBeforeLogged: 0 });
  });
  afterEach(() => {
    restoreBudget();
    vi.restoreAllMocks();
    resetStripeRaceHooks();
    vi.setSystemTime(found);
  });
  afterAll(async () => {
    if (!db) return;
    await db.processedWebhookEvent.deleteMany({ where: { source: "stripe", eventId: { startsWith: PREFIX } } });
    await db.webhookLog.deleteMany({ where: { eventId: { startsWith: PREFIX } } });
    await db.alertCooldown.deleteMany({ where: { OR: [{ key: { contains: PREFIX } }, { replayAlert: { path: ["alert", "bookingId"], string_starts_with: PREFIX } }] } });
    await cleanHistories(db, PREFIX);
  }, 60_000);

  it("records the late whole, warns once that the member may have been paid twice, and replays neither money nor warning", async () => {
    const made = await fixture();
    vi.mocked(email.sendAdminPaymentFailureAlert).mockClear();
    made.refunds.push(made.whole);
    const event = await made.deliver();
    expect(email.sendAdminPaymentFailureAlert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      amountCents: OWED, paymentIntentId: made.whole.payment_intent,
      errorMessage: expect.stringMatching(/paid (?:back )?twice/i),
    }), expect.anything());
    const message = vi.mocked(email.sendAdminPaymentFailureAlert).mock.calls[0]![0].errorMessage;
    expect(message).toContain(made.whole.id);
    expect(message).toContain(made.operationId);
    expect(message).toMatch(/Stripe/);
    expect(await db.payment.findUniqueOrThrow({ where: { id: made.paymentId } })).toMatchObject({ refundedAmountCents: OWED * 2 });
    expect(await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: made.operationId } })).toMatchObject({ status: "SUCCEEDED" });
    expect(await webhook.processStripeWebhookEvent(event)).toMatchObject({ body: { received: true } });
    await made.deliver(); // a different event id for the same charge must also be quiet
    expect(email.sendAdminPaymentFailureAlert).toHaveBeenCalledTimes(1);
    expect(made.asked).toEqual([REST]);
  });

  it("also recognises a whole sent before slice keys were stamped, by its own exact metadata and cents", async () => {
    const made = await fixture();
    made.whole.metadata = cardRefundOperationRefundMetadata(made.operation);
    vi.mocked(email.sendAdminPaymentFailureAlert).mockClear();
    made.refunds.push(made.whole);
    await made.deliver();
    expect(email.sendAdminPaymentFailureAlert).toHaveBeenCalledTimes(1);
    expect(made.asked).toEqual([REST]);
  });

  it("still warns when another recorder already counted the whole, so this webhook has no new refund delta", async () => {
    const made = await fixture();
    made.refunds.push(made.whole);
    const transactions = await import("@/lib/payment-transactions");
    await transactions.recordStripeRefundsAgainstTransaction({ paymentId: made.paymentId, paymentTransactionId: made.charge.id, refunds: made.refunds });
    vi.mocked(email.sendAdminPaymentFailureAlert).mockClear();
    await made.deliver();
    expect(email.sendAdminPaymentFailureAlert).toHaveBeenCalledTimes(1);
    expect(made.asked).toEqual([REST]);
  });

  it("keeps a failed warning for the real alert sweep, which sends it once without another webhook", async () => {
    const made = await fixture();
    const send = vi.mocked(email.sendAdminPaymentFailureAlert);
    send.mockClear();
    send.mockRejectedValueOnce(new Error("Mail transport unavailable"));
    made.refunds.push(made.whole);
    const event = await made.deliver();
    const owed = () => db.alertCooldown.count({ where: {
      key: { startsWith: "once-ever-owed:" }, replayAlert: { path: ["alert", "bookingId"], equals: made.id },
    } });
    expect(await owed()).toBe(1);
    const { sweepOnceEverAlerts } = await import("@/lib/admin-alert-once-sweep");
    expect(await sweepOnceEverAlerts()).toMatchObject({ resent: 1, failed: 0 });
    expect(await owed()).toBe(0);
    expect(send).toHaveBeenCalledTimes(2);
    await webhook.processStripeWebhookEvent(event);
    await made.deliver();
    expect(send).toHaveBeenCalledTimes(2);
    expect(made.asked).toEqual([REST]);
  });

  it.each([
    ["whose rest Stripe made without its reply reaching the app", { loseReply: true }],
    ["of a card payment an edit replaced, whose rest is never marked on its plan", { superseded: true }],
  ])("warns about a card refund %s", async (_name, options) => {
    const made = await fixture(options);
    const row = await db.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: made.operationId } });
    expect((row.allocationPlan as { amountCents: number; madeRefundId?: string }[]).map((slice) => [slice.amountCents, slice.madeRefundId])).toEqual([[REST, undefined], [HAND, made.hand.id]]);
    vi.mocked(email.sendAdminPaymentFailureAlert).mockClear();
    made.refunds.push(made.whole);
    await made.deliver();
    await made.deliver();
    expect(email.sendAdminPaymentFailureAlert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      amountCents: OWED, errorMessage: expect.stringContaining(`already paid (re_${made.id}_rest, ${made.hand.id})`),
    }), expect.anything());
    expect(made.asked).toEqual([REST]);
  });

  it("does not report paid twice while the rest has not been sent", async () => {
    const made = await fixture({ sendRest: false });
    vi.mocked(email.sendAdminPaymentFailureAlert).mockClear();
    made.refunds.push(made.whole);
    await made.deliver();
    expect(email.sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    expect(made.asked).toEqual([]);
  });

  /** The app has given up on the $30.00 rest, and the treasurer pays $30.00 or part of it by bank. */
  const giveUp = (made: Awaited<ReturnType<typeof fixture>>) => db.paymentRecoveryOperation.update({ where: { id: made.operationId }, data: { status: "FAILED", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null } });
  const payByBank = (made: Awaited<ReturnType<typeof fixture>>, amountCents = REST, rest: "club-keeps" | "still-owed" | null = null) => closeCardRefundPaidAnotherWay({
    operationId: made.operationId, amountCents, paidBack: rest === null ? "full" : "partial", rest, expectedOwedCents: REST, note: "Bank transfer", actingMemberId: names.officerId,
  });

  it.each([
    ["in full", REST, null],
    ["in part, the rest still owed", 1_000, "still-owed"],
    ["in part, the club keeping the rest", 1_000, "club-keeps"],
  ] as const)("MUTATION: warns when the whole arrives after a bank payment closed the rest %s", async (_name, cents, rest) => {
    const made = await fixture({ sendRest: false });
    await giveUp(made);
    await payByBank(made, cents, rest);
    vi.mocked(email.sendAdminPaymentFailureAlert).mockClear();
    made.refunds.push(made.whole);
    await made.deliver();
    await made.deliver();
    expect(email.sendAdminPaymentFailureAlert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      amountCents: OWED, errorMessage: expect.stringContaining(`already paid (a payment made another way, ${made.hand.id})`),
    }), expect.anything());
    expect(made.asked).toEqual([]);
  });

  it("MUTATION: warns against paying the rest by bank when the whole arrives on a card refund the app gave up on", async () => {
    const made = await fixture({ sendRest: false });
    await giveUp(made);
    vi.mocked(email.sendAdminPaymentFailureAlert).mockClear();
    made.refunds.push(made.whole);
    await made.deliver();
    await made.deliver();
    expect(email.sendAdminPaymentFailureAlert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amountCents: OWED, errorMessage: expect.stringMatching(/do not pay/i) }), expect.anything());
    // Paid by bank all the same: the next report says the member was paid twice.
    await payByBank(made);
    await made.deliver();
    expect(email.sendAdminPaymentFailureAlert).toHaveBeenLastCalledWith(expect.objectContaining({ errorMessage: expect.stringMatching(/paid back twice/i) }), expect.anything());
    expect(email.sendAdminPaymentFailureAlert).toHaveBeenCalledTimes(2);
    expect(made.asked).toEqual([]);
  });

  it("MUTATION (ALP-1230): a delivery that could not ask what a hand-made refund was for fails, and Stripe's next one asks, repeating no note, refund or alert", async () => {
    const made = await fixture({ sendRest: false });
    await giveUp(made);
    vi.mocked(email.sendAdminPaymentFailureAlert).mockClear();
    // $20.00 more by hand in Stripe, part of the $30.00 still owed: the app has to ask. The whole arrives with it, which is warned about.
    const second = { ...made.hand, id: `re_${made.id}_second`, amount: 2_000 } as Stripe.Refund;
    made.refunds.push(second, made.whole);
    const event = { id: `${made.id}-event-retried`, type: "charge.refunded", data: { object: {
      id: `${made.id}-charge`, payment_intent: made.hand.payment_intent, amount_refunded: HAND + 2_000 + OWED, refunds: { data: made.refunds },
    } } } as Stripe.Event;
    const store = await import("@/lib/card-refund-dashboard-answer-store");
    vi.spyOn(store, "settleListedDashboardRefunds").mockRejectedValueOnce(new Error("The Payment row was busy"));
    const notes = () => db.xeroSyncOperation.findMany({ where: { localId: made.paymentId }, orderBy: { id: "asc" }, select: { id: true, correlationKey: true } });
    const recorded = () => db.paymentRefund.findMany({ where: { paymentId: made.paymentId }, orderBy: { stripeRefundId: "asc" }, select: { stripeRefundId: true, amountCents: true } });
    const asks = () => db.cardRefundDashboardAnswer.count({ where: { stripeRefundId: second.id, answered: false, undoneAt: null } });
    const before = await notes();

    expect(await webhook.processStripeWebhookEvent(event)).toMatchObject({ init: { status: 500 } });
    const [noted, refunded] = [await notes(), await recorded()];
    expect(noted.length).toBeGreaterThan(before.length);
    expect(refunded.map(({ amountCents }) => amountCents).sort()).toEqual([2_000, HAND, OWED].sort());
    expect(email.sendAdminPaymentFailureAlert).toHaveBeenCalledTimes(1);
    expect(await asks()).toBe(0);

    expect(await webhook.processStripeWebhookEvent(event)).toMatchObject({ body: { received: true } });
    expect(await asks()).toBe(1);
    expect(await notes()).toEqual(noted);
    expect(await recorded()).toEqual(refunded);
    expect(email.sendAdminPaymentFailureAlert).toHaveBeenCalledTimes(1);
    expect(made.asked).toEqual([]);
  });

  it("does not confuse an unrelated refund for the old whole request", async () => {
    const made = await fixture();
    made.whole.metadata = { [REFUND_SLICE_KEY_METADATA]: "some-other-refund-request" };
    vi.mocked(email.sendAdminPaymentFailureAlert).mockClear();
    made.refunds.push(made.whole);
    await made.deliver();
    expect(email.sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    expect(made.asked).toEqual([REST]);
  });

  it.each(["failed", "canceled"] as const)("does not report a whole Stripe says %s", async (status) => {
    const made = await fixture();
    made.whole.status = status;
    vi.mocked(email.sendAdminPaymentFailureAlert).mockClear();
    made.refunds.push(made.whole);
    await made.deliver();
    expect(email.sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    expect(made.asked).toEqual([REST]);
  });
});
