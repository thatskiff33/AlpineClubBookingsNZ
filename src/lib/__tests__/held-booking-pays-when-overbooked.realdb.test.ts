/**
 * ALP-1288 (`INV-LOCKOUT-042`, `INV-CAP-004`): a booking whose beds are already
 * its own pays, though somebody else was let in over capacity onto its nights
 * afterwards. One that holds none is refused, or its money goes back. Against
 * real PostgreSQL.
 *
 * What only a database can show: which bookings hold a bed is a database filter,
 * the count behind the check is a query over everyone else's nights, and an
 * officer releasing a hold meets a payment on the lodge's lock.
 *
 * The doors are real, and so are the ways in: the officer's Hold capacity and
 * Release, request approval, the waitlist's force-confirm and the whole-lodge
 * hold. Only Stripe, the session, the delivery policy (a harness is never the
 * club's live site) and the mail transport are doubles. Runs only against the
 * guarded, disposable realdb database, which also has this suite's own lodge of
 * four beds.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { PaymentRecoveryOperationStatus, Role, type BookingStatus, type Prisma, type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { PAYMENT_NO_BEDS_EARLIER_GOING_BACK_BODY } from "@/lib/payment-recovery-contract";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { inMemoryStripe } from "./support/in-memory-stripe";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, raiseRaceTransactionBudget, untilBlockedBy } from "./support/race-lock-waits";
import { raceSession } from "./support/race-session-double";
import { releaseOnDisconnect } from "./support/release-on-disconnect";
import { resetStripeRaceHooks } from "./support/stripe-race-double";

const { sendMail } = vi.hoisted(() => ({ sendMail: vi.fn() }));

// A page cache only a running server has.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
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
  getEmailTransporter: vi.fn(async () => ({ transporter: { sendMail }, modeLabel: "alp1288 fake transport" })),
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "hb1288";
const OFFICER = `${PREFIX}officer`;
const LODGE = `${PREFIX}lodge`;
const SEASON = `${PREFIX}season`;
const PERIOD = `${PREFIX}period`;
const BEDS = 4;
const GUEST_CENTS = 15_000;
/** Two guests, three nights: $300. */
const PARTY_CENTS = 2 * GUEST_CENTS;
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const CHECK_IN = day("2026-09-01");
const CHECK_OUT = day("2026-09-04");
const NIGHTS = ["2026-09-01", "2026-09-02", "2026-09-03"].map(day);
/** Before the frozen 1 July by more than any time a joiner is given. */
const LONG_AGO = day("2026-06-01");

let prisma: PrismaClient;
let status: typeof import("@/lib/booking-status");
let tokens: typeof import("@/lib/action-tokens");
let webhook: typeof import("@/lib/stripe-webhook-service");
let recovery: typeof import("@/lib/payment-recovery");
let requests: typeof import("@/lib/booking-request");
let cron: typeof import("@/lib/cron-confirm-pending");
let transfers: typeof import("@/lib/xero-inbound/invoice-paid-effects");
let groups: typeof import("@/lib/group-settlement");
let groupRelease: typeof import("@/lib/group-settlement-release");
let groupCleanUp: typeof import("@/lib/cron-group-settlement-reaper");
let payRoute: typeof import("@/app/api/payments/create-payment-intent/route");
let linkRoute: typeof import("@/app/api/pay/[token]/payment-intent/route");
let switchRoute: typeof import("@/app/api/payments/switch-to-internet-banking/route");
let chargeRoute: typeof import("@/app/api/payments/charge-saved-method/route");
let markPaidRoute: typeof import("@/app/api/admin/bookings/[id]/mark-paid/route");
let confirmRoute: typeof import("@/app/api/admin/bookings/[id]/confirm-pending-guests/route");
let holdRoute: typeof import("@/app/api/admin/bookings/[id]/capacity-hold/route");
let wholeLodgeRoute: typeof import("@/app/api/admin/bookings/[id]/exclusive-hold/route");
let forceConfirmRoute: typeof import("@/app/api/admin/bookings/[id]/force-confirm/route");
let reviewRoute: typeof import("@/app/api/admin/bookings/[id]/review/route");
let role: SuiteEnvironmentRoleDeclaration | undefined;
let rowHolder: PrismaClient;
let observer: PrismaClient;
let restoreBudget: (() => void) | undefined;
let priorModules: { xeroIntegration: boolean; internetBankingPayments: boolean } | null | undefined;
let priorBankSettings: { holdBedSlots: boolean } | null | undefined;

const stripe = inMemoryStripe(PREFIX);

async function clean(): Promise<void> {
  const bookings = await prisma.booking.findMany({ where: { lodgeId: LODGE }, select: { id: true } });
  const ids = bookings.map((row) => row.id);
  const bookingId = { in: ids };
  const people = await prisma.member.findMany({ where: { email: { startsWith: PREFIX } }, select: { id: true } });
  const memberId = { in: people.map((row) => row.id) };
  const payments = await prisma.payment.findMany({ where: { bookingId }, select: { id: true } });
  const paymentId = { in: payments.map((row) => row.id) };
  const localId = { in: [...ids, ...payments.map((row) => row.id)] };
  await prisma.groupBookingSettlement.deleteMany({ where: { groupBooking: { organiserBookingId: bookingId } } });
  await prisma.groupBooking.deleteMany({ where: { organiserBookingId: bookingId } });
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
  await prisma.memberCredit.deleteMany({ where: { memberId } });
  await prisma.bedAllocation.deleteMany({ where: { bookingId } });
  await prisma.paymentRefund.deleteMany({ where: { paymentId } });
  await prisma.payment.updateMany({ where: { bookingId }, data: { settledByTransactionId: null } });
  await prisma.paymentTransaction.deleteMany({ where: { paymentId } });
  await prisma.payment.deleteMany({ where: { bookingId } });
  await prisma.bookingGuestNightAdjustment.deleteMany({ where: { bookingId } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId } });
  await prisma.bookingRequest.deleteMany({ where: { lodgeId: LODGE } });
  await prisma.booking.updateMany({ where: { id: bookingId }, data: { parentBookingId: null } });
  await prisma.booking.deleteMany({ where: { id: bookingId } });
  await prisma.hutLeaderAssignment.deleteMany({ where: { lodgeId: LODGE } });
  await prisma.lodgeBed.deleteMany({ where: { room: { lodgeId: LODGE } } });
  await prisma.lodgeRoom.deleteMany({ where: { lodgeId: LODGE } });
  await prisma.member.deleteMany({ where: { id: memberId, NOT: { id: OFFICER } } });
}

