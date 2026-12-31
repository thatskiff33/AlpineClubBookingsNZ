/**
 * ALP-1276 (`INV-MOD-013`): a booking an edit parks for an officer's review stays
 * AWAITING_REVIEW, holding its beds and refusing payment, until an officer
 * decides, whatever the non-member hold setting; and a card payment already on
 * its way when the edit parked it is still recorded. Against real PostgreSQL.
 *
 * What only a database can show: which bookings hold a bed is a database filter,
 * the settle claims its booking with a status-guarded write, and an edit and a
 * capture meet on the same locks.
 *
 * The doors are real: the batch edit, the pay step, the `/pay` link, Stripe's
 * success event, the recovery worker, the review route and the officer's queue.
 * Only Stripe, the session, the delivery policy (a harness is never the club's
 * live site) and the mail transport are doubles. Runs only against the guarded,
 * disposable realdb database.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { BookingStatus, PaymentRecoveryOperationStatus, Role, type Prisma, type PrismaClient } from "@prisma/client";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { BatchModifyInput } from "@/lib/booking-modify";
import { OPEN_REVIEW_BLOCKS_PAYMENT_MESSAGE } from "@/lib/open-review-payment-refusal";
import { NOT_ENOUGH_BEDS_FOR_EDIT_MESSAGE } from "@/lib/over-capacity-confirmation";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, raiseRaceTransactionBudget, untilBlockedBy, untilBlockedChain } from "./support/race-lock-waits";
import { raceSession } from "./support/race-session-double";
import { reviewCardKey } from "./support/review-card-key";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

const { sendMail, cronJobs } = vi.hoisted(() => ({ sendMail: vi.fn(), cronJobs: new Map<string, () => Promise<void>>() }));

/** The app's own schedule, held here: only the job a case names is ever run. */
vi.mock("node-cron", () => ({
  default: { schedule: (expression: string, job: () => Promise<void>) => { cronJobs.set(expression, job); return { stop: () => undefined }; } },
}));

/** Start-up also fills in missing settings rows, which would outlive this suite in the database it shares. */
vi.mock("@/lib/config-self-heal", () => ({ runConfigSelfHeal: async () => undefined }));

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);
vi.mock("@/lib/environment-delivery-policy", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/environment-delivery-policy")),
  resolveDeliveryPolicy: vi.fn(async () => ({ kind: "allow", grounds: "production", clearance: {} })),
}));
vi.mock("@/lib/email/internal", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/email/internal")),
  getEmailTransporter: vi.fn(async () => ({ transporter: { sendMail }, modeLabel: "alp1276 fake transport" })),
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "pr1276";
const OFFICER = `${PREFIX}officer`;
const LODGE = `${PREFIX}lodge`;
const SEASON = `${PREFIX}season`;
const PERIOD = `${PREFIX}period`;
const GUEST_CENTS = 15_000;
const PARTY_CENTS = 2 * GUEST_CENTS;
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
type Stay = readonly [checkIn: string, checkOut: string];
/** The nights of 1, 2 and 3 September, further out than any hold used here. */
const SEPTEMBER: Stay = ["2026-09-01", "2026-09-04"];
/** Three nights that start inside the seven hold days of the frozen 1 July. */
const THIS_WEEK: Stay = ["2026-07-04", "2026-07-07"];
type Hold = { enabled: boolean; days?: number };
const HOLDS: ReadonlyArray<readonly [name: string, hold: Hold, stay: Stay]> = [
  ["with the non-member hold off", { enabled: false }, SEPTEMBER],
  ["with check-in inside the hold days", { enabled: true }, THIS_WEEK],
  ["with the hold on and check-in further out", { enabled: true }, SEPTEMBER],
];

let prisma: PrismaClient;
let batches: typeof import("@/lib/booking-batch-modification-service");
let dates: typeof import("@/lib/booking-date-modification-service");
let status: typeof import("@/lib/booking-status");
let tokens: typeof import("@/lib/action-tokens");
let clubTime: typeof import("@/lib/club-time");
let webhook: typeof import("@/lib/stripe-webhook-service");
let recovery: typeof import("@/lib/payment-recovery");
let groupChildren: typeof import("@/lib/group-settlement-children");
let chargeCurrency: typeof import("@/lib/stripe-charge-currency");
let cron: typeof import("@/lib/cron-confirm-pending");
let payRoute: typeof import("@/app/api/payments/create-payment-intent/route");
let linkRoute: typeof import("@/app/api/pay/[token]/payment-intent/route");
let switchRoute: typeof import("@/app/api/payments/switch-to-internet-banking/route");
let chargeRoute: typeof import("@/app/api/payments/charge-saved-method/route");
let confirmRoute: typeof import("@/app/api/admin/bookings/[id]/confirm-pending-guests/route");
let guestsRoute: typeof import("@/app/api/bookings/[id]/guests/route");
let removeRoute: typeof import("@/app/api/bookings/[id]/guests/[guestId]/route");
let confirmPaymentRoute: typeof import("@/app/api/bookings/[id]/confirm-payment/route");
let lateJoiner: typeof import("@/lib/group-late-joiner");
let consent: typeof import("@/lib/member-guest-consent-service");
let consentList: typeof import("@/lib/member-guest-consent-exceptions");
let reviewRoute: typeof import("@/app/api/admin/bookings/[id]/review/route");
let queueRoute: typeof import("@/app/api/admin/booking-reviews/route");
let cancelRoute: typeof import("@/app/api/bookings/[id]/cancel/route");
let createRoute: typeof import("@/app/api/bookings/route");
let role: SuiteEnvironmentRoleDeclaration | undefined;
let restoreBudget: (() => void) | undefined;
let priorModules: { xeroIntegration: boolean; internetBankingPayments: boolean } | null | undefined;

type FakeIntent = {
  id: string; object: "payment_intent"; amount: number; currency: string; status: Stripe.PaymentIntent.Status;
  client_secret: string; payment_method: string | null; metadata: Record<string, string>; latest_charge: string | null;
};

/** Stripe, in memory. */
const stripe = { intents: new Map<string, FakeIntent>(), refunds: [] as Array<{ paymentIntentId: string; amountCents?: number }>, charges: 0, events: 0 };

function installStripe(): void {
  stripe.intents.clear();
  stripe.refunds = [];
  stripe.charges = 0;
  const known = (id: string) => {
    const intent = stripe.intents.get(id);
    if (!intent) throw new Error(`fake Stripe: no such intent ${id}`);
    return intent;
  };
  stripeRaceHooks.customer = async () => ({ id: `cus_${PREFIX}`, object: "customer", metadata: {} });
  stripeRaceHooks.create = async (args) => {
    const id = `pi_${PREFIX}_${randomUUID().replaceAll("-", "")}`;
    stripe.intents.set(id, {
      id, object: "payment_intent", amount: args.amountCents, currency: chargeCurrency.stripeChargeCurrency(args.format),
      status: "requires_payment_method", client_secret: `${id}_secret`, payment_method: null, metadata: args.metadata ?? {}, latest_charge: null,
    });
    return { ...known(id) };
  };
  stripeRaceHooks.get = async (id) => ({ ...known(id) });
  stripeRaceHooks.cancel = async (id) => {
    const intent = known(id);
    if (intent.status === "succeeded" || intent.status === "canceled") return { paymentIntent: { ...intent }, canceled: false };
    intent.status = "canceled";
    return { paymentIntent: { ...intent }, canceled: true };
  };
  stripeRaceHooks.charge = async () => {
    stripe.charges += 1;
    throw new Error("fake Stripe: no saved card is charged in this suite");
  };
  stripeRaceHooks.refund = async (args) => {
    stripe.refunds.push({ paymentIntentId: args.paymentIntentId, amountCents: args.amountCents });
    return {
      id: `re_${PREFIX}_${stripe.refunds.length}_${args.paymentIntentId}`, object: "refund", amount: args.amountCents, currency: "nzd", status: "succeeded",
      reason: "requested_by_customer", created: Date.UTC(2026, 6, 1) / 1000, charge: `ch_${args.paymentIntentId}`,
      payment_intent: args.paymentIntentId, metadata: args.metadata ?? {},
    };
  };
}

async function clean(): Promise<void> {
  const bookings = await prisma.booking.findMany({ where: { lodgeId: LODGE }, select: { id: true } });
  const ids = bookings.map((row) => row.id);
  const bookingId = { in: ids };
  const people = await prisma.member.findMany({ where: { email: { startsWith: PREFIX } }, select: { id: true } });
  const memberId = { in: people.map((row) => row.id) };
  const payments = await prisma.payment.findMany({ where: { bookingId }, select: { id: true } });
  const paymentId = { in: payments.map((row) => row.id) };
  const modifications = await prisma.bookingModification.findMany({ where: { bookingId }, select: { id: true } });
  const localId = { in: [...ids, ...payments.map((row) => row.id), ...modifications.map((row) => row.id)] };
  await prisma.xeroSyncOperation.deleteMany({ where: { localId } });
  await prisma.xeroObjectLink.deleteMany({ where: { localId } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: bookingId }, { memberId }, { actorMemberId: memberId }, { subjectMemberId: memberId }] } });
  await prisma.processedWebhookEvent.deleteMany({ where: { eventId: { startsWith: `evt_${PREFIX}_` } } });
  await prisma.webhookLog.deleteMany({ where: { eventId: { startsWith: `evt_${PREFIX}_` } } });
  await prisma.alertCooldown.deleteMany({ where: { OR: ids.map((id) => ({ key: { contains: id } })) } });
  await prisma.owedNotice.deleteMany({ where: { subjectId: bookingId } });
  await prisma.emailLog.deleteMany({ where: { OR: [{ bookingId }, { to: { startsWith: PREFIX } }] } });
  await prisma.paymentLink.deleteMany({ where: { bookingId } });
  await releaseBookingFinancialHistoryForTeardown(prisma, ids);
  await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId } });
  await prisma.manualRefundTask.deleteMany({ where: { bookingId } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId } });
  await prisma.hostingCoverageIncident.deleteMany({ where: { bookingId } });
  await prisma.bookingModification.deleteMany({ where: { bookingId } });
  await prisma.memberCredit.deleteMany({ where: { memberId } });
  await prisma.bedAllocation.deleteMany({ where: { bookingId } });
  await prisma.paymentRefund.deleteMany({ where: { paymentId } });
  await prisma.payment.updateMany({ where: { bookingId }, data: { settledByTransactionId: null } });
  await prisma.paymentTransaction.deleteMany({ where: { paymentId } });
  await prisma.payment.deleteMany({ where: { bookingId } });
  await prisma.bookingGuestNightAdjustment.deleteMany({ where: { bookingId } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId } });
  await prisma.booking.deleteMany({ where: { id: bookingId } });
  await prisma.memberSubscription.deleteMany({ where: { memberId } });
  await prisma.member.deleteMany({ where: { id: memberId, NOT: { id: OFFICER } } });
}

/** This lodge's non-member hold, and the share a cancellation gives back. */
async function setHold(hold: Hold, cancellationRules: Array<{ daysBeforeStay: number; refundPercentage: number }> = []): Promise<void> {
  const data = { nonMemberHoldEnabled: hold.enabled, nonMemberHoldDays: hold.days ?? 7, cancellationRules };
  await prisma.bookingPeriod.upsert({
    where: { id: PERIOD },
    create: { id: PERIOD, name: "Parked review proof", startDate: day("2026-06-01"), endDate: day("2026-10-31"), lodgeId: LODGE, ...data },
    update: data,
  });
}

type Seed = { status?: BookingStatus; party?: Array<"ADULT" | "YOUTH">; data?: Partial<Prisma.BookingUncheckedCreateInput> };

/** A member's booking for non-members only, $150 each for the three nights, nothing paid. */
async function seed([checkIn, checkOut]: Stay, { status: at = "PENDING", party = ["ADULT", "YOUTH"], data = {} }: Seed = {}) {
  const owner = await prisma.member.create({ data: {
    email: `${PREFIX}${randomUUID()}@example.invalid`, passwordHash: "not-a-password", firstName: "Parked", lastName: "Owner", ageTier: "ADULT", role: Role.USER, canLogin: true,
  } });
  await prisma.memberAccessRole.create({ data: { memberId: owner.id, role: "USER" } });
  const nights = [0, 1, 2].map((night) => new Date(day(checkIn).getTime() + night * 86_400_000));
  const booking = await prisma.booking.create({
    data: {
      memberId: owner.id, lodgeId: LODGE, checkIn: day(checkIn), checkOut: day(checkOut), status: at, hasNonMembers: true,
      nonMemberHoldUntil: at === "PENDING" ? day("2026-08-25") : null,
      totalPriceCents: GUEST_CENTS * party.length, finalPriceCents: GUEST_CENTS * party.length, ...data,
      guests: { create: party.map((ageTier, index) => ({
        firstName: ageTier === "ADULT" ? "Grown" : "Young", lastName: `Guest${index}`, ageTier, isMember: false,
        stayStart: day(checkIn), stayEnd: day(checkOut), priceCents: GUEST_CENTS,
        nights: { create: nights.map((stayDate) => ({ stayDate, priceCents: GUEST_CENTS / 3, priceSource: "SOLD" as const })) },
      })) },
    },
    include: { guests: true },
  });
  return { ...booking, ownerId: owner.id };
}
type Seeded = Awaited<ReturnType<typeof seed>>;

/** Its only adult becomes a member from another family who has not agreed to come yet. */
async function adultStillToAgree(booking: Seeded): Promise<{ guestId: string; memberId: string }> {
  const invited = await prisma.member.create({ data: {
    email: `${PREFIX}${randomUUID()}@example.invalid`, passwordHash: "not-a-password", firstName: "Invited", lastName: "Adult", ageTier: "ADULT", role: Role.USER, canLogin: true,
  } });
  await prisma.memberAccessRole.create({ data: { memberId: invited.id, role: "USER" } });
  const guest = booking.guests.find((row) => row.ageTier === "ADULT")!;
  await prisma.bookingGuest.update({ where: { id: guest.id }, data: {
    memberId: invited.id, isMember: true, firstName: "Invited", lastName: "Adult",
    consentStatus: "PENDING", consentRequestedAt: day("2026-06-30"), consentExpiresAt: day("2026-08-01"),
  } });
  return { guestId: guest.id, memberId: invited.id };
}
/** The same adult, once they have agreed. */
async function adultHasAgreed(booking: Seeded) {
  const invited = await adultStillToAgree(booking);
  await prisma.bookingGuest.update({ where: { id: invited.guestId }, data: { consentStatus: "CONFIRMED", consentRespondedAt: day("2026-06-30"), consentExpiresAt: null } });
  return invited;
}
/** Account credit already applied to the booking. */
const applyCredit = (booking: Seeded, cents: number) =>
  prisma.memberCredit.createMany({ data: [
    { memberId: booking.ownerId, amountCents: cents, type: "ADMIN_ADJUSTMENT", description: "Credit for the proof" },
    { memberId: booking.ownerId, amountCents: -cents, type: "BOOKING_APPLIED", description: "Applied for the proof", appliedToBookingId: booking.id },
  ] });

const asOwner = (booking: Seeded) => { raceSession.current = { user: { id: booking.ownerId, role: "USER", accessRoles: [{ role: "USER" }], canLogin: true } }; };
const asOfficer = () => { raceSession.current = { user: { id: OFFICER, role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } }; };

/** An address of its own per request: the rate limiter counts across runs on one database. */
const send = (method: string, body: unknown) =>
  new NextRequest("http://localhost/api", { method, headers: { "content-type": "application/json", "x-forwarded-for": `2001:db8:${randomUUID().slice(9, 23).replaceAll("-", ":")}::1` }, body: JSON.stringify(body) });
const params = (booking: Seeded) => ({ params: Promise.resolve({ id: booking.id }) });
const answer = async (response: Response) => ({ http: response.status, body: (await response.json()) as Record<string, unknown> });

const edit = (booking: Seeded, input: BatchModifyInput) =>
  batches.modifyBookingBatch({
    bookingId: booking.id, actor: { id: booking.ownerId, role: Role.USER }, ipAddress: "127.0.0.1",
    input: { memberReviewJustification: "Their parents are next door.", ...input },
    todayAtClub: clubTime.requireCalendarDate("2026-07-01"), format: CLUB_FORMAT_TEST,
  });
/** The member takes the only adult off: the price halves and an officer must look. */
const removeAdult = (booking: Seeded) =>
  edit(booking, { removeGuestIds: booking.guests.filter((guest) => guest.ageTier === "ADULT").map((guest) => guest.id) });
/** An older add left it needing a review that nobody was asked for (`INV-HOST-056`). */
const NEVER_ASKED = { requiresAdminReview: true } as const;
/** The member corrects a spelling on such a booking: same price, and an officer must look. */
const correctName = async (booking: Seeded) => {
  await prisma.booking.updateMany({ where: { id: booking.id, requiresAdminReview: false }, data: NEVER_ASKED });
  return edit(booking, { guestUpdates: [{ guestId: booking.guests[0]!.id, firstName: "Yung", lastName: "Guest0" }] });
};

const pay = async (booking: Seeded) => { asOwner(booking); return answer(await payRoute.POST(send("POST", { bookingId: booking.id }))); };
async function payByLink(booking: Seeded) {
  const { token, tokenHash } = tokens.issueActionToken();
  await prisma.paymentLink.create({ data: { bookingId: booking.id, tokenHash, expiresAt: day("2027-01-01") } });
  return answer(await linkRoute.POST(send("POST", {}), { params: Promise.resolve({ token }) }));
}
const CHILD = { firstName: "Little", lastName: "Late", ageTier: "CHILD" as const, isMember: false };
/** The guest-add door, as whoever is signed in. */
const addChild = async (booking: Seeded) => answer(await guestsRoute.POST(send("POST", { guests: [CHILD] }), params(booking)));
/** The guest-removal door, as whoever is signed in. */
const takeOffAdult = async (booking: Seeded) => {
  const guestId = booking.guests.find((guest) => guest.ageTier === "ADULT")!.id;
  return answer(await removeRoute.DELETE(send("DELETE", {}), { params: Promise.resolve({ id: booking.id, guestId }) }));
};
/** "Take me off", as the guest. */
async function takeSelfOff(booking: Seeded, guest: { guestId: string; memberId: string }) {
  raceSession.current = { user: { id: guest.memberId, role: "USER", accessRoles: [{ role: "USER" }], canLogin: true } };
  return answer(await removeRoute.DELETE(send("DELETE", {}), { params: Promise.resolve({ id: booking.id, guestId: guest.guestId }) }));
}
const confirmPayment = async (booking: Seeded, paymentIntentId: string) => {
  asOwner(booking);
  return answer(await confirmPaymentRoute.POST(send("POST", { paymentIntentId }), params(booking)));
};
async function decide(booking: Seeded, decision: "APPROVED" | "REJECTED", notifyMember = false) {
  asOfficer();
  return answer(await reviewRoute.PATCH(send("PATCH", { status: decision, adminNotes: "Looked at it.", notifyMember, reviewKey: await reviewCardKey(booking.id) }), params(booking)));
}

/** The owner cancels their own booking, from its page. */
const cancelOwn = async (booking: Seeded) => {
  asOwner(booking);
  return answer(await cancelRoute.POST(send("POST", { refundMethod: "card" }), params(booking)));
};