/** An unpaid booking of adults who are not members, $150 each. */
async function seed(at: BookingStatus, guests = 2, data: Partial<Prisma.BookingUncheckedCreateInput> = {}) {
  const owner = await prisma.member.create({ data: {
    email: `${PREFIX}${randomUUID()}@example.invalid`, passwordHash: "not-a-password", firstName: "Held", lastName: "Owner", ageTier: "ADULT", role: Role.USER, canLogin: true,
  } });
  await prisma.memberAccessRole.create({ data: { memberId: owner.id, role: "USER" } });
  const booking = await prisma.booking.create({ data: {
    memberId: owner.id, lodgeId: LODGE, checkIn: CHECK_IN, checkOut: CHECK_OUT, status: at, hasNonMembers: true,
    totalPriceCents: GUEST_CENTS * guests, finalPriceCents: GUEST_CENTS * guests, ...data,
    guests: { create: Array.from({ length: guests }, (_, index) => ({
      firstName: "Grown", lastName: `Guest${index}`, ageTier: "ADULT" as const, isMember: false,
      stayStart: CHECK_IN, stayEnd: CHECK_OUT, priceCents: GUEST_CENTS,
      nights: { create: NIGHTS.map((stayDate) => ({ stayDate, priceCents: GUEST_CENTS / 3, priceSource: "SOLD" as const })) },
    })) },
  } });
  return { id: booking.id, ownerId: owner.id };
}
type Seeded = Awaited<ReturnType<typeof seed>>;

const asOwner = (booking: Seeded) => { raceSession.current = { user: { id: booking.ownerId, role: "USER", accessRoles: [{ role: "USER" }], canLogin: true } }; };
const asOfficer = () => { raceSession.current = { user: { id: OFFICER, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } }; };

/** An address of its own per request: the rate limiter counts across runs on one database. */
const send = (method: string, body: unknown) =>
  new NextRequest("http://localhost/api", { method, headers: { "content-type": "application/json", "x-forwarded-for": `2001:db8:${randomUUID().slice(9, 23).replaceAll("-", ":")}::1` }, body: JSON.stringify(body) });
const params = (booking: Seeded) => ({ params: Promise.resolve({ id: booking.id }) });
const answer = async (response: Response) => ({ http: response.status, body: (await response.json()) as Record<string, unknown> });
type Answer = Awaited<ReturnType<typeof answer>>;
/** The answer, when anything but 200 means the case was not set up. */
async function accepted(response: Promise<Response>): Promise<Answer> {
  const given = await answer(await response);
  expect(given.http, JSON.stringify(given.body)).toBe(200);
  return given;
}

/** The officer's Hold capacity. */
const holdBeds = (booking: Seeded, body = {}) => { asOfficer(); return accepted(holdRoute.POST(send("POST", body), params(booking))); };
/** The officer's Release. */
const releaseHold = async (booking: Seeded) => { asOfficer(); return answer(await holdRoute.DELETE(send("DELETE", {}), params(booking))); };

/** An officer gives all four beds to another party, over capacity if any are taken. */
async function overbook(how: "beds" | "whole lodge" = "beds"): Promise<Seeded> {
  const other = await seed("PAYMENT_PENDING", BEDS);
  await holdBeds(other, { allowOverbook: true });
  if (how === "whole lodge") await accepted(wholeLodgeRoute.POST(send("POST", { hold: true }), params(other)));
  return other;
}

/** Why the two-guest booking under test has a right to its beds, or has none. */
type Beds = "an officer's hold" | "an approved request" | "an over-capacity stamp" | "none";
async function party(beds: Beds, data: Partial<Prisma.BookingUncheckedCreateInput> = {}): Promise<Seeded> {
  if (beds === "an approved request") return approvedRequest(data);
  if (beds === "an over-capacity stamp") {
    // The lodge is full first; then the officer lets them off the waitlist anyway.
    await overbook();
    const booking = await seed("WAITLISTED", 2, data);
    asOfficer();
    await accepted(forceConfirmRoute.POST(send("POST", { allowOverbook: true, notifyMember: false }), params(booking)));
    return booking;
  }
  const booking = await seed("PAYMENT_PENDING", 2, data);
  if (beds === "an officer's hold") await holdBeds(booking);
  return booking;
}

/** A priced request for two, approved by the officer and not paid for. */
async function approvedRequest(data: Partial<Prisma.BookingUncheckedCreateInput>): Promise<Seeded> {
  const requestId = `${PREFIX}${randomUUID()}`;
  await prisma.bookingRequest.create({ data: {
    id: requestId, type: "GENERAL", status: "PRICED", lodgeId: LODGE, version: 1, contactFirstName: "Request", contactLastName: "Proof",
    contactEmail: `${requestId}@example.invalid`, checkIn: CHECK_IN, checkOut: CHECK_OUT, priceCents: PARTY_CENTS, pricedByMemberId: OFFICER,
    guests: [{ firstName: "Jon", lastName: "One", ageTier: "ADULT" }, { firstName: "Ann", lastName: "Two", ageTier: "ADULT" }],
  } });
  await requests.approveBookingRequest({ requestId, adminMemberId: OFFICER });
  const { convertedBookingId } = await prisma.bookingRequest.findUniqueOrThrow({ where: { id: requestId } });
  const booking = await prisma.booking.update({ where: { id: convertedBookingId! }, data });
  return { id: booking.id, ownerId: booking.memberId! };
}

/** A `/pay` link in the payer's inbox, and what opening it to pay by card answers. */
async function sendLink(booking: Seeded): Promise<() => Promise<Answer>> {
  const { token, tokenHash } = tokens.issueActionToken();
  await prisma.paymentLink.create({ data: { bookingId: booking.id, tokenHash, expiresAt: day("2027-01-01") } });
  return async () => answer(await linkRoute.POST(send("POST", {}), { params: Promise.resolve({ token }) }));
}
const payByLink = async (booking: Seeded) => (await sendLink(booking))();
/** A card payment started while the lodge still has room, so only its arrival meets a full one. */
async function startCardPayment(booking: Seeded): Promise<string> {
  const minted = await payByLink(booking);
  expect(minted.http, JSON.stringify(minted.body)).toBe(200);
  return minted.body.paymentIntentId as string;
}
/** Stripe says it went through, and the recovery worker does whatever that leaves it. */
async function cardPaymentArrives(booking: Seeded, intent: string): Promise<void> {
  await webhook.processStripeWebhookEvent(stripe.succeededEvent(intent));
  for (let pass = 0; pass < 6; pass += 1) {
    const open = await prisma.paymentRecoveryOperation.findMany({
      where: { bookingId: booking.id, status: { in: [PaymentRecoveryOperationStatus.PENDING, PaymentRecoveryOperationStatus.FAILED] } }, select: { id: true },
    });
    if (open.length === 0) return;
    for (const row of open) await recovery.runPaymentRecoveryOperationNow(row.id, CLUB_FORMAT_TEST);
  }
  throw new Error("recovery did not settle in six passes");
}

/** The booking's payment row, whether or not its way in already made one. */
const paymentRow = (booking: Seeded, data: Omit<Prisma.PaymentUncheckedCreateInput, "bookingId" | "amountCents">) => {
  const row = { amountCents: PARTY_CENTS, ...data };
  return prisma.payment.upsert({ where: { bookingId: booking.id }, create: { bookingId: booking.id, ...row }, update: row });
};
/** Waiting for a bank transfer; `invoiced` in Xero, or for an officer to record by hand. */
const bankPayment = (booking: Seeded, invoiced: boolean) => {
  const invoice = invoiced ? `inv-${booking.id}` : null;
  return paymentRow(booking, { source: "INTERNET_BANKING", status: "PENDING", reference: `R${booking.id.slice(-6)}`, xeroInvoiceId: invoice, xeroInvoiceNumber: invoice });
};
/** Xero says the $300 bank transfer arrived. */
async function transferArrives(booking: Seeded, paymentId: string): Promise<void> {
  const invoice = `inv-${booking.id}`;
  await transfers.syncInternetBankingPaymentsForPaidInvoice(
    { invoiceID: invoice, invoiceNumber: invoice, status: "PAID", amountPaid: PARTY_CENTS / 100, payments: [{ paymentID: `x${booking.id}`, amount: PARTY_CENTS / 100 }] } as never,
    [paymentId], CLUB_FORMAT_TEST,
  );
}
const recordAsPaid = async (booking: Seeded) => {
  asOfficer();
  return answer(await markPaidRoute.POST(send("POST", { direction: "paid", confirmed: true, notifyMember: false, expectedAmountCents: PARTY_CENTS }), params(booking)));
};
const savedCard = (booking: Seeded) => paymentRow(booking, {
  status: "PENDING", stripeCustomerId: `cus_${PREFIX}`, stripePaymentMethodId: `pm_${PREFIX}`, stripeSetupIntentId: `seti_${booking.id}`,
});

const codeOf = (organiser: Seeded) => organiser.id.slice(-8).toUpperCase();
/** A paid organiser who has said they will pay for the others. */
async function organiserPays(): Promise<Seeded> {
  const organiser = await seed("PAID", 1);
  await prisma.groupBooking.create({ data: { id: `${PREFIX}${organiser.id}`, organiserBookingId: organiser.id, organiserMemberId: organiser.ownerId, joinCode: codeOf(organiser), paymentMode: "ORGANISER_PAYS" } });
  return organiser;
}
const joinerOf = (organiser: Seeded) => ({ parentBookingId: organiser.id, organiserSettled: true });
const settleGroup = (organiser: Seeded) => groups.createGroupSettlementIntent(codeOf(organiser), organiser.ownerId);

const read = (booking: Seeded) => prisma.booking.findUniqueOrThrow({ where: { id: booking.id }, include: { payment: true } });
/** Where the booking ends, and what was given back for it. */
async function ends(booking: Seeded) {
  const credit = await prisma.memberCredit.aggregate({ where: { memberId: booking.ownerId }, _sum: { amountCents: true } });
  return { status: (await read(booking)).status, refunds: stripe.refunds.map((refund) => refund.amountCents), creditCents: credit._sum.amountCents ?? 0 };
}
const PAID = { status: "PAID", refunds: [], creditCents: 0 };
const UNTOUCHED = { status: "PAYMENT_PENDING", refunds: [], creditCents: 0 };
const CARD_REFUNDED = { status: "CANCELLED", refunds: [PARTY_CENTS], creditCents: 0 };
const TRANSFER_CREDITED = { status: "CANCELLED", refunds: [], creditCents: PARTY_CENTS };
const holdsBeds = async (booking: Seeded) =>
  (await prisma.booking.count({ where: { AND: [{ id: booking.id }, status.capacityHoldingBookingFilter()] } })) === 1;
const releaseAudits = (booking: Seeded) => prisma.auditLog.count({ where: { entityId: booking.id, action: "booking.admin_capacity_hold.released" } });
const cancelEvents = (booking: Seeded) => prisma.bookingEvent.count({ where: { bookingId: booking.id, type: "CANCELLED" } });

/**
 * Two writers in a fixed order. A third connection holds the booking's row,
 * which stops no plain read: the first queues for the row holding its own locks,
 * the second then queues behind the row or behind those locks, and both are let
 * go. "Record as paid" locks the row before it reads the hold, so the row alone
 * orders it. The other three need the release's lodge lock: without it, "release
 * first" fails for a card payment and a group settle, and "payment first" for a
 * bank transfer (its "release first" now and then too).
 */