/** The card payment for the booking's price goes through at Stripe; nothing has told the app. */
async function mintAndCapture(booking: Seeded): Promise<string> {
  const minted = await pay(booking);
  expect(minted.http, JSON.stringify(minted.body)).toBe(200);
  return minted.body.paymentIntentId as string;
}
function capture(intentId: string): void {
  Object.assign(stripe.intents.get(intentId)!, { status: "succeeded", payment_method: `pm_${PREFIX}`, latest_charge: `ch_${intentId}` });
}
/** Stripe's `payment_intent.succeeded`, through the real webhook processor. */
async function deliverSucceeded(intentId: string) {
  stripe.events += 1;
  return webhook.processStripeWebhookEvent({
    id: `evt_${PREFIX}_${stripe.events}`, object: "event", type: "payment_intent.succeeded", request: null,
    data: { object: { ...stripe.intents.get(intentId)! } },
  } as unknown as Stripe.Event);
}
/** The recovery worker, until none of the booking's rows is left to run. */
async function drainRecovery(booking: Seeded): Promise<void> {
  for (let pass = 0; pass < 6; pass += 1) {
    const open = await prisma.paymentRecoveryOperation.findMany({
      where: { bookingId: booking.id, status: { in: [PaymentRecoveryOperationStatus.PENDING, PaymentRecoveryOperationStatus.FAILED] } }, select: { id: true },
    });
    if (open.length === 0) return;
    for (const row of open) await recovery.runPaymentRecoveryOperationNow(row.id, CLUB_FORMAT_TEST);
  }
  throw new Error("recovery did not settle in six passes");
}

const officerEdit = (booking: Seeded, input: BatchModifyInput) =>
  batches.modifyBookingBatch({
    bookingId: booking.id, actor: { id: OFFICER, role: Role.ADMIN }, ipAddress: "127.0.0.1", input,
    todayAtClub: clubTime.requireCalendarDate("2026-07-01"), format: CLUB_FORMAT_TEST,
  });

const read = (booking: Seeded) => prisma.booking.findUniqueOrThrow({ where: { id: booking.id }, include: { payment: { include: { transactions: true } } } });
const holdsBeds = async (booking: Seeded) =>
  (await prisma.booking.count({ where: { AND: [{ id: booking.id }, status.capacityHoldingBookingFilter()] } })) === 1;
const credits = (booking: Seeded) =>
  prisma.memberCredit.findMany({ where: { memberId: booking.ownerId }, select: { amountCents: true, type: true }, orderBy: { amountCents: "asc" } });
/** Everything a second delivery of one capture must not repeat. */
async function sideEffects(booking: Seeded) {
  const row = await read(booking);
  return {
    captures: row.payment!.transactions.filter((transaction) => transaction.status === "SUCCEEDED").map((transaction) => transaction.amountCents),
    refunds: stripe.refunds.length,
    invoices: await prisma.xeroSyncOperation.count({ where: { localId: { in: [booking.id, row.payment!.id] } } }),
    emails: (await prisma.emailLog.findMany({ where: { bookingId: booking.id }, select: { templateName: true } })).map((email) => email.templateName).sort(),
  };
}

async function expectParked(booking: Seeded): Promise<void> {
  expect(await read(booking)).toMatchObject({ status: "AWAITING_REVIEW", requiresAdminReview: true, adminReviewStatus: "PENDING" });
  expect(await holdsBeds(booking)).toBe(true);
}
/** Paid by card, its beds held, and an officer still to look. */
async function expectPaidUnderReview(booking: Seeded, cents: number): Promise<void> {
  expect(await read(booking)).toMatchObject({ status: "PAID", requiresAdminReview: true, adminReviewStatus: "PENDING", payment: { status: "SUCCEEDED", amountCents: cents } });
  expect(await holdsBeds(booking)).toBe(true);
}

/** The officer's Approvals, Pending list. */
async function pendingApprovals(): Promise<string[]> {
  asOfficer();
  const listed = await answer(await queueRoute.GET(new NextRequest("http://localhost/api/admin/booking-reviews?status=PENDING&pageSize=100")));
  expect(listed.http, JSON.stringify(listed.body)).toBe(200);
  return (JSON.stringify(listed.body).match(/"id":"([^"]+)"/g) ?? []).map((id) => id.slice(6, -1));
}

/** Holds the global lock while two doors queue behind it, in this order. */
async function inOrder<First, Second>(first: () => Promise<First>, second: () => Promise<Second>): Promise<[First, Second]> {
  restoreBudget = raiseRaceTransactionBudget(prisma);
  let ahead: Promise<First> | undefined;
  let behind: Promise<Second> | undefined;
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const pid = await backendPid(tx);
    ahead = first();
    const [aheadPid] = await untilBlockedChain(prisma, pid);
    behind = second();
    await untilBlockedBy(prisma, [pid, aheadPid!], 2);
  });
  return Promise.all([ahead!, behind!]);
}