async function writeInOrder<First, Second>(booking: Seeded, first: () => Promise<First>, second: () => Promise<Second>): Promise<[First, Second]> {
  restoreBudget = raiseRaceTransactionBudget(prisma);
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let holding!: (pid: number) => void;
  const held = new Promise<number>((resolve) => { holding = resolve; });
  const holder = rowHolder.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Booking" WHERE "id" = ${booking.id} FOR UPDATE`;
    holding(await backendPid(tx));
    await released;
  }, { maxWait: 10_000, timeout: 30_000 });
  const holderPid = await Promise.race([held, holder.then(() => { throw new Error("the row was never held"); })]);
  const running: Array<Promise<unknown>> = [];
  try {
    running.push(first());
    const [firstPid] = await untilBlockedBy(observer, [holderPid]);
    running.push(second());
    await untilBlockedBy(observer, [holderPid, firstPid!], 2);
  } finally {
    release();
    await holder;
    await Promise.allSettled(running);
  }
  return (await Promise.all(running)) as [First, Second];
}

(RUN ? describe : describe.skip)("ALP-1288 a booking that holds its beds pays though others were overbooked, real PostgreSQL", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "ALP-1288 held booking pays");
    process.env.DATABASE_URL = RACE_DB_URL;
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    ({ prisma } = await import("@/lib/prisma"));
    status = await import("@/lib/booking-status");
    tokens = await import("@/lib/action-tokens");
    webhook = await import("@/lib/stripe-webhook-service");
    recovery = await import("@/lib/payment-recovery");
    requests = await import("@/lib/booking-request");
    cron = await import("@/lib/cron-confirm-pending");
    transfers = await import("@/lib/xero-inbound/invoice-paid-effects");
    groups = await import("@/lib/group-settlement");
    groupRelease = await import("@/lib/group-settlement-release");
    groupCleanUp = await import("@/lib/cron-group-settlement-reaper");
    payRoute = await import("@/app/api/payments/create-payment-intent/route");
    linkRoute = await import("@/app/api/pay/[token]/payment-intent/route");
    switchRoute = await import("@/app/api/payments/switch-to-internet-banking/route");
    chargeRoute = await import("@/app/api/payments/charge-saved-method/route");
    markPaidRoute = await import("@/app/api/admin/bookings/[id]/mark-paid/route");
    confirmRoute = await import("@/app/api/admin/bookings/[id]/confirm-pending-guests/route");
    holdRoute = await import("@/app/api/admin/bookings/[id]/capacity-hold/route");
    wholeLodgeRoute = await import("@/app/api/admin/bookings/[id]/exclusive-hold/route");
    forceConfirmRoute = await import("@/app/api/admin/bookings/[id]/force-confirm/route");
    reviewRoute = await import("@/app/api/admin/bookings/[id]/review/route");

    const [{ PrismaClient: SeparateClient }, { createPrismaPgAdapter }] = await Promise.all([import("@prisma/client"), import("@/lib/prisma-adapter")]);
    const separateClient = (name: string) => {
      const url = new URL(RACE_DB_URL);
      url.searchParams.set("connection_limit", "1");
      url.searchParams.set("application_name", `${PREFIX}-${name}`);
      return releaseOnDisconnect(new SeparateClient<Prisma.PrismaClientOptions>({ adapter: createPrismaPgAdapter(url.toString()) }));
    };
    rowHolder = separateClient("row-holder");
    observer = separateClient("observer");
    await Promise.all([rowHolder.$connect(), observer.$connect()]);

    await clean();
    await prisma.member.upsert({ where: { id: OFFICER }, create: {
      id: OFFICER, email: `${OFFICER}@example.invalid`, passwordHash: "not-a-password", firstName: "Capacity", lastName: "Officer", ageTier: "ADULT", role: Role.ADMIN, canLogin: true,
    }, update: {} });
    await prisma.memberAccessRole.upsert({ where: { memberId_role: { memberId: OFFICER, role: "ADMIN" } }, create: { memberId: OFFICER, role: "ADMIN" }, update: {} });
    await prisma.lodge.upsert({ where: { id: LODGE }, create: { id: LODGE, name: "Held booking proof", slug: LODGE }, update: { active: true } });
    await prisma.lodgeSettings.upsert({ where: { id: LODGE }, create: { id: LODGE, lodgeId: LODGE, capacity: BEDS }, update: { capacity: BEDS } });
    const period = { name: "Held booking proof", startDate: day("2026-06-01"), endDate: day("2026-10-31"), lodgeId: LODGE, nonMemberHoldEnabled: false, nonMemberHoldDays: 7, cancellationRules: [] };
    await prisma.bookingPeriod.upsert({ where: { id: PERIOD }, create: { id: PERIOD, ...period }, update: period });
    await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON } });
    await prisma.season.deleteMany({ where: { id: SEASON } });
    const types = await prisma.membershipType.findMany({ select: { id: true } });
    await prisma.season.create({ data: {
      id: SEASON, lodgeId: LODGE, name: "Held booking proof", type: "WINTER", startDate: day("2026-06-01"), endDate: day("2026-10-31"), active: true,
      membershipTypeRates: { create: types.map(({ id }) => ({ membershipTypeId: id, ageTier: null, pricePerNightCents: GUEST_CENTS / 3 })) },
    } });
    priorModules = await prisma.clubModuleSettings.findUnique({ where: { id: "default" }, select: { xeroIntegration: true, internetBankingPayments: true } });
    const modules = { xeroIntegration: true, internetBankingPayments: true };
    await prisma.clubModuleSettings.upsert({ where: { id: "default" }, create: { id: "default", ...modules }, update: modules, select: { id: true } });
    // The club holds beds for a bank transfer, so switching to one asks for them.
    priorBankSettings = await prisma.internetBankingPaymentSettings.findUnique({ where: { id: "default" }, select: { holdBedSlots: true } });
    await prisma.internetBankingPaymentSettings.upsert({ where: { id: "default" }, create: { id: "default", holdBedSlots: true }, update: { holdBedSlots: true } });
  }, 120_000);

  beforeEach(async () => {
    sendMail.mockReset().mockResolvedValue({ messageId: `${PREFIX}-message` });
    stripe.install();
    await clean();
    await prisma.lodgeSettings.update({ where: { id: LODGE }, data: { capacity: BEDS } });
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
      if (priorBankSettings) await prisma.internetBankingPaymentSettings.update({ where: { id: "default" }, data: priorBankSettings });
      else if (priorBankSettings === null) await prisma.internetBankingPaymentSettings.deleteMany({ where: { id: "default" } });
      await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON } });
      await prisma.season.deleteMany({ where: { id: SEASON } });
      await prisma.bookingPeriod.deleteMany({ where: { id: PERIOD } });
      await prisma.lodgeSettings.deleteMany({ where: { id: LODGE } });
      await prisma.lodge.deleteMany({ where: { id: LODGE } });
      await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER } });
      await prisma.member.deleteMany({ where: { id: OFFICER } });
      await Promise.all([rowHolder?.$disconnect(), observer?.$disconnect()]);
    } finally {
      role?.restore();
    }
  });

  describe.each<Beds>(["an officer's hold", "an approved request", "an over-capacity stamp", "none"])("its beds: %s", (beds) => {
    const keeps = beds !== "none";
    const isRequest = beds === "an approved request";

    it.each(["beds", "whole lodge"] as const)("the payment link, after the %s went to someone else", async (how) => {
      const booking = await party(beds);
      await overbook(how);
      const link = await payByLink(booking);
      expect(link.http).toBe(keeps ? 200 : 409);
      if (!keeps) expect(link.body.error).toMatch(/^Not enough beds remain available/);
      expect(stripe.intents.size).toBe(keeps ? 1 : 0);
    });

    it("a card payment arriving, told twice", async () => {
      const booking = await party(beds);
      const intent = await startCardPayment(booking);
      await overbook();
      stripe.capture(intent);
      await cardPaymentArrives(booking, intent);
      expect(await ends(booking)).toEqual(keeps ? PAID : CARD_REFUNDED);
      await cardPaymentArrives(booking, intent);
      expect(await ends(booking)).toEqual(keeps ? PAID : CARD_REFUNDED);
      expect(await cancelEvents(booking)).toBe(keeps ? 0 : 1);
    });

    it("an officer recording it as paid", async () => {
      const booking = await party(beds);
      await bankPayment(booking, false);
      await overbook();
      const before = (await read(booking)).status;
      const recorded = await recordAsPaid(booking);
      expect(recorded.http, JSON.stringify(recorded.body)).toBe(keeps ? 200 : 409);
      expect(await ends(booking)).toEqual(keeps ? PAID : { ...UNTOUCHED, status: before });
    });

    // Approved requests pay by link, never through these.
    if (!isRequest) {
      it("the pay step spending account credit", async () => {
        const booking = await party(beds, { creditElectionCents: PARTY_CENTS });
        await prisma.memberCredit.create({ data: { memberId: booking.ownerId, amountCents: PARTY_CENTS, type: "ADMIN_ADJUSTMENT", description: "Credit for the proof" } });
        await overbook();
        asOwner(booking);
        const paid = await answer(await payRoute.POST(send("POST", { bookingId: booking.id })));
        expect(paid.http, JSON.stringify(paid.body)).toBe(keeps ? 200 : 409);
        expect(await ends(booking)).toEqual(keeps ? PAID : { ...UNTOUCHED, creditCents: PARTY_CENTS });
      });

      it("a switch to bank transfer that holds beds", async () => {
        const booking = await party(beds);
        await overbook();
        asOwner(booking);
        const switched = await answer(await switchRoute.POST(send("POST", { bookingId: booking.id })));
        expect(switched.http, JSON.stringify(switched.body)).toBe(keeps ? 200 : 409);
        expect(await read(booking)).toMatchObject(keeps ? { payment: { source: "INTERNET_BANKING" } } : { payment: null });
      });

      it("a bank transfer arriving", async () => {
        const booking = await party(beds);
        const { id } = await bankPayment(booking, true);
        await overbook();
        await transferArrives(booking, id);
        expect(await ends(booking)).toEqual(keeps ? PAID : TRANSFER_CREDITED);
      });

      it("the organiser paying for the group", async () => {
        const organiser = await organiserPays();
        const joiner = await party(beds, joinerOf(organiser));
        await overbook();
        if (keeps) await expect(settleGroup(organiser)).resolves.toMatchObject({ outcome: "ready" });
        else await expect(settleGroup(organiser)).rejects.toMatchObject({ status: 409 });
        expect((await read(joiner)).status).toBe(keeps ? "CONFIRMED" : "PAYMENT_PENDING");
      });
    }
  });

  /**
   * ALP-1378. A card payment is only offered to a booking the lodge still has
   * beds for: the first time, when one already started is opened again, and when
   * an earlier one was refunded.
   */
  describe("offering a card payment once the last beds have gone", () => {
    type Open = () => Promise<Answer>;
    /** The member's own pay step. */
    const payStep = async (booking: Seeded): Promise<Open> => async () => {
      asOwner(booking);
      return answer(await payRoute.POST(send("POST", { bookingId: booking.id })));
    };
    const DOORS: Record<string, { openedBy: (booking: Seeded) => Promise<Open>; refusal: RegExp; beds: Beds[] }> = {
      "the payment link": { openedBy: sendLink, refusal: /^Not enough beds remain available/, beds: ["an officer's hold", "an approved request", "an over-capacity stamp"] },
      // An approved request is paid by link, never here.
      "the pay step": { openedBy: payStep, refusal: /^There aren't enough beds for your dates/, beds: ["an officer's hold", "an over-capacity stamp"] },
    };
    const only = (intentId: string) => {
      expect([...stripe.intents.keys()]).toEqual([intentId]);
      return stripe.intents.get(intentId)!;
    };
    /** Started, and not finished. */
    async function started(open: Open): Promise<string> {
      const first = await open();
      expect(first.http, JSON.stringify(first.body)).toBe(200);
      return first.body.paymentIntentId as string;
    }
    /** The payment went through, and was then given back while the booking stayed unpaid. */
    async function refunded(booking: Seeded, open: Open): Promise<string> {
      const intent = await started(open);
      stripe.capture(intent);
      await prisma.paymentTransaction.update({ where: { stripePaymentIntentId: intent }, data: { status: "REFUNDED" } });
      await paymentRow(booking, { status: "REFUNDED", stripePaymentIntentId: intent });
      return intent;
    }

    describe.each(Object.keys(DOORS))("%s", (name) => {
      const { openedBy, refusal, beds } = DOORS[name]!;
      const refuses = (given: Answer) => {
        expect(given).toMatchObject({ http: 409, body: { error: expect.stringMatching(refusal) } });
        expect(given.body).not.toHaveProperty("clientSecret");
        expect(given.body).not.toHaveProperty("paymentIntentId");
      };

      it("a first payment is refused, and offered once beds are free", async () => {
        const booking = await party("none");
        const open = await openedBy(booking);
        const other = await overbook();
        refuses(await open());
        expect(stripe.intents.size).toBe(0);
        expect(await read(booking)).toMatchObject({ status: "PAYMENT_PENDING", payment: null });
        expect((await releaseHold(other)).http).toBe(200);
        only(await started(open));
      });

      it("one already started is refused and left as it is, and the same one is offered once beds are free", async () => {
        const booking = await party("none");
        const open = await openedBy(booking);
        const intent = await started(open);
        const before = await read(booking);
        const other = await overbook();
        refuses(await open());
        expect(only(intent).status).toBe("requires_payment_method");
        expect(await read(booking)).toEqual(before);
        expect((await releaseHold(other)).http).toBe(200);
        expect(await started(open)).toBe(intent);
        only(intent);
      });

      it("a page left open can still pay after the refusal, and the money goes back as before", async () => {
        const booking = await party("none");
        const open = await openedBy(booking);
        const intent = await started(open);
        await overbook();
        refuses(await open());
        stripe.capture(intent);
        await cardPaymentArrives(booking, intent);
        expect(await ends(booking)).toEqual(CARD_REFUNDED);
      });

      it("a started payment at an old price is retired by the refusal, and once paid is said to be going back", async () => {
        const booking = await party("none");
        const open = await openedBy(booking);
        const intent = await started(open);
        await prisma.booking.update({ where: { id: booking.id }, data: { finalPriceCents: PARTY_CENTS - 10_000 } });
        await overbook();
        const first = await open();
        refuses(first);
        expect(first.body.error).not.toMatch(/returned to your card/);
        const retired = { where: { paymentIntentId: intent, type: "CANCEL_PAYMENT_INTENT" } } as const;
        expect(await prisma.paymentRecoveryOperation.count(retired)).toBe(1);
        // Paid from a page still open, before that cancellation ran.
        stripe.capture(intent);
        const second = await open();
        expect(second).toMatchObject({ http: 409, body: PAYMENT_NO_BEDS_EARLIER_GOING_BACK_BODY });
        expect(second.body).not.toHaveProperty("clientSecret");
        only(intent);
        expect((await read(booking)).status).toBe("PAYMENT_PENDING");
      });

      it("paying again after a refund is refused without a second payment", async () => {
        const booking = await party("none");
        const open = await openedBy(booking);
        const intent = await refunded(booking, open);
        await overbook();
        refuses(await open());
        only(intent);
      });

      it("one the bank is still processing is handed back, not refused", async () => {
        const booking = await party("none");
        const open = await openedBy(booking);
        const intent = await started(open);
        stripe.intents.get(intent)!.status = "processing";
        await overbook();
        expect(await started(open)).toBe(intent);
      });

      it.each(beds)("a booking with a right to its beds still pays: %s", async (right) => {
        const booking = await party(right);
        const open = await openedBy(booking);
        await overbook();
        const intent = await started(open);
        expect(await started(open)).toBe(intent);
        only(intent);
        await refunded(booking, open);
        const again = await started(open);
        expect(again).not.toBe(intent);
        stripe.capture(again);
        await cardPaymentArrives(booking, again);
        expect((await read(booking)).status).toBe("PAID");
      });
    });
  });

  describe("an approved request on a lodge overbooked since", () => {
    const pastDeadline = { nonMemberHoldUntil: day("2026-06-30") };

    it("is not cancelled at its deadline: the officers are told, and it can still pay", async () => {
      const booking = await party("an approved request", pastDeadline);
      await overbook();
      await cron.confirmPendingBookings();
      const kept = await read(booking);
      expect(kept.status).toBe("PENDING");
      expect(kept.nonMemberHoldUntil!.getTime()).toBeGreaterThan(pastDeadline.nonMemberHoldUntil.getTime());
      expect(await prisma.emailLog.count({ where: { to: { startsWith: OFFICER }, templateName: "admin-booking-request-hold-expired" } })).toBeGreaterThan(0);
      expect((await payByLink(booking)).http).toBe(200);
    });

    it("has its saved card charged at its deadline", async () => {
      stripe.allowSavedCards();
      const booking = await party("an approved request", pastDeadline);
      await savedCard(booking);
      await overbook();
      await cron.confirmPendingBookings();
      expect(await ends(booking)).toEqual(PAID);
    });

    /** The officer lowers the lodge to so many beds; the next case starts from four again. */
    const cutCapacityTo = (capacity: number) => prisma.lodgeSettings.update({ where: { id: LODGE }, data: { capacity } });

    it.each([
      ["and nobody was overbooked", async () => { await holdBeds(await seed("PAYMENT_PENDING", 2)); }],
      ["and somebody was overbooked as well", async () => { await holdBeds(await seed("PAYMENT_PENDING", 2)); await overbook(); }],
    ])("is still cancelled, its card not charged, when the lodge's capacity was cut (INV-ADDPAY-007) %s", async (_who, others) => {
      stripe.allowSavedCards();
      const booking = await party("an approved request", pastDeadline);
      await savedCard(booking);
      await others();
      await cutCapacityTo(3);
      await cron.confirmPendingBookings();
      expect((await read(booking)).status).toBe("CANCELLED");
      expect(stripe.charges).toBe(0);
    });

    it("is not cancelled because a hut leader was given a bed on a full lodge", async () => {
      const booking = await party("an approved request", pastDeadline);
      const other = await seed("PAYMENT_PENDING", 2);
      await holdBeds(other);
      const bed = await prisma.lodgeBed.create({ data: { name: "Hut leader's", bedType: "SINGLE", sortOrder: 0, room: { create: { lodgeId: LODGE, name: "Hut leader's room" } } } });
      await prisma.hutLeaderAssignment.create({ data: { memberId: other.ownerId, lodgeId: LODGE, startDate: CHECK_IN, endDate: CHECK_OUT, bedId: bed.id } });
      expect((await payByLink(await seed("PAYMENT_PENDING", 1))).http).toBe(409);
      await cron.confirmPendingBookings();
      expect((await read(booking)).status).toBe("PENDING");
    });

    it("can pay before its deadline although the capacity was cut", async () => {
      const booking = await party("an approved request");
      await cutCapacityTo(1);
      expect((await payByLink(booking)).http).toBe(200);
    });

    it("while an ordinary pending booking, which holds no beds, is cancelled at its deadline", async () => {
      const booking = await seed("PENDING", 2, pastDeadline);
      await overbook();
      await cron.confirmPendingBookings();
      expect((await read(booking)).status).toBe("CANCELLED");
    });

    it("has its saved card charged when an officer presses Charge, and not one with no beds", async () => {
      stripe.allowSavedCards();
      const [request, ordinary] = [await party("an approved request"), await seed("PENDING")];
      await savedCard(request);
      await savedCard(ordinary);
      await overbook();
      asOfficer();
      const charge = async (booking: Seeded) => (await chargeRoute.POST(send("POST", { bookingId: booking.id }))).status;
      expect([await charge(request), await charge(ordinary)]).toEqual([200, 409]);
      expect((await read(request)).status).toBe("PAID");
      expect((await read(ordinary)).status).toBe("PENDING");
      expect(stripe.charges).toBe(1);
    });

    it.each(["beds", "whole lodge"] as const)("is confirmed without an overbooking question or stamp, after the %s went to someone else", async (how) => {
      const free = { totalPriceCents: 0, finalPriceCents: 0 };
      const [request, ordinary] = [await party("an approved request", free), await seed("PENDING", 2, { ...free, nonMemberHoldUntil: day("2026-08-25") })];
      await overbook(how);
      asOfficer();
      const confirm = async (booking: Seeded) => answer(await confirmRoute.POST(send("POST", { notifyMember: false }), params(booking)));
      expect(await confirm(request)).toMatchObject({ http: 200, body: { status: "PAID" } });
      expect(await read(request)).toMatchObject({ status: "PAID", capacityOverriddenAt: null });
      expect(await confirm(ordinary)).toMatchObject({ http: 409, body: { error: how === "beds" ? "CAPACITY_EXCEEDED" : "WHOLE_LODGE_HOLD_BLOCKED" } });
    });
  });

  it("what the officer's approval promises is true: the held booking can pay", async () => {
    const booking = await party("an officer's hold");
    await prisma.booking.update({ where: { id: booking.id }, data: { status: "AWAITING_REVIEW", requiresAdminReview: true, adminReviewStatus: "PENDING" } });
    await overbook();
    asOfficer();
    const { body } = await accepted(reviewRoute.PATCH(send("PATCH", { status: "APPROVED", adminNotes: "Looked at it.", notifyMember: false }), params(booking)));
    expect(body).not.toHaveProperty("bedsNotGivenBack");
    expect(await holdsBeds(booking)).toBe(true);
    expect((await payByLink(booking)).http).toBe(200);
  });

  /**
   * Lane proof 1. Whichever commits first decides: the release is refused, or it
   * is given and the booking is never then paid on that hold.
   */
  describe("an officer releases the hold as the money arrives", () => {
    type Door = { ready: (joinTo: Seeded) => Promise<{ booking: Seeded; pays: () => Promise<unknown> }>; paid: object; released: object };
    const DOORS: Record<string, Door> = {
      "a card payment": {
        async ready() {
          const booking = await party("an officer's hold");
          const intent = await startCardPayment(booking);
          stripe.capture(intent);
          return { booking, pays: () => cardPaymentArrives(booking, intent) };
        },
        paid: PAID, released: CARD_REFUNDED,
      },
      "a bank transfer": {
        async ready() {
          const booking = await party("an officer's hold");
          const { id } = await bankPayment(booking, true);
          return { booking, pays: () => transferArrives(booking, id) };
        },
        paid: PAID, released: TRANSFER_CREDITED,
      },
      "an officer recording it as paid": {
        async ready() {
          const booking = await party("an officer's hold");
          await bankPayment(booking, false);
          return { booking, pays: () => recordAsPaid(booking) };
        },
        // The officer still has the money in hand: refused, and nothing recorded.
        paid: PAID, released: UNTOUCHED,
      },
      "the organiser paying for the group": {
        async ready(organiser) {
          const booking = await party("an officer's hold", joinerOf(organiser));
          return { booking, pays: () => settleGroup(organiser).catch((error: { status?: number }) => ({ refused: error.status })) };
        },
        paid: { ...PAID, status: "CONFIRMED" }, released: UNTOUCHED,
      },
    };

    describe.each(Object.keys(DOORS))("%s", (name) => {
      const door = DOORS[name]!;

      it("release first: given and audited, and the booking is not paid on it", async () => {
        const { booking, pays } = await door.ready(await organiserPays());
        await overbook();
        const [release] = await writeInOrder(booking, () => releaseHold(booking), pays);
        expect(release).toEqual({ http: 200, body: { success: true } });
        expect(await releaseAudits(booking)).toBe(1);
        expect(await ends(booking)).toEqual(door.released);
        expect(await cancelEvents(booking)).toBe((door.released as typeof PAID).status === "CANCELLED" ? 1 : 0);
      });

      it("payment first: taken, and the release is refused without an audit", async () => {
        const { booking, pays } = await door.ready(await organiserPays());
        await overbook();
        const [, release] = await writeInOrder(booking, pays, () => releaseHold(booking));
        expect(release.http).toBe(409);
        expect(await releaseAudits(booking)).toBe(0);
        expect(await ends(booking)).toEqual(door.paid);
      });
    });

    it("release first with room in the lodge: the card payment still pays", async () => {
      const { booking, pays } = await DOORS["a card payment"]!.ready(await organiserPays());
      const [release] = await writeInOrder(booking, () => releaseHold(booking), pays);
      expect(release.http).toBe(200);
      expect(await ends(booking)).toEqual(PAID);
    });
  });

  /** Lane proof 2. A booking that has lost its beds has lost the right to pay for them. */
  describe("a booking that no longer holds its beds", () => {
    /** Nobody paid for the group in time, so its confirmed joiners go back to waiting for payment. */
    const putBack = (organiser: Seeded) => prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await groupRelease.releaseConfirmedChildrenInTx(tx, organiser.id);
    });
    /** A joiner confirmed by a settle nobody then paid for, and put back. */
    async function putBackJoiner(beds: Beds, before: (joiner: Seeded) => Promise<unknown> = async () => {}) {
      const organiser = await organiserPays();
      const joiner = await party(beds, joinerOf(organiser));
      await before(joiner);
      await settleGroup(organiser);
      expect((await read(joiner)).status).toBe("CONFIRMED");
      await putBack(organiser);
      expect((await read(joiner)).status).toBe("PAYMENT_PENDING");
      await overbook();
      return joiner;
    }

    it("its hold released: the link refuses it", async () => {
      const booking = await party("an officer's hold");
      expect((await releaseHold(booking)).http).toBe(200);
      await overbook();
      expect((await payByLink(booking)).http).toBe(409);
      expect(await ends(booking)).toEqual(UNTOUCHED);
    });

    it("its hold released: a card payment already started goes back", async () => {
      const booking = await party("an officer's hold");
      const intent = await startCardPayment(booking);
      expect((await releaseHold(booking)).http).toBe(200);
      await overbook();
      stripe.capture(intent);
      await cardPaymentArrives(booking, intent);
      expect(await ends(booking)).toEqual(CARD_REFUNDED);
    });

    // A hold placed over capacity stamps the booking, and a release leaves the stamp.
    it("but a booking let in over capacity may pay after its hold is released", async () => {
      await overbook();
      const booking = await seed("PAYMENT_PENDING");
      await holdBeds(booking, { allowOverbook: true });
      expect((await releaseHold(booking)).http).toBe(200);
      expect(await holdsBeds(booking)).toBe(false);
      expect((await payByLink(booking)).http).toBe(200);
    });

    it("a joiner put back to waiting: the link refuses it", async () => {
      const joiner = await putBackJoiner("none");
      expect((await payByLink(joiner)).http).toBe(409);
      expect(await ends(joiner)).toEqual(UNTOUCHED);
    });

    it("a joiner put back to waiting: a card payment already started goes back", async () => {
      let intent = "";
      const joiner = await putBackJoiner("none", async (booking) => { intent = await startCardPayment(booking); });
      stripe.capture(intent);
      await cardPaymentArrives(joiner, intent);
      expect(await ends(joiner)).toEqual(CARD_REFUNDED);
    });

    // docs/STATE_MACHINES.md: the hold takes effect again, so these beds are still theirs.
    it("but a joiner put back with an officer's hold still set may pay", async () => {
      const joiner = await putBackJoiner("an officer's hold");
      expect(await holdsBeds(joiner)).toBe(true);
      expect((await payByLink(joiner)).http).toBe(200);
    });

    /** A held joiner whose time to be paid for ran out long ago. */
    async function overdueJoiner(before: (joiner: Seeded) => Promise<unknown> = async () => {}) {
      const organiser = await organiserPays();
      const joiner = await party("an officer's hold", joinerOf(organiser));
      await before(joiner);
      await prisma.groupBookingSettlement.create({ data: { groupBookingId: `${PREFIX}${organiser.id}`, source: "STRIPE", status: "FAILED", amountCents: PARTY_CENTS, updatedAt: LONG_AGO } });
      // The trigger keeps `groupPlaceSince` to itself, so it is off for this one write.
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.booking.update({ where: { id: joiner.id }, data: { createdAt: LONG_AGO, updatedAt: LONG_AGO, groupPlaceSince: LONG_AGO } });
      });
      return joiner;
    }
    const cleanUp = () => groupCleanUp.reapStaleGroupSettlements(new Date());

    it("a joiner the clean-up cancelled: the link refuses it, and a card payment already started goes back", async () => {
      let intent = "";
      const joiner = await overdueJoiner(async (booking) => { intent = await startCardPayment(booking); });
      await cleanUp();
      await overbook();
      expect(await ends(joiner)).toMatchObject({ status: "CANCELLED" });
      expect((await payByLink(joiner)).http).toBeGreaterThanOrEqual(400);
      stripe.capture(intent);
      await cardPaymentArrives(joiner, intent);
      expect(await ends(joiner)).toEqual(CARD_REFUNDED);
    });

    // The clean-up cancels under lock(1) alone and the link counts beds under the
    // lodge's lock alone, so neither waits: the link passes on a hold that is going.
    it("a joiner the clean-up cancels as the link is opened: the new card payment is refused and cancelled", async () => {
      const joiner = await overdueJoiner();
      await overbook();
      const openLink = await sendLink(joiner);
      const [, link] = await writeInOrder(joiner, cleanUp, openLink);
      expect(await ends(joiner)).toMatchObject({ status: "CANCELLED" });
      expect([...stripe.intents.values()].map((intent) => intent.status)).toEqual(["canceled"]);
      expect(link.http).toBe(410);
      expect(link.body).not.toHaveProperty("clientSecret");
    });
  });
});