(RUN ? describe : describe.skip)("ALP-1276 a booking an edit parks for review waits for the officer, real PostgreSQL", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "ALP-1276 parked review edit");
    process.env.DATABASE_URL = RACE_DB_URL;
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    ({ prisma } = await import("@/lib/prisma"));
    batches = await import("@/lib/booking-batch-modification-service");
    dates = await import("@/lib/booking-date-modification-service");
    status = await import("@/lib/booking-status");
    tokens = await import("@/lib/action-tokens");
    clubTime = await import("@/lib/club-time");
    webhook = await import("@/lib/stripe-webhook-service");
    recovery = await import("@/lib/payment-recovery");
    groupChildren = await import("@/lib/group-settlement-children");
    chargeCurrency = await import("@/lib/stripe-charge-currency");
    cron = await import("@/lib/cron-confirm-pending");
    payRoute = await import("@/app/api/payments/create-payment-intent/route");
    linkRoute = await import("@/app/api/pay/[token]/payment-intent/route");
    switchRoute = await import("@/app/api/payments/switch-to-internet-banking/route");
    chargeRoute = await import("@/app/api/payments/charge-saved-method/route");
    confirmRoute = await import("@/app/api/admin/bookings/[id]/confirm-pending-guests/route");
    guestsRoute = await import("@/app/api/bookings/[id]/guests/route");
    removeRoute = await import("@/app/api/bookings/[id]/guests/[guestId]/route");
    confirmPaymentRoute = await import("@/app/api/bookings/[id]/confirm-payment/route");
    lateJoiner = await import("@/lib/group-late-joiner");
    consent = await import("@/lib/member-guest-consent-service");
    consentList = await import("@/lib/member-guest-consent-exceptions");
    reviewRoute = await import("@/app/api/admin/bookings/[id]/review/route");
    queueRoute = await import("@/app/api/admin/booking-reviews/route");
    cancelRoute = await import("@/app/api/bookings/[id]/cancel/route");
    createRoute = await import("@/app/api/bookings/route");
    await clean();
    await prisma.member.upsert({ where: { id: OFFICER }, create: {
      id: OFFICER, email: `${OFFICER}@example.invalid`, passwordHash: "not-a-password", firstName: "Review", lastName: "Officer", ageTier: "ADULT", role: Role.ADMIN, canLogin: true,
    }, update: {} });
    await prisma.memberAccessRole.upsert({ where: { memberId_role: { memberId: OFFICER, role: "ADMIN" } }, create: { memberId: OFFICER, role: "ADMIN" }, update: {} });
    await prisma.lodge.upsert({ where: { id: LODGE }, create: { id: LODGE, name: "Parked review proof", slug: LODGE }, update: { active: true } });
    await prisma.lodgeSettings.upsert({ where: { id: LODGE }, create: { id: LODGE, lodgeId: LODGE, capacity: 4 }, update: { capacity: 4 } });
    await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON } });
    await prisma.season.deleteMany({ where: { id: SEASON } });
    const types = await prisma.membershipType.findMany({ select: { id: true } });
    await prisma.season.create({ data: {
      id: SEASON, lodgeId: LODGE, name: "Parked review proof", type: "WINTER", startDate: day("2026-06-01"), endDate: day("2026-10-31"), active: true,
      membershipTypeRates: { create: types.map(({ id }) => ({ membershipTypeId: id, ageTier: null, pricePerNightCents: GUEST_CENTS / 3 })) },
    } });
    priorModules = await prisma.clubModuleSettings.findUnique({ where: { id: "default" }, select: { xeroIntegration: true, internetBankingPayments: true } });
    const modules = { xeroIntegration: true, internetBankingPayments: true };
    await prisma.clubModuleSettings.upsert({ where: { id: "default" }, create: { id: "default", ...modules }, update: modules, select: { id: true } });
  }, 120_000);

  beforeEach(async () => {
    sendMail.mockReset();
    sendMail.mockResolvedValue({ messageId: `${PREFIX}-message` });
    installStripe();
    await clean();
    await setHold({ enabled: false });
  });

  afterEach(() => {
    restoreBudget?.();
    restoreBudget = undefined;
    resetStripeRaceHooks();
    raceSession.current = null;
  });

  afterAll(async () => {
    try {
      if (!prisma) return;
      await clean();
      if (priorModules) await prisma.clubModuleSettings.update({ where: { id: "default" }, data: priorModules, select: { id: true } });
      else if (priorModules === null) await prisma.clubModuleSettings.deleteMany({ where: { id: "default" } });
      await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON } });
      await prisma.season.deleteMany({ where: { id: SEASON } });
      await prisma.bookingPeriod.deleteMany({ where: { id: PERIOD } });
      await prisma.lodgeSettings.deleteMany({ where: { id: LODGE } });
      await prisma.lodge.deleteMany({ where: { id: LODGE } });
      await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER } });
      await prisma.member.deleteMany({ where: { id: OFFICER } });
    } finally {
      role?.restore();
    }
  });

  describe("an edit that needs an officer parks the booking until they decide", () => {
    it.each(HOLDS)("%s: beds kept, no payment offered, then approved and payable", async (_name, hold, stay) => {
      await setHold(hold);
      const booking = await seed(stay);
      await removeAdult(booking);
      await expectParked(booking);
      expect((await pay(booking)).http).toBe(400);
      expect((await payByLink(booking)).http).toBe(410);
      expect(stripe.intents.size).toBe(0);

      expect((await decide(booking, "APPROVED")).http).toBe(200);
      expect(await read(booking)).toMatchObject({ status: "PAYMENT_PENDING", adminReviewStatus: "APPROVED" });
      expect(await pay(booking)).toMatchObject({ http: 200, body: { chargedAmountCents: GUEST_CENTS } });
    });

    it.each(HOLDS)("%s: declined, it is cancelled and its beds go back", async (_name, hold, stay) => {
      await setHold(hold);
      const booking = await seed(stay);
      await removeAdult(booking);
      expect((await decide(booking, "REJECTED")).http).toBe(200);
      expect(await read(booking)).toMatchObject({ status: "CANCELLED", adminReviewStatus: "REJECTED" });
      expect(await holdsBeds(booking)).toBe(false);
    });

    it("neither spends nor returns credit that covers the new price", async () => {
      const booking = await seed(SEPTEMBER);
      await applyCredit(booking, 20_000);
      const before = await credits(booking);
      await removeAdult(booking);
      await expectParked(booking);
      expect(await credits(booking)).toEqual(before);
    });
  });

  describe("a card payment already taken when the booking was parked", () => {
    /** Two under-18s, waiting for a payment the member has started. */
    const awaitingPayment = () => seed(SEPTEMBER, { status: "PAYMENT_PENDING", party: ["YOUTH", "YOUTH"] });

    it("settles once at the same price, and an officer's approval asks for nothing more", async () => {
      const booking = await awaitingPayment();
      const intent = await mintAndCapture(booking);
      await correctName(booking);
      await expectParked(booking);
      capture(intent);

      await deliverSucceeded(intent);
      await expectPaidUnderReview(booking, PARTY_CENTS);
      const settled = await sideEffects(booking);
      expect(settled).toMatchObject({ captures: [PARTY_CENTS], refunds: 0 });
      expect(settled.emails.filter((email) => email === "booking-confirmed")).toHaveLength(1);

      await deliverSucceeded(intent);
      await expectPaidUnderReview(booking, PARTY_CENTS);
      expect(await sideEffects(booking)).toEqual(settled);

      expect(await pendingApprovals()).toContain(booking.id);
      sendMail.mockClear();
      expect(await decide(booking, "APPROVED", true)).toMatchObject({ http: 200, body: { approvalEmail: "sent" } });
      expect(await read(booking)).toMatchObject({ status: "PAID", adminReviewStatus: "APPROVED" });
      const [approval] = sendMail.mock.calls.map(([mail]) => mail.html as string);
      expect(approval).toContain(`/bookings/${booking.id}`);
      expect(approval).not.toMatch(/\/pay\/|pay now|complete (the |your )?payment/i);
    });

    it("goes back to the member at the old price, and the booking stays parked", async () => {
      const booking = await seed(SEPTEMBER, { status: "PAYMENT_PENDING" });
      const intent = await mintAndCapture(booking);
      // Stripe is down for the edit's own cancel, so the open tab can still pay.
      const cancel = stripeRaceHooks.cancel;
      stripeRaceHooks.cancel = async () => { throw new Error("fake Stripe: connection reset"); };
      await removeAdult(booking);
      stripeRaceHooks.cancel = cancel;
      capture(intent);

      await deliverSucceeded(intent);
      await prisma.paymentRecoveryOperation.updateMany({ where: { bookingId: booking.id }, data: { nextRetryAt: day("2026-06-30") } });
      await drainRecovery(booking);
      expect(stripe.refunds).toEqual([{ paymentIntentId: intent, amountCents: PARTY_CENTS }]);
      await expectParked(booking);
    });

    it("is not recorded over a decline whose cancel is still to commit, and goes back once it has", async () => {
      const booking = await awaitingPayment();
      const intent = await mintAndCapture(booking);
      await correctName(booking);
      // Where the officer's decline stands between its two transactions.
      await prisma.booking.update({ where: { id: booking.id }, data: { adminReviewStatus: "REJECTED" } });
      capture(intent);
      expect(await deliverSucceeded(intent)).toMatchObject({ init: { status: 500 } });
      expect(await read(booking)).toMatchObject({ status: "AWAITING_REVIEW", adminReviewStatus: "REJECTED" });

      await prisma.booking.update({ where: { id: booking.id }, data: { status: "CANCELLED" } });
      await deliverSucceeded(intent);
      await drainRecovery(booking);
      expect(await read(booking)).toMatchObject({ status: "CANCELLED", adminReviewStatus: "REJECTED" });
      expect(stripe.refunds).toEqual([{ paymentIntentId: intent, amountCents: PARTY_CENTS }]);
    });

    describe("when an officer declines it and the club gives back half", () => {
      beforeEach(() => setHold({ enabled: false }, [{ daysBeforeStay: 0, refundPercentage: 50 }]));

      it("gives back half when the payment was recorded before the decline (owner decision 30 Dec 2026)", async () => {
        const booking = await awaitingPayment();
        const intent = await mintAndCapture(booking);
        await correctName(booking);
        capture(intent);
        await deliverSucceeded(intent);
        await expectPaidUnderReview(booking, PARTY_CENTS);

        expect((await decide(booking, "REJECTED")).http).toBe(200);
        await drainRecovery(booking);
        expect(await read(booking)).toMatchObject({ status: "CANCELLED", adminReviewStatus: "REJECTED" });
        expect(stripe.refunds).toEqual([{ paymentIntentId: intent, amountCents: PARTY_CENTS / 2 }]);
      });

      // As on main (#1350, #3638): money that reaches a cancelled booking goes back whole, whatever the rules.
      it("gives back all of it when Stripe took the payment first but the app hears after the decline", async () => {
        const booking = await awaitingPayment();
        const intent = await mintAndCapture(booking);
        await correctName(booking);
        capture(intent);

        expect((await decide(booking, "REJECTED")).http).toBe(200);
        expect(await read(booking)).toMatchObject({ status: "CANCELLED", adminReviewStatus: "REJECTED" });
        expect(stripe.refunds).toEqual([]);
        await deliverSucceeded(intent);
        await drainRecovery(booking);
        expect(stripe.refunds).toEqual([{ paymentIntentId: intent, amountCents: PARTY_CENTS }]);
      });
    });

    /** The card is asked for the price less any credit applied. */
    const CREDIT: ReadonlyArray<readonly [name: string, creditCents: number]> = [["no credit applied", 0], ["$50 of credit applied", 5_000]];

    it.each(CREDIT)("is recorded when the park commits first and the payment settles behind it, %s", async (_name, creditCents) => {
      const booking = await awaitingPayment();
      if (creditCents > 0) await applyCredit(booking, creditCents);
      const before = await credits(booking);
      const intent = await mintAndCapture(booking);
      capture(intent);
      const [edited] = await inOrder(() => correctName(booking), () => deliverSucceeded(intent));
      expect(edited.booking.status).toBe("AWAITING_REVIEW");
      await drainRecovery(booking);
      await expectPaidUnderReview(booking, PARTY_CENTS - creditCents);
      expect(await sideEffects(booking)).toMatchObject({ captures: [PARTY_CENTS - creditCents], refunds: 0 });
      expect(await credits(booking)).toEqual(before);
    });

    it.each(CREDIT)("keeps the booking paid when it settles first and the edit lands behind it, %s", async (_name, creditCents) => {
      const booking = await awaitingPayment();
      if (creditCents > 0) await applyCredit(booking, creditCents);
      const before = await credits(booking);
      const intent = await mintAndCapture(booking);
      capture(intent);
      const [, edited] = await inOrder(() => deliverSucceeded(intent), () => correctName(booking));
      expect(edited.booking.status).toBe("PAID");
      await drainRecovery(booking);
      await expectPaidUnderReview(booking, PARTY_CENTS - creditCents);
      expect(await sideEffects(booking)).toMatchObject({ captures: [PARTY_CENTS - creditCents], refunds: 0 });
      expect(await credits(booking)).toEqual(before);
    });

    it("keeps an open card page that already asks for the price less the credit", async () => {
      const booking = await awaitingPayment();
      await applyCredit(booking, 5_000);
      const before = await credits(booking);
      const intent = await mintAndCapture(booking);
      expect(stripe.intents.get(intent)!.amount).toBe(PARTY_CENTS - 5_000);
      await correctName(booking);
      await drainRecovery(booking);
      expect(stripe.intents.get(intent)!.status).toBe("requires_payment_method");
      await expectParked(booking);
      expect(await credits(booking)).toEqual(before);
    });

    it("is recorded by the member's own page while the booking is parked, and only once", async () => {
      const booking = await awaitingPayment();
      const intent = await mintAndCapture(booking);
      await correctName(booking);
      expect((await confirmPayment(booking, intent)).http).toBe(400);
      await expectParked(booking);
      capture(intent);
      expect(await confirmPayment(booking, intent)).toMatchObject({ http: 200, body: { success: true } });
      await expectPaidUnderReview(booking, PARTY_CENTS);
      const settled = await sideEffects(booking);
      expect(settled).toMatchObject({ captures: [PARTY_CENTS], refunds: 0 });
      await deliverSucceeded(intent);
      expect(await sideEffects(booking)).toEqual(settled);
    });

    it("is not recorded by the member's own page once an officer has declined", async () => {
      const booking = await awaitingPayment();
      const intent = await mintAndCapture(booking);
      await correctName(booking);
      await prisma.booking.update({ where: { id: booking.id }, data: { adminReviewStatus: "REJECTED" } });
      capture(intent);
      expect((await confirmPayment(booking, intent)).http).toBe(400);
      expect(await read(booking)).toMatchObject({ status: "AWAITING_REVIEW", adminReviewStatus: "REJECTED" });
    });
  });

  describe("an old booking left payable with its review still open", () => {
    const UNREVIEWED = { requiresAdminReview: true, adminReviewStatus: "PENDING" } as const;
    const REFUSED = { http: 409, body: { error: OPEN_REVIEW_BLOCKS_PAYMENT_MESSAGE } };
    const SAVED_CARD = { status: "PENDING", stripeCustomerId: `cus_${PREFIX}`, stripePaymentMethodId: `pm_${PREFIX}`, stripeSetupIntentId: `seti_${PREFIX}` } as const;
    const unreviewed = (stay = SEPTEMBER, seeded: Seed = {}) =>
      seed(stay, { status: "PAYMENT_PENDING", party: ["YOUTH", "YOUTH"], ...seeded, data: { ...UNREVIEWED, ...seeded.data } });

    it("is refused at the pay step, the payment link and the bank transfer switch", async () => {
      const booking = await unreviewed();
      expect(await pay(booking)).toMatchObject(REFUSED);
      expect(await payByLink(booking)).toMatchObject(REFUSED);
      asOwner(booking);
      expect(await answer(await switchRoute.POST(send("POST", { bookingId: booking.id })))).toMatchObject(REFUSED);
      expect(stripe.intents.size).toBe(0);
      expect(await prisma.payment.count({ where: { bookingId: booking.id } })).toBe(0);
      expect(await read(booking)).toMatchObject({ status: "PAYMENT_PENDING" });
    });

    it("is refused before stored credit is spent", async () => {
      const booking = await unreviewed(SEPTEMBER, { data: { creditElectionCents: PARTY_CENTS } });
      await prisma.memberCredit.create({ data: { memberId: booking.ownerId, amountCents: PARTY_CENTS, type: "ADMIN_ADJUSTMENT", description: "Credit for the proof" } });
      const before = await credits(booking);
      expect(await pay(booking)).toMatchObject(REFUSED);
      expect(await credits(booking)).toEqual(before);
      expect(await read(booking)).toMatchObject({ status: "PAYMENT_PENDING", creditElectionCents: PARTY_CENTS });
    });

    it("is refused at every saved-card door, and no card is charged", async () => {
      const booking = await unreviewed(THIS_WEEK, { status: "PENDING", data: { nonMemberHoldUntil: day("2026-06-30") } });
      await prisma.payment.create({ data: { bookingId: booking.id, amountCents: PARTY_CENTS, ...SAVED_CARD } });
      asOfficer();
      expect(await answer(await chargeRoute.POST(send("POST", { bookingId: booking.id })))).toMatchObject(REFUSED);
      expect(await answer(await confirmRoute.POST(send("POST", {}), params(booking)))).toMatchObject(REFUSED);
      await cron.confirmPendingBookings();
      expect(await read(booking)).toMatchObject({ status: "PENDING", ...UNREVIEWED });
      expect(stripe.charges).toBe(0);
    });

    it("is refused when there is nothing to charge, or no card to charge it to", async () => {
      const free = await unreviewed(SEPTEMBER, { status: "PENDING", data: { totalPriceCents: 0, finalPriceCents: 0 } });
      const cardless = await unreviewed(SEPTEMBER, { status: "PENDING" });
      asOfficer();
      expect(await answer(await confirmRoute.POST(send("POST", {}), params(free)))).toMatchObject(REFUSED);
      expect(await answer(await confirmRoute.POST(send("POST", {}), params(cardless)))).toMatchObject(REFUSED);
      expect(await read(free)).toMatchObject({ status: "PENDING" });
      expect(await read(cardless)).toMatchObject({ status: "PENDING" });
    });

    it("is left out of the group its organiser pays for, and a confirmed joiner is not", async () => {
      const organiser = await seed(SEPTEMBER, { status: "PAID", party: ["ADULT"] });
      const joined = { organiserSettled: true, parentBookingId: organiser.id };
      const waiting = await unreviewed(SEPTEMBER, { party: ["YOUTH"], data: joined });
      const approved = await unreviewed(SEPTEMBER, { party: ["YOUTH"], data: { ...joined, adminReviewStatus: "APPROVED" } });
      const confirmed = await unreviewed(SEPTEMBER, { party: ["YOUTH"], status: "CONFIRMED", data: joined });
      const settleable = (await groupChildren.loadSettleableChildren(organiser.id)).map((child) => child.id);
      expect(settleable.sort()).toEqual([approved.id, confirmed.id].sort());
      expect(settleable).not.toContain(waiting.id);
    });

    it("is not emailed to pay when a paid group leaves it behind, and is asked once an officer approves", async () => {
      const organiser = await seed(SEPTEMBER, { status: "PAID", party: ["ADULT"] });
      const joined = { organiserSettled: true, parentBookingId: organiser.id };
      const waiting = await unreviewed(SEPTEMBER, { party: ["YOUTH"], data: joined });
      const approved = await unreviewed(SEPTEMBER, { party: ["YOUTH"], data: { ...joined, adminReviewStatus: "APPROVED" } });
      const switched = await prisma.$transaction((tx) =>
        lateJoiner.releaseUnpaidJoinersToMemberPaysInTx(tx, { groupBookingId: `${PREFIX}group`, organiserBookingId: organiser.id }, day("2026-07-01")));
      expect(switched).toEqual({ switchedCount: 2, emailToPay: [approved.id], startedStay: [] });
      expect(await read(waiting)).toMatchObject({ status: "PAYMENT_PENDING", organiserSettled: false });
      expect(await pay(waiting)).toMatchObject(REFUSED);

      expect(await decide(waiting, "APPROVED", true)).toMatchObject({ http: 200, body: { approvalEmail: "sent" } });
      const [approval] = sendMail.mock.calls.map(([mail]) => mail.html as string);
      expect(approval).toMatch(/pay/i);
      expect(approval).toContain(`/bookings/${waiting.id}`);
      expect(await pay(waiting)).toMatchObject({ http: 200, body: { chargedAmountCents: GUEST_CENTS } });
    });

    it("still records a payment the member had already made", async () => {
      const booking = await seed(SEPTEMBER, { status: "PAYMENT_PENDING", party: ["YOUTH", "YOUTH"] });
      const intent = await mintAndCapture(booking);
      await prisma.booking.update({ where: { id: booking.id }, data: UNREVIEWED });
      stripe.intents.get(intent)!.status = "processing";
      const processing = { http: 409, body: { code: "PAYMENT_PROCESSING" } };
      expect(await pay(booking)).toMatchObject(processing);
      expect(await payByLink(booking)).toMatchObject(processing);
      capture(intent);
      expect(await pay(booking)).toMatchObject({ http: 200, body: { alreadyPaid: true } });
      await expectPaidUnderReview(booking, PARTY_CENTS);
    });
  });

  describe("adding a child while the only adult has still to agree", () => {
    const invitedParty = async (data: Seed["data"] = {}) => {
      const booking = await seed(SEPTEMBER, { status: "PAYMENT_PENDING", data });
      await adultStillToAgree(booking);
      return booking;
    };

    it("is refused at the guest-add door, and goes through Edit Booking to an officer and then to payment", async () => {
      const booking = await invitedParty();
      const before = await read(booking);
      asOwner(booking);
      const refused = await addChild(booking);
      expect(refused.http).toBe(400);
      expect(refused.body.error).toMatch(/Open Edit Booking/);
      expect(await read(booking)).toEqual(before);
      expect(await prisma.bookingGuest.count({ where: { bookingId: booking.id } })).toBe(2);

      await edit(booking, { addGuests: [CHILD] });
      await expectParked(booking);
      expect(await pendingApprovals()).toContain(booking.id);
      expect((await decide(booking, "APPROVED")).http).toBe(200);
      expect((await pay(booking)).http).toBe(200);
    });

    it("is recorded approved when an officer adds the child, so the member can pay", async () => {
      const booking = await invitedParty();
      asOfficer();
      const added = await addChild(booking);
      expect(added.http, JSON.stringify(added.body)).toBe(200);
      expect(await read(booking)).toMatchObject({ status: "PAYMENT_PENDING", requiresAdminReview: true, adminReviewStatus: "APPROVED", adminReviewedById: OFFICER });
      expect((await pay(booking)).http).toBe(200);
    });

    it.each([
      ["correcting a name", (booking: Seeded): BatchModifyInput => ({ guestUpdates: [{ guestId: booking.guests[0]!.id, firstName: "Yung", lastName: "Guest0" }] })],
      ["adding a night", (): BatchModifyInput => ({ checkOut: "2026-09-05" })],
    ])("is repaired by an officer %s when an older add left no decision to make", async (_name, input) => {
      const booking = await seed(SEPTEMBER, { status: "PAYMENT_PENDING", party: ["YOUTH", "YOUTH"], data: { requiresAdminReview: true } });
      expect((await pay(booking)).http).toBe(409);
      expect(await pendingApprovals()).not.toContain(booking.id);
      await batches.modifyBookingBatch({
        bookingId: booking.id, actor: { id: OFFICER, role: Role.ADMIN }, ipAddress: "127.0.0.1",
        input: input(booking),
        todayAtClub: clubTime.requireCalendarDate("2026-07-01"), format: CLUB_FORMAT_TEST,
      });
      expect(await read(booking)).toMatchObject({ status: "PAYMENT_PENDING", adminReviewStatus: "APPROVED" });
      expect((await pay(booking)).http).toBe(200);
    });
  });

  describe("taking the only adult off a booking that holds no beds", () => {
    const NO_ROOM = { http: 400, body: { error: NOT_ENOUGH_BEDS_FOR_EDIT_MESSAGE } };
    /** Other people's paid bookings take this many of the lodge's four beds. */
    const taken = (beds: number, stay = SEPTEMBER) => seed(stay, { status: "PAID", party: Array.from({ length: beds }, () => "ADULT" as const) });

    it.each(HOLDS)("%s: refused when the lodge is full, with nothing changed", async (_name, hold, stay) => {
      await setHold(hold);
      const booking = await seed(stay);
      expect(await holdsBeds(booking)).toBe(false);
      await taken(4, stay);
      const before = await read(booking);
      asOwner(booking);
      expect(await takeOffAdult(booking)).toMatchObject(NO_ROOM);
      expect(await read(booking)).toEqual(before);
      expect(await prisma.bookingGuest.count({ where: { bookingId: booking.id } })).toBe(2);
    });

    it("parks it when the lodge has room for whoever is left", async () => {
      const booking = await seed(SEPTEMBER);
      await taken(3);
      asOwner(booking);
      const removed = await takeOffAdult(booking);
      expect(removed.http, JSON.stringify(removed.body)).toBe(200);
      await expectParked(booking);
    });

    it.each([
      ["held by an officer", { adminCapacityHoldAt: day("2026-06-30") }],
      ["let in over capacity", { capacityOverriddenAt: day("2026-06-30") }],
    ])("never refuses one %s", async (_name, data) => {
      const booking = await seed(SEPTEMBER, { status: "PAYMENT_PENDING", data });
      await taken(4);
      asOwner(booking);
      expect((await takeOffAdult(booking)).http).toBe(200);
      await expectParked(booking);
    });

    it("never refuses an officer, whose removal parks nothing", async () => {
      const booking = await seed(SEPTEMBER, { status: "PAYMENT_PENDING" });
      await taken(4);
      asOfficer();
      expect((await takeOffAdult(booking)).http).toBe(200);
      expect(await read(booking)).toMatchObject({ status: "PAYMENT_PENDING", adminReviewStatus: "APPROVED" });
      expect(await holdsBeds(booking)).toBe(false);
    });

    it.each(HOLDS)("%s: a same-price edit is refused too when the lodge is full, and parks when it is not", async (_name, hold, stay) => {
      await setHold(hold);
      const booking = await seed(stay, { status: "PAYMENT_PENDING", party: ["YOUTH", "YOUTH"], data: NEVER_ASKED });
      const others = await taken(4, stay);
      const before = await read(booking);
      await expect(correctName(booking)).rejects.toMatchObject({ status: 400, message: NOT_ENOUGH_BEDS_FOR_EDIT_MESSAGE });
      expect(await read(booking)).toEqual(before);
      await prisma.booking.update({ where: { id: others.id }, data: { status: "CANCELLED" } });
      await correctName(booking);
      await expectParked(booking);
    });

    it("still refuses the owner and an officer once someone has left and the lodge is still full", async () => {
      const booking = await seed(SEPTEMBER, { status: "PAYMENT_PENDING", party: ["ADULT", "YOUTH", "YOUTH"] });
      const leaving = await adultHasAgreed(booking);
      await taken(4);
      expect((await takeSelfOff(booking, leaving)).http).toBe(200);
      const left = await read(booking);
      const young = booking.guests.find((guest) => guest.ageTier === "YOUTH")!.id;
      for (const signIn of [() => asOwner(booking), asOfficer]) {
        signIn();
        expect(await answer(await removeRoute.DELETE(send("DELETE", {}), { params: Promise.resolve({ id: booking.id, guestId: young }) }))).toMatchObject(NO_ROOM);
      }
      expect(await read(booking)).toEqual(left);
    });
  });

  describe("someone leaving an unpaid booking that holds no beds, in a full lodge", () => {
    const REFUSED = { http: 409, body: { error: OPEN_REVIEW_BLOCKS_PAYMENT_MESSAGE } };
    const fill = (stay = SEPTEMBER) => seed(stay, { status: "PAID", party: ["ADULT", "ADULT", "ADULT", "ADULT"] });
    const free = (others: Seeded) => prisma.booking.update({ where: { id: others.id }, data: { status: "CANCELLED" } });
    const UNPAID = ["DRAFT", "PENDING", "PAYMENT_PENDING"] as const;
    const EVERY_UNPAID = HOLDS.flatMap(([name, hold, stay]) => UNPAID.map((at) => [at, name, hold, stay] as const));
    async function expectWaitingUnparked(booking: Seeded, at: BookingStatus): Promise<void> {
      expect(await read(booking)).toMatchObject({
        status: at, nonMemberHoldUntil: booking.nonMemberHoldUntil, finalPriceCents: GUEST_CENTS,
        requiresAdminReview: true, adminReviewStatus: "PENDING", payment: null,
      });
      expect(await holdsBeds(booking)).toBe(false);
      expect(await prisma.bookingGuest.count({ where: { bookingId: booking.id } })).toBe(1);
      expect(await pendingApprovals()).toContain(booking.id);
    }

    it.each(EVERY_UNPAID)("a %s booking, %s: they come off, and it waits for an officer as it is", async (at, _name, hold, stay) => {
      await setHold(hold);
      const booking = await seed(stay, { status: at });
      const leaving = await adultHasAgreed(booking);
      await fill(stay);
      const removed = await takeSelfOff(booking, leaving);
      expect(removed.http, JSON.stringify(removed.body)).toBe(200);
      await expectWaitingUnparked(booking, at);
      expect((await pay(booking)).http).toBeGreaterThanOrEqual(400);
      expect((await payByLink(booking)).http).toBeGreaterThanOrEqual(400);
      expect(stripe.intents.size).toBe(0);
      await expectWaitingUnparked(booking, at);
    });

    it("parks the booking when the lodge has room", async () => {
      const booking = await seed(SEPTEMBER);
      expect((await takeSelfOff(booking, await adultHasAgreed(booking))).http).toBe(200);
      await expectParked(booking);
    });

    // As for any unpaid booking that holds no beds: the room is checked when the payment lands.
    it.each([["the lodge still full: a payment goes back whole and it is cancelled", true], ["room again: it is paid", false]])("a payment pending booking, approved, %s", async (_name, full) => {
      const booking = await seed(SEPTEMBER, { status: "PAYMENT_PENDING" });
      const leaving = await adultHasAgreed(booking);
      const others = await fill();
      await takeSelfOff(booking, leaving);
      expect(await pay(booking)).toMatchObject(REFUSED);
      expect((await decide(booking, "APPROVED")).http).toBe(200);
      expect(await read(booking)).toMatchObject({ status: "PAYMENT_PENDING", adminReviewStatus: "APPROVED" });
      expect(await holdsBeds(booking)).toBe(false);
      if (!full) await free(others);
      const intent = await mintAndCapture(booking);
      capture(intent);
      await deliverSucceeded(intent);
      await drainRecovery(booking);
      expect(await read(booking)).toMatchObject({ status: full ? "CANCELLED" : "PAID" });
      expect(stripe.refunds).toEqual(full ? [{ paymentIntentId: intent, amountCents: GUEST_CENTS }] : []);
    });

    it.each([["still full, it is cancelled as any held booking is", true], ["with room again, it is kept", false]])(
      "a pending booking: the confirm job leaves it alone until an officer approves, and then, %s", async (_name, full) => {
        const booking = await seed(THIS_WEEK, { data: { nonMemberHoldUntil: day("2026-06-30") } });
        const leaving = await adultHasAgreed(booking);
        const others = await fill(THIS_WEEK);
        await takeSelfOff(booking, leaving);
        await cron.confirmPendingBookings();
        await expectWaitingUnparked(booking, "PENDING");
        expect((await decide(booking, "APPROVED")).http).toBe(200);
        expect(await read(booking)).toMatchObject({ status: "PENDING", adminReviewStatus: "APPROVED" });
        if (!full) await free(others);
        await cron.confirmPendingBookings();
        const after = await read(booking);
        expect(after.status === "CANCELLED").toBe(full);
        expect(stripe.charges).toBe(0);
      });

    it("a draft: approved in a full lodge it cannot be paid, and can once there is room", async () => {
      const booking = await seed(SEPTEMBER, { status: "DRAFT" });
      const leaving = await adultHasAgreed(booking);
      const others = await fill();
      await takeSelfOff(booking, leaving);
      expect((await decide(booking, "APPROVED")).http).toBe(200);
      expect((await pay(booking)).http).toBe(409);
      expect(await read(booking)).toMatchObject({ status: "DRAFT", adminReviewStatus: "APPROVED" });
      await free(others);
      expect(await pay(booking)).toMatchObject({ http: 200, body: { chargedAmountCents: GUEST_CENTS } });
    });

    it("declined, it is cancelled", async () => {
      const booking = await seed(SEPTEMBER, { status: "PAYMENT_PENDING" });
      const leaving = await adultHasAgreed(booking);
      await fill();
      await takeSelfOff(booking, leaving);
      expect((await decide(booking, "REJECTED")).http).toBe(200);
      expect(await read(booking)).toMatchObject({ status: "CANCELLED", adminReviewStatus: "REJECTED" });
    });

    // ALP-1356 (`INV-MOD-057`): a review waits for an officer only while its booking has not ended.
    describe("the owner cancels it before an officer decides", () => {
      const ENDED = { http: 409, body: { error: "This booking was cancelled, so there is no review to decide." } };
      const DECISIONS = ["REJECTED", "APPROVED"] as const;
      const review = (booking: Seeded) => prisma.booking.findUniqueOrThrow({ where: { id: booking.id }, select: {
        status: true, requiresAdminReview: true, adminReviewStatus: true, adminReviewNotes: true, adminReviewedById: true, adminReviewedAt: true,
      } });
      const UNDECIDED = { status: "CANCELLED", requiresAdminReview: true, adminReviewStatus: "PENDING", adminReviewNotes: null, adminReviewedById: null, adminReviewedAt: null };
      const decisionsAudited = (booking: Seeded) => prisma.auditLog.count({ where: { targetId: booking.id, action: { startsWith: "booking.review." } } });

      /** Someone has left it in a full lodge: unpaid, with its review open. */
      async function unpaidUnderReview(at: BookingStatus): Promise<Seeded> {
        const booking = await seed(SEPTEMBER, { status: at });
        const leaving = await adultHasAgreed(booking);
        await fill();
        await takeSelfOff(booking, leaving);
        await expectWaitingUnparked(booking, at);
        return booking;
      }
      /** Paid by card, then its only adult left: still paid, with its review open. */
      async function paidUnderReview(): Promise<Seeded> {
        const booking = await seed(SEPTEMBER, { status: "PAYMENT_PENDING" });
        const intent = await mintAndCapture(booking);
        capture(intent);
        await deliverSucceeded(intent);
        expect((await takeSelfOff(booking, await adultHasAgreed(booking))).http).toBe(200);
        expect(await read(booking)).toMatchObject({ status: "PAID", adminReviewStatus: "PENDING" });
        return booking;
      }
      const UNDER_REVIEW = [
        ["PENDING", () => unpaidUnderReview("PENDING")],
        ["PAYMENT_PENDING", () => unpaidUnderReview("PAYMENT_PENDING")],
        ["PAID", paidUnderReview],
      ] as const;

      it.each(UNDER_REVIEW)("a %s booking leaves the Approvals tab, and neither decision can be made on it", async (_at, underReview) => {
        const booking = await underReview();
        expect(await pendingApprovals()).toContain(booking.id);
        const cancelled = await cancelOwn(booking);
        expect(cancelled.http, JSON.stringify(cancelled.body)).toBe(200);
        expect(await pendingApprovals()).not.toContain(booking.id);
        for (const decision of DECISIONS) {
          expect(await decide(booking, decision, true)).toEqual(ENDED);
          expect(await review(booking)).toEqual(UNDECIDED);
        }
        expect(await decisionsAudited(booking)).toBe(0);
      });

      it.each(UNDER_REVIEW)("a %s booking not cancelled is still listed, and can still be declined", async (_at, underReview) => {
        const booking = await underReview();
        expect(await pendingApprovals()).toContain(booking.id);
        expect((await decide(booking, "REJECTED")).http).toBe(200);
        expect(await review(booking)).toMatchObject({ status: "CANCELLED", adminReviewStatus: "REJECTED", adminReviewedById: OFFICER });
      });

      it.each(DECISIONS)("a cancel that commits while the officer's %s waits for the lock leaves nothing recorded", async (decision) => {
        const booking = await unpaidUnderReview("PAYMENT_PENDING");
        restoreBudget = raiseRaceTransactionBudget(prisma);
        let deciding: ReturnType<typeof decide> | undefined;
        await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
          deciding = decide(booking, decision, true);
          await untilBlockedBy(prisma, [await backendPid(tx)]);
          await tx.booking.update({ where: { id: booking.id }, data: { status: "CANCELLED" } });
        });
        expect(await deciding!).toEqual({ http: 409, body: { error: "This booking has already been reviewed or cancelled" } });
        expect(await review(booking)).toEqual(UNDECIDED);
        expect(await decisionsAudited(booking)).toBe(0);
      });
    });

    it.each([
      ["more than the price", 20_000], ["exactly the price left", GUEST_CENTS], ["exactly the price after the date change", 10_000],
    ])("is not marked paid by credit for %s, at the removal or a later date change", async (_name, creditCents) => {
      const booking = await seed(SEPTEMBER, { status: "PAYMENT_PENDING" });
      const leaving = await adultHasAgreed(booking);
      await applyCredit(booking, creditCents);
      const before = await credits(booking);
      const others = await fill();
      await takeSelfOff(booking, leaving);
      await expectWaitingUnparked(booking, "PAYMENT_PENDING");
      expect(await credits(booking)).toEqual(before);

      await free(others);
      await dates.modifyBookingDates({
        bookingId: booking.id, actor: { id: booking.ownerId, role: Role.USER }, ipAddress: "127.0.0.1", input: { checkOut: "2026-09-03" },
      });
      expect(await read(booking)).toMatchObject({ status: "PAYMENT_PENDING", finalPriceCents: 10_000, adminReviewStatus: "PENDING", payment: null });
      expect(await credits(booking)).toEqual(before);
    });

    // A stated limit (ALP-1277, ALP-1324): approval settles nothing, so the officer's save does.
    it("approved with credit that covers it, it cannot be paid by card, and an officer's small edit marks it paid", async () => {
      const booking = await seed(SEPTEMBER, { status: "PAYMENT_PENDING" });
      const leaving = await adultHasAgreed(booking);
      await applyCredit(booking, 20_000);
      await fill();
      await takeSelfOff(booking, leaving);
      expect((await decide(booking, "APPROVED")).http).toBe(200);
      expect((await pay(booking)).http).toBe(400);
      const young = await prisma.bookingGuest.findFirstOrThrow({ where: { bookingId: booking.id } });
      await batches.modifyBookingBatch({
        bookingId: booking.id, actor: { id: OFFICER, role: Role.ADMIN }, ipAddress: "127.0.0.1",
        input: { guestUpdates: [{ guestId: young.id, firstName: "Yung", lastName: young.lastName }] },
        todayAtClub: clubTime.requireCalendarDate("2026-07-01"), format: CLUB_FORMAT_TEST,
      });
      const paid = await read(booking);
      expect(paid).toMatchObject({ status: "PAID", adminReviewStatus: "APPROVED", payment: { status: "SUCCEEDED", amountCents: 0 } });
      expect((await credits(booking)).reduce((sum, row) => sum + row.amountCents, 0)).toBe(5_000);
      // The save queues the invoice after it answers: wait for it, so the clean-up between cases takes it too (#4234).
      await vi.waitFor(async () => expect(await prisma.xeroSyncOperation.count({ where: { localId: paid.payment!.id } })).toBe(1), { timeout: 20_000, interval: 20 });
    });

    it.each(["DECLINE", "LAPSE"] as const)("an invited adult's %s takes them off, and nothing needs attention", async (how) => {
      const booking = await seed(SEPTEMBER, { status: "PAYMENT_PENDING" });
      const invited = await adultStillToAgree(booking);
      await fill();
      if (how === "DECLINE") {
        expect(await consent.respondToMemberGuestConsent({
          bookingId: booking.id, guestId: invited.guestId, actorMemberId: invited.memberId, action: "DECLINE", format: CLUB_FORMAT_TEST,
        })).toMatchObject({ outcome: "DECLINED" });
      } else {
        expect(await consent.expireMemberGuestConsent({ guestId: invited.guestId, now: day("2026-08-02"), yearEndMonth: 3, format: CLUB_FORMAT_TEST })).toMatchObject({ outcome: "EXPIRED" });
      }
      await expectWaitingUnparked(booking, "PAYMENT_PENDING");
      expect(await consentList.listMemberGuestConsentExceptions()).toEqual([]);
    });
  });

  describe("an officer repairing an old booking whose stay starts today or has begun", () => {
    /** Needs a review nobody was asked for (`adminReviewStatus` null). */
    const stuck = (stay: Stay, data: Seed["data"] = {}) => seed(stay, { status: "PAYMENT_PENDING", party: ["YOUTH", "YOUTH"], data: { requiresAdminReview: true, ...data } });
    const TODAY: Stay = ["2026-07-01", "2026-07-04"];
    const BEGUN: Stay = ["2026-06-30", "2026-07-03"];
    const longer = (stay: Stay) => new Date(day(stay[1]).getTime() + 86_400_000).toISOString().slice(0, 10);

    it.each([["today", TODAY], ["yesterday", BEGUN]])("checked in %s: a small edit is refused, and a night added with the date override records the approval", async (_name, stay) => {
      const booking = await stuck(stay);
      await expect(officerEdit(booking, { guestUpdates: [{ guestId: booking.guests[0]!.id, firstName: "Yung", lastName: "Guest0" }] })).rejects.toMatchObject({ status: 400 });
      await officerEdit(booking, { adminOverride: true, pricingMode: "recalculate", checkOut: longer(stay) });
      expect(await read(booking)).toMatchObject({ status: "PAYMENT_PENDING", adminReviewStatus: "APPROVED", finalPriceCents: 40_000 });
      await officerEdit(booking, { adminOverride: true, pricingMode: "recalculate", checkOut: stay[1] });
      expect(await read(booking)).toMatchObject({ status: "PAYMENT_PENDING", adminReviewStatus: "APPROVED", finalPriceCents: PARTY_CENTS });
      const paid = await pay(booking);
      expect(paid.http, JSON.stringify(paid.body)).toBe(200);
    });

    it.each([["today", TODAY], ["yesterday", BEGUN]])("checked in %s, lodge full: the override asks first, and goes through once confirmed", async (_name, stay) => {
      const booking = await stuck(stay);
      await seed([stay[0], stay[1]], { status: "PAID", party: ["ADULT", "ADULT", "ADULT", "ADULT"] });
      const input: BatchModifyInput = { adminOverride: true, pricingMode: "recalculate", checkOut: longer(stay) };
      await expect(officerEdit(booking, input)).rejects.toMatchObject({ name: "OverCapacityConfirmationRequiredError" });
      expect(await read(booking)).toMatchObject({ adminReviewStatus: null });
      await officerEdit(booking, { ...input, confirmOverCapacity: true });
      expect(await read(booking)).toMatchObject({ status: "PAYMENT_PENDING", adminReviewStatus: "APPROVED" });
      const back: BatchModifyInput = { adminOverride: true, pricingMode: "recalculate", checkOut: stay[1] };
      await expect(officerEdit(booking, back)).rejects.toMatchObject({ name: "OverCapacityConfirmationRequiredError" });
      await officerEdit(booking, { ...back, confirmOverCapacity: true });
      const intent = await mintAndCapture(booking);
      capture(intent);
      await deliverSucceeded(intent);
      expect(await read(booking)).toMatchObject({ status: "PAID", finalPriceCents: PARTY_CENTS });
      expect(stripe.refunds).toEqual([]);
    });

    it("moving the dates only, the other way to price an override, records the approval too", async () => {
      const booking = await stuck(TODAY);
      await dates.adminShiftBookingDates({ bookingId: booking.id, actor: { id: OFFICER, role: Role.ADMIN }, ipAddress: "127.0.0.1", input: { checkIn: "2026-07-02", checkOut: "2026-07-05" } });
      expect(await read(booking)).toMatchObject({ status: "PAYMENT_PENDING", adminReviewStatus: "APPROVED", adminReviewedById: OFFICER });
    });
  });

  /** ALP-1283 (`INV-MOD-013`): `AWAITING_REVIEW` holds beds, so nothing gets there into beds the lodge does not have. */
  describe("a lodge with no room for a booking about to be parked", () => {
    const FREE: Stay = ["2026-09-10", "2026-09-13"];
    /** Other people's paid booking takes this many of the lodge's four beds. */
    const taken = (beds: number, stay = SEPTEMBER) => seed(stay, { status: "PAID", party: Array.from({ length: beds }, () => "ADULT" as const) });
    const free = (others: Seeded) => prisma.booking.update({ where: { id: others.id }, data: { status: "CANCELLED" } });
    const bedsHeld = async () =>
      prisma.bookingGuest.count({ where: { booking: { AND: [{ lodgeId: LODGE, checkIn: day(SEPTEMBER[0]) }, status.capacityHoldingBookingFilter()] } } });

    describe("a member saves a draft with no adult", () => {
      /** Two children for the September nights, $300, saved from the booking wizard. */
      async function saveDraft(guests: Array<Record<string, unknown>> = [CHILD, { ...CHILD, firstName: "Second" }]): Promise<Seeded> {
        const owner = await prisma.member.create({ data: {
          email: `${PREFIX}${randomUUID()}@example.invalid`, passwordHash: "not-a-password", firstName: "Draft", lastName: "Owner", ageTier: "ADULT", role: Role.USER, canLogin: true,
          emailVerified: true, xeroContactId: `${PREFIX}${randomUUID()}`, subscriptions: { create: { seasonYear: 2026, status: "PAID" } },
        } });
        await prisma.memberAccessRole.create({ data: { memberId: owner.id, role: "USER" } });
        raceSession.current = { user: { id: owner.id, role: "USER", accessRoles: [{ role: "USER" }], canLogin: true } };
        const saved = await answer(await createRoute.POST(send("POST", {
          lodgeId: LODGE, checkIn: SEPTEMBER[0], checkOut: SEPTEMBER[1], draft: true, memberReviewJustification: "Their parents are next door.",
          requestKey: randomUUID(), guests,
        })));
        expect(saved.http, JSON.stringify(saved.body)).toBe(201);
        const row = await prisma.booking.findUniqueOrThrow({ where: { id: saved.body.id as string }, include: { guests: true } });
        return { ...row, ownerId: owner.id };
      }
      async function expectWaitingWithoutBeds(booking: Seeded): Promise<void> {
        expect(await read(booking)).toMatchObject({ status: "DRAFT", requiresAdminReview: true, adminReviewStatus: "PENDING", finalPriceCents: PARTY_CENTS, payment: null });
        expect(await holdsBeds(booking)).toBe(false);
        expect(await pendingApprovals()).toContain(booking.id);
      }

      it("full: it is saved without beds, waits for an officer, and keeps the ordinary 72 hours", async () => {
        await taken(4);
        const booking = await saveDraft();
        await expectWaitingWithoutBeds(booking);
        expect(await bedsHeld()).toBe(4);
        const waits = (await read(booking)).draftExpiresAt!.getTime() - booking.createdAt.getTime();
        expect(Math.abs(waits - 72 * 3_600_000)).toBeLessThan(120_000);
        expect(await pay(booking)).toMatchObject({ http: 409, body: { error: OPEN_REVIEW_BLOCKS_PAYMENT_MESSAGE } });
      });

      it.each([["room for all of them", 2], ["an empty lodge", 0]])("%s: it is parked with its beds, and never expires", async (_name, beds) => {
        if (beds > 0) await taken(beds);
        const booking = await saveDraft();
        await expectParked(booking);
        expect((await read(booking)).draftExpiresAt).toBeNull();
        expect(await bedsHeld()).toBe(beds + 2);
      });

      it("room on the nights each child stays is room, even if the whole party would not fit every night", async () => {
        const [first, second, last] = ["2026-09-01", "2026-09-02", "2026-09-04"];
        await taken(3);
        const booking = await saveDraft([{ ...CHILD, stayStart: first, stayEnd: second }, { ...CHILD, firstName: "Second", stayStart: second, stayEnd: last }]);
        await expectParked(booking);
      });

      it("approved while still full it cannot be paid, and can once there is room", async () => {
        const others = await taken(4);
        const booking = await saveDraft();
        expect((await decide(booking, "APPROVED")).http).toBe(200);
        expect(await read(booking)).toMatchObject({ status: "DRAFT", adminReviewStatus: "APPROVED" });
        expect((await pay(booking)).http).toBe(409);
        expect(stripe.intents.size).toBe(0);
        await free(others);
        expect(await pay(booking)).toMatchObject({ http: 200, body: { chargedAmountCents: PARTY_CENTS } });
      });

      it("declined, it is cancelled", async () => {
        await taken(4);
        const booking = await saveDraft();
        expect((await decide(booking, "REJECTED")).http).toBe(200);
        expect(await read(booking)).toMatchObject({ status: "CANCELLED", adminReviewStatus: "REJECTED", draftExpiresAt: null });
      });

      it("the nightly clean-up removes it after its 72 hours, still undecided, and never one that holds beds", async () => {
        const parked = await saveDraft([CHILD]);
        await taken(3);
        const waiting = await saveDraft();
        const RUNTIME = ["NEXT_RUNTIME", "CRON_ENABLED", "NEXT_OTEL_FETCH_DISABLED"] as const;
        const priorRuntime = RUNTIME.map((name) => process.env[name]);
        Object.assign(process.env, { NEXT_RUNTIME: "nodejs", CRON_ENABLED: "true" });
        try {
          await (await import("@/instrumentation.node")).register();
        } finally {
          for (const [index, name] of RUNTIME.entries()) {
            if (priorRuntime[index] === undefined) delete process.env[name];
            else process.env[name] = priorRuntime[index];
          }
        }
        const cleanUp = cronJobs.get("0 4 * * *")!;
        const runs = { jobName: "draft-cleanup" };
        const earlierRuns = (await prisma.cronJobRun.findMany({ where: runs, select: { id: true } })).map((row) => row.id);
        await cleanUp();
        await expectWaitingWithoutBeds(waiting);
        await prisma.booking.update({ where: { id: waiting.id }, data: { draftExpiresAt: day("2026-06-30") } });
        await cleanUp();
        expect(await prisma.booking.findUnique({ where: { id: waiting.id } })).toBeNull();
        await expectParked(parked);
        await prisma.cronJobRun.deleteMany({ where: { ...runs, id: { notIn: earlierRuns } } });
      });

      it.each([["the payment", true], ["the draft", false]])("racing a payment for the last two beds, %s first: only one party gets them", async (_name, paymentFirst) => {
        await taken(2);
        const payer = await seed(SEPTEMBER, { status: "PAYMENT_PENDING", party: ["ADULT", "ADULT"] });
        const intent = await mintAndCapture(payer);
        capture(intent);
        const save = () => saveDraft();
        const settle = () => deliverSucceeded(intent);
        const booking = paymentFirst ? (await inOrder(settle, save))[1] : (await inOrder(save, settle))[0];
        await drainRecovery(payer);
        expect(await bedsHeld()).toBe(4);
        if (paymentFirst) {
          expect(await read(payer)).toMatchObject({ status: "PAID" });
          await expectWaitingWithoutBeds(booking);
          expect(stripe.refunds).toEqual([]);
        } else {
          await expectParked(booking);
          expect(await read(payer)).toMatchObject({ status: "CANCELLED" });
          expect(stripe.refunds).toEqual([{ paymentIntentId: intent, amountCents: PARTY_CENTS }]);
        }
      });
    });

    describe("an officer edits a draft whose review is open", () => {
      const NO_ROOM = { status: 400, message: NOT_ENOUGH_BEDS_FOR_EDIT_MESSAGE };
      /** Its only adult took themselves off while the lodge was full: two young people, no beds, waiting for an officer. */
      async function draftUnderReview(stay: Stay = SEPTEMBER): Promise<{ booking: Seeded; others: Seeded }> {
        const booking = await seed(stay, { status: "DRAFT", party: ["ADULT", "YOUTH", "YOUTH"] });
        const leaving = await adultHasAgreed(booking);
        const others = await taken(4, stay);
        expect((await takeSelfOff(booking, leaving)).http).toBe(200);
        expect(await read(booking)).toMatchObject({ status: "DRAFT", adminReviewStatus: "PENDING" });
        return { booking, others };
      }
      const takeOneOff = (booking: Seeded) => officerEdit(booking, { removeGuestIds: [booking.guests.find((guest) => guest.ageTier === "YOUTH")!.id] });
      const move = (booking: Seeded, [checkIn, checkOut]: Stay) => officerEdit(booking, { checkIn, checkOut });

      it("changing the price: refused while the lodge is full, with nothing changed, and parked once it is not", async () => {
        const { booking, others } = await draftUnderReview();
        const before = await read(booking);
        await expect(takeOneOff(booking)).rejects.toMatchObject(NO_ROOM);
        expect(await read(booking)).toEqual(before);
        expect(await prisma.bookingGuest.count({ where: { bookingId: booking.id } })).toBe(2);
        await free(others);
        await takeOneOff(booking);
        await expectParked(booking);
        expect(await read(booking)).toMatchObject({ finalPriceCents: GUEST_CENTS, draftExpiresAt: null });
      });

      it("changing the dates: refused into full nights, and parked on free ones though the old nights are full", async () => {
        const { booking } = await draftUnderReview(THIS_WEEK);
        await taken(4);
        const before = await read(booking);
        await expect(move(booking, SEPTEMBER)).rejects.toMatchObject(NO_ROOM);
        expect(await read(booking)).toEqual(before);
        await move(booking, FREE);
        await expectParked(booking);
      });

      it("never refuses one let in over capacity", async () => {
        const { booking } = await draftUnderReview();
        await prisma.booking.update({ where: { id: booking.id }, data: { capacityOverriddenAt: day("2026-06-30") } });
        await takeOneOff(booking);
        await expectParked(booking);
      });

      it("never refuses an edit that parks nothing", async () => {
        const booking = await seed(SEPTEMBER, { status: "DRAFT", party: ["ADULT", "YOUTH"] });
        await taken(4);
        await officerEdit(booking, { removeGuestIds: [booking.guests.find((guest) => guest.ageTier === "YOUTH")!.id] });
        expect(await read(booking)).toMatchObject({ status: "DRAFT", requiresAdminReview: false });
      });
    });
  });

  describe("the other edit doors leave a parked booking as it is", () => {
    it.each(HOLDS)("a date change and an added guest, %s", async (_name, hold, stay) => {
      await setHold(hold);
      const booking = await seed(stay);
      await removeAdult(booking);
      const parked = await read(booking);
      await expect(dates.modifyBookingDates({
        bookingId: booking.id, actor: { id: booking.ownerId, role: Role.USER }, ipAddress: "127.0.0.1",
        input: { checkIn: stay[0], checkOut: new Date(day(stay[1]).getTime() + 86_400_000).toISOString().slice(0, 10) },
      })).rejects.toMatchObject({ status: 400 });
      asOwner(booking);
      const added = await guestsRoute.POST(send("POST", { guests: [{ firstName: "Late", lastName: "Adult", ageTier: "ADULT", isMember: false }] }), params(booking));
      expect(added.status).toBe(400);
      expect(await read(booking)).toEqual(parked);
      expect(await holdsBeds(booking)).toBe(true);
    });
  });
});
