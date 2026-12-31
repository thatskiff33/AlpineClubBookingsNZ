/**
 * ALP-1376 (`INV-PAY-193`): a booking cancelled because the lodge was full when
 * its payment arrived tells its owner once and the officers once, whichever door
 * the payment came through and however many report it, and the email says what
 * really went back. Against real PostgreSQL.
 *
 * What only a database can show: which door's transaction cancels, that its
 * notices commit with it, and that the figures in the email are the refunds and
 * account credit the same payment left behind.
 *
 * The doors are real. Only Stripe, the session, the delivery policy (a harness is
 * never the club's live site) and the mail transport are doubles; the two senders
 * run as they are unless a case stops them (`stopped`). Runs only against the
 * guarded, disposable realdb database, which also has this suite's own lodge of
 * four beds.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { PaymentRecoveryOperationStatus, Role, type BookingStatus, type Prisma, type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { inMemoryStripe } from "./support/in-memory-stripe";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { raceSession } from "./support/race-session-double";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

const { sendMail, stopped } = vi.hoisted(() => ({ sendMail: vi.fn(), stopped: { on: false } }));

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
  getEmailTransporter: vi.fn(async () => ({ transporter: { sendMail }, modeLabel: "alp1376 fake transport" })),
}));
// `stopped`: the process goes away after the commit, before either notice has a row.
vi.mock("@/lib/email/lodge-full-cancelled", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/email/lodge-full-cancelled");
  const unlessStopped = <Args extends unknown[], Result>(send: (...args: Args) => Promise<Result>) => async (...args: Args) => {
    if (stopped.on) throw new Error("the process stopped before this was sent");
    return send(...args);
  };
  return {
    sendBookingLodgeFullCancelledEmail: unlessStopped(real.sendBookingLodgeFullCancelledEmail),
    sendAdminLodgeFullBookingCancelledAlert: unlessStopped(real.sendAdminLodgeFullBookingCancelledAlert),
  } satisfies typeof real;
});

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "lf1376";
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
const MINUTE = 60_000;
const MEMBER_TEMPLATE = "booking-lodge-full-cancelled";
const OFFICERS_TEMPLATE = "admin-lodge-full-booking-cancelled";

let prisma: PrismaClient;
let tokens: typeof import("@/lib/action-tokens");
let webhook: typeof import("@/lib/stripe-webhook-service");
let recovery: typeof import("@/lib/payment-recovery");
let cron: typeof import("@/lib/cron-confirm-pending");
let transfers: typeof import("@/lib/xero-inbound/invoice-paid-effects");
let groups: typeof import("@/lib/group-settlement");
let notices: typeof import("@/lib/lodge-full-cancellation-notices");
let drain: typeof import("@/lib/owed-notice/drain");
let owedDeliver: typeof import("@/lib/owed-notice/deliver");
let retry: typeof import("@/lib/email/retry-still-wanted");
let paidAnotherWay: typeof import("@/lib/card-refund-paid-another-way");
let payRoute: typeof import("@/app/api/payments/create-payment-intent/route");
let linkRoute: typeof import("@/app/api/pay/[token]/payment-intent/route");
let chargeRoute: typeof import("@/app/api/payments/charge-saved-method/route");
let markPaidRoute: typeof import("@/app/api/admin/bookings/[id]/mark-paid/route");
let confirmRoute: typeof import("@/app/api/admin/bookings/[id]/confirm-pending-guests/route");
let holdRoute: typeof import("@/app/api/admin/bookings/[id]/capacity-hold/route");
let confirmPaymentRoute: typeof import("@/app/api/bookings/[id]/confirm-payment/route");
let role: SuiteEnvironmentRoleDeclaration | undefined;
let priorModules: { xeroIntegration: boolean; internetBankingPayments: boolean } | null | undefined;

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
  await prisma.promoRedemption.deleteMany({ where: { bookingId } });
  await prisma.promoCode.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId } });
  await prisma.booking.updateMany({ where: { id: bookingId }, data: { parentBookingId: null } });
  await prisma.booking.deleteMany({ where: { id: bookingId } });
  await prisma.member.deleteMany({ where: { id: memberId, NOT: { id: OFFICER } } });
}

/** An unpaid booking of adults who are not members, $150 each. */
async function seed(at: BookingStatus, guests = 2, data: Partial<Prisma.BookingUncheckedCreateInput> = {}) {
  const owner = await prisma.member.create({ data: {
    email: `${PREFIX}${randomUUID()}@example.invalid`, passwordHash: "not-a-password", firstName: "Sam", lastName: "Member", ageTier: "ADULT", role: Role.USER, canLogin: true,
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
  return { id: booking.id, ownerId: data.memberId ?? owner.id };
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

/** Another party of four is given every bed, over capacity if any are taken: the lodge is full. */
async function fillLodge(): Promise<void> {
  const other = await seed("PAYMENT_PENDING", BEDS);
  asOfficer();
  await accepted(holdRoute.POST(send("POST", { allowOverbook: true }), params(other)));
}

/** A `/pay` link in the payer's inbox, opened to pay by card. */
async function payByLink(booking: Seeded): Promise<Answer> {
  const { token, tokenHash } = tokens.issueActionToken();
  await prisma.paymentLink.create({ data: { bookingId: booking.id, tokenHash, expiresAt: day("2027-01-01") } });
  return answer(await linkRoute.POST(send("POST", {}), { params: Promise.resolve({ token }) }));
}
const payStep = async (booking: Seeded) => { asOwner(booking); return answer(await payRoute.POST(send("POST", { bookingId: booking.id }))); };
const payPageConfirms = async (booking: Seeded, intent: string) => {
  asOwner(booking);
  return answer(await confirmPaymentRoute.POST(send("POST", { paymentIntentId: intent }), params(booking)));
};
const webhookLands = (intent: string) => webhook.processStripeWebhookEvent(stripe.succeededEvent(intent));

/** $300 paid by card while the lodge filled: Stripe has the money and nothing has told the app. */
async function paidByCardAsTheLodgeFilled(data: Partial<Prisma.BookingUncheckedCreateInput> = {}) {
  return paysByLinkAsTheLodgeFills(await seed("PAYMENT_PENDING", 2, data));
}
async function paysByLinkAsTheLodgeFills(booking: Seeded) {
  const minted = await payByLink(booking);
  expect(minted.http, JSON.stringify(minted.body)).toBe(200);
  const intent = minted.body.paymentIntentId as string;
  await fillLodge();
  stripe.capture(intent);
  return { booking, intent };
}
/** Stripe refuses every refund until its retries are used up. */
async function refundRetriesRunOut(booking: Seeded): Promise<void> {
  for (let pass = 0; pass < 8; pass += 1) {
    const { id, attempts } = await prisma.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: booking.id }, select: { id: true, attempts: true } });
    if (attempts >= 5) break;
    // Its wait is over: only the clock stands between a failed try and the next.
    await prisma.paymentRecoveryOperation.update({ where: { id }, data: { nextRetryAt: day("2026-06-01") } });
    await recovery.runPaymentRecoveryOperationNow(id, CLUB_FORMAT_TEST);
  }
  expect(await prisma.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: booking.id }, select: { status: true, attempts: true } }))
    .toEqual({ status: PaymentRecoveryOperationStatus.FAILED, attempts: 5 });
}
const stripeRefusesRefunds = () => { stripeRaceHooks.refund = async () => { throw new Error("stripe is down"); }; };

const giveCredit = (booking: Seeded, amountCents: number) =>
  prisma.memberCredit.create({ data: { memberId: booking.ownerId, amountCents, type: "ADMIN_ADJUSTMENT", description: "Credit" } });

/** Waiting for a $300 bank transfer, invoiced in Xero unless an officer is to record it by hand, on a lodge that has since filled. */
async function awaitingTransferAsTheLodgeFilled({ invoiced = true, creditCents = 0, data = {} }: { invoiced?: boolean; creditCents?: number; data?: Partial<Prisma.BookingUncheckedCreateInput> } = {}) {
  const booking = await seed("PAYMENT_PENDING", 2, data);
  const invoice = invoiced ? `inv-${booking.id}` : null;
  const payment = await prisma.payment.create({ data: {
    bookingId: booking.id, amountCents: PARTY_CENTS - creditCents, creditAppliedCents: creditCents, source: "INTERNET_BANKING", status: "PENDING",
    reference: `R${booking.id.slice(-6)}`, xeroInvoiceId: invoice, xeroInvoiceNumber: invoice,
  } });
  if (creditCents > 0) {
    await giveCredit(booking, creditCents);
    await prisma.memberCredit.create({ data: { memberId: booking.ownerId, amountCents: -creditCents, type: "BOOKING_APPLIED", description: "Applied", appliedToBookingId: booking.id } });
  }
  await fillLodge();
  return { booking, paymentId: payment.id };
}
/** Xero reports the booking's invoice, with this much cash on it. */
const xeroReports = (booking: Seeded, paymentId: string, cashCents: number, invoice: object = { status: "PAID" }) =>
  transfers.syncInternetBankingPaymentsForPaidInvoice({
    invoiceID: `inv-${booking.id}`, invoiceNumber: `inv-${booking.id}`, amountPaid: cashCents / 100,
    payments: cashCents > 0 ? [{ paymentID: `x${booking.id}`, amount: cashCents / 100 }] : [], ...invoice,
  } as never, [paymentId], CLUB_FORMAT_TEST);

const plain = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replace(/\s+/g, " ");
/** What reached an inbox, by who read it. */
const mailTo = (address: string) => (sendMail.mock.calls as Array<[{ to: string; subject: string; html: string }]>).filter(([mail]) => String(mail.to).includes(address)).map(([mail]) => ({ subject: mail.subject, text: plain(mail.html) }));
/** Everything this booking's owner and the officers were told, once every send has been recorded. */
async function told(booking: Seeded) {
  const { email } = await prisma.member.findUniqueOrThrow({ where: { id: booking.ownerId }, select: { email: true } });
  const rows = await prisma.emailLog.findMany({ where: { to: { in: [email, `${OFFICER}@example.invalid`] } }, orderBy: { createdAt: "asc" }, select: { to: true, templateName: true, status: true } });
  const rowsTo = (address: string) => rows.filter((row) => row.to === address).map((row) => `${row.templateName}:${row.status}`);
  return { member: rowsTo(email), officers: rowsTo(`${OFFICER}@example.invalid`), memberMail: mailTo(email), officerMail: mailTo(OFFICER) };
}
/** A bank transfer's "Payment Failed" alert is sent beside the notices, not before them: wait until it has gone. */
const untilOfficersSent = (booking: Seeded, template: string) =>
  vi.waitFor(async () => expect((await told(booking)).officers).toContain(`${template}:SENT`), { timeout: 5_000 });

/** The member told once, the officers told once, and nothing left owed. Returns the two emails' text. */
async function expectEachToldOnce(booking: Seeded, alsoToOfficers: string[] = []) {
  const reached = await told(booking);
  expect(reached.member).toEqual([`${MEMBER_TEMPLATE}:SENT`]);
  expect(reached.officers.filter((row) => row.startsWith(OFFICERS_TEMPLATE))).toEqual([`${OFFICERS_TEMPLATE}:SENT`]);
  expect(reached.officers.filter((row) => !row.startsWith(OFFICERS_TEMPLATE)).sort()).toEqual(alsoToOfficers);
  expect(reached.memberMail).toHaveLength(1);
  expect(await prisma.owedNotice.count({ where: { subjectId: booking.id } })).toBe(0);
  return { member: reached.memberMail[0]!.text, officers: reached.officerMail.find((mail) => mail.subject.includes("Lodge Full When Payment Arrived"))!.text };
}
/** What really went back: Stripe's refunds, and the owner's account credit now. */
async function wentBack(booking: Seeded) {
  const credit = await prisma.memberCredit.aggregate({ where: { memberId: booking.ownerId }, _sum: { amountCents: true } });
  const { status } = await prisma.booking.findUniqueOrThrow({ where: { id: booking.id }, select: { status: true } });
  return { status, cardCents: stripe.refunds.reduce((sum, refund) => sum + (refund.amountCents ?? 0), 0), creditCents: credit._sum.amountCents ?? 0 };
}

/** The job's sweep, reading only this suite's markers. */
const sweep = (afterMinutes: number) =>
  drain.drainOwedNotices(new Date(Date.now() + afterMinutes * MINUTE), {
    deliverers: notices.LODGE_FULL_NOTICE_DELIVERERS as readonly import("@/lib/owed-notice/deliver").OwedNoticeDeliverer[],
    sources: [{
      name: "OwedNotice (this suite's)",
      listDue: async (deliverer, at) => {
        const ours = new Set((await prisma.booking.findMany({ where: { lodgeId: LODGE }, select: { id: true } })).map((row) => row.id));
        return (await owedDeliver.owedNoticeTableSource.listDue(deliverer, at)).filter((ref) => ref.marker && ours.has(ref.marker.subjectId));
      },
    }],
    job: `${PREFIX}-sweep`,
  });

(RUN ? describe : describe.skip)("ALP-1376 a paid booking the full lodge cancelled tells its owner once, real PostgreSQL", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "ALP-1376 lodge-full cancellation");
    process.env.DATABASE_URL = RACE_DB_URL;
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    ({ prisma } = await import("@/lib/prisma"));
    tokens = await import("@/lib/action-tokens");
    webhook = await import("@/lib/stripe-webhook-service");
    recovery = await import("@/lib/payment-recovery");
    cron = await import("@/lib/cron-confirm-pending");
    transfers = await import("@/lib/xero-inbound/invoice-paid-effects");
    groups = await import("@/lib/group-settlement");
    notices = await import("@/lib/lodge-full-cancellation-notices");
    drain = await import("@/lib/owed-notice/drain");
    owedDeliver = await import("@/lib/owed-notice/deliver");
    retry = await import("@/lib/email/retry-still-wanted");
    paidAnotherWay = await import("@/lib/card-refund-paid-another-way");
    payRoute = await import("@/app/api/payments/create-payment-intent/route");
    linkRoute = await import("@/app/api/pay/[token]/payment-intent/route");
    chargeRoute = await import("@/app/api/payments/charge-saved-method/route");
    markPaidRoute = await import("@/app/api/admin/bookings/[id]/mark-paid/route");
    confirmRoute = await import("@/app/api/admin/bookings/[id]/confirm-pending-guests/route");
    holdRoute = await import("@/app/api/admin/bookings/[id]/capacity-hold/route");
    confirmPaymentRoute = await import("@/app/api/bookings/[id]/confirm-payment/route");

    await clean();
    await prisma.member.upsert({ where: { id: OFFICER }, create: {
      id: OFFICER, email: `${OFFICER}@example.invalid`, passwordHash: "not-a-password", firstName: "Lodge", lastName: "Officer", ageTier: "ADULT", role: Role.ADMIN, canLogin: true,
    }, update: {} });
    await prisma.memberAccessRole.upsert({ where: { memberId_role: { memberId: OFFICER, role: "ADMIN" } }, create: { memberId: OFFICER, role: "ADMIN" }, update: {} });
    await prisma.lodge.upsert({ where: { id: LODGE }, create: { id: LODGE, name: "Lodge full proof", slug: LODGE }, update: { active: true } });
    await prisma.lodgeSettings.upsert({ where: { id: LODGE }, create: { id: LODGE, lodgeId: LODGE, capacity: BEDS }, update: { capacity: BEDS } });
    const period = { name: "Lodge full proof", startDate: day("2026-06-01"), endDate: day("2026-10-31"), lodgeId: LODGE, nonMemberHoldEnabled: false, nonMemberHoldDays: 7, cancellationRules: [] };
    await prisma.bookingPeriod.upsert({ where: { id: PERIOD }, create: { id: PERIOD, ...period }, update: period });
    await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON } });
    await prisma.season.deleteMany({ where: { id: SEASON } });
    const types = await prisma.membershipType.findMany({ select: { id: true } });
    await prisma.season.create({ data: {
      id: SEASON, lodgeId: LODGE, name: "Lodge full proof", type: "WINTER", startDate: day("2026-06-01"), endDate: day("2026-10-31"), active: true,
      membershipTypeRates: { create: types.map(({ id }) => ({ membershipTypeId: id, ageTier: null, pricePerNightCents: GUEST_CENTS / 3 })) },
    } });
    priorModules = await prisma.clubModuleSettings.findUnique({ where: { id: "default" }, select: { xeroIntegration: true, internetBankingPayments: true } });
    const modules = { xeroIntegration: true, internetBankingPayments: true };
    await prisma.clubModuleSettings.upsert({ where: { id: "default" }, create: { id: "default", ...modules }, update: modules, select: { id: true } });
  }, 120_000);

  beforeEach(async () => {
    sendMail.mockReset().mockResolvedValue({ messageId: `${PREFIX}-message` });
    stopped.on = false;
    stripe.install();
    await clean();
  });

  afterEach(() => {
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

  describe("every card door, $300", () => {
    const DOORS: Record<string, (booking: Seeded, intent: string) => Promise<unknown>> = {
      "webhook only": (_booking, intent) => webhookLands(intent),
      "webhook twice": async (_booking, intent) => { await webhookLands(intent); await webhookLands(intent); },
      "webhook, then the pay page": async (booking, intent) => { await webhookLands(intent); await payPageConfirms(booking, intent); },
      "pay page, then the webhook": async (booking, intent) => { await payPageConfirms(booking, intent); await webhookLands(intent); },
      "webhook and pay page at once": (booking, intent) => Promise.allSettled([payPageConfirms(booking, intent), webhookLands(intent)]),
      "payment link opened again": (booking) => payByLink(booking),
      "pay step opened again": (booking) => payStep(booking),
    };
    it.each(Object.keys(DOORS))("MUTATION CARD: %s", async (door) => {
      const { booking, intent } = await paidByCardAsTheLodgeFilled();
      await DOORS[door]!(booking, intent);
      const { member, officers } = await expectEachToldOnce(booking);
      expect(await wentBack(booking)).toEqual({ status: "CANCELLED", cardCents: 30_000, creditCents: 0 });
      expect(member).toContain("the lodge filled up before your payment came through, so your booking has been cancelled");
      expect(member).toContain("A refund of $300.00 is on its way to your original payment method.");
      expect(member).not.toContain("account credit");
      expect(officers).toContain("Going back $300.00 to the card ");
    });

    it.each(["the owner's saved card", "an officer's confirm, asked not to email", "the deadline job"])("%s: its claim lost while the card was charged", async (door) => {
      stripe.allowSavedCards();
      const booking = await seed("PENDING", 2, { nonMemberHoldUntil: day(door === "the deadline job" ? "2026-06-30" : "2026-08-25") });
      await prisma.payment.create({ data: { bookingId: booking.id, amountCents: PARTY_CENTS, status: "PENDING", stripeCustomerId: `cus_${PREFIX}`, stripePaymentMethodId: `pm_${PREFIX}`, stripeSetupIntentId: `seti_${booking.id}` } });
      const charge = stripeRaceHooks.charge!;
      stripeRaceHooks.charge = async (args) => {
        await prisma.booking.update({ where: { id: booking.id }, data: { status: "PAYMENT_PENDING", savedCardClaimAt: null } });
        await fillLodge();
        return charge(args);
      };
      asOfficer();
      if (door === "the owner's saved card") await chargeRoute.POST(send("POST", { bookingId: booking.id }));
      else if (door === "the deadline job") await cron.confirmPendingBookings();
      else await confirmRoute.POST(send("POST", { notifyMember: false }), params(booking));
      const { member } = await expectEachToldOnce(booking);
      expect(await wentBack(booking)).toEqual({ status: "CANCELLED", cardCents: 30_000, creditCents: 0 });
      expect(member).toContain("A refund of $300.00 is on its way");
    });
  });

  describe("the figures are what went back", () => {
    it("$200 by card and $100 of account credit", async () => {
      const booking = await seed("PAYMENT_PENDING", 2, { creditElectionCents: 10_000 });
      await giveCredit(booking, 10_000);
      expect((await payStep(booking)).http).toBe(200);
      const { stripePaymentIntentId } = await prisma.payment.findUniqueOrThrow({ where: { bookingId: booking.id } });
      await fillLodge();
      stripe.capture(stripePaymentIntentId!);
      await webhookLands(stripePaymentIntentId!);
      const { member, officers } = await expectEachToldOnce(booking);
      expect(await wentBack(booking)).toEqual({ status: "CANCELLED", cardCents: 20_000, creditCents: 10_000 });
      expect(member).toContain("A refund of $200.00 is on its way");
      expect(member).toContain("$100.00 of previously applied account credit has been restored to your account in full.");
      expect(officers).toContain("Going back $200.00 to the card, $100.00 of applied account credit restored ");
    });

    it("$240 of a $300 card charge refundable: the rest is for the club to check", async () => {
      const { booking, intent } = await paidByCardAsTheLodgeFilled();
      await prisma.paymentTransaction.updateMany({ where: { stripePaymentIntentId: intent }, data: { refundedAmountCents: 6_000 } });
      await webhookLands(intent);
      const { member, officers } = await expectEachToldOnce(booking, ["admin-payment-failure:SENT"]);
      expect(await wentBack(booking)).toEqual({ status: "CANCELLED", cardCents: 24_000, creditCents: 0 });
      expect(member).toContain("A refund of $240.00 is on its way to your original payment method, and the club will be in touch about the remaining $60.00.");
      expect(officers).toContain("Going back $240.00 to the card, $60.00 for the club to check ");
    });

    it("a $300 bank transfer reported twice", async () => {
      const { booking, paymentId } = await awaitingTransferAsTheLodgeFilled();
      await xeroReports(booking, paymentId, 30_000);
      await xeroReports(booking, paymentId, 30_000);
      const { member, officers } = await expectEachToldOnce(booking);
      expect(await wentBack(booking)).toEqual({ status: "CANCELLED", cardCents: 0, creditCents: 30_000 });
      expect(member).toContain("the lodge filled up before your payment came through");
      expect(member).toContain("A credit of $300.00 has been added to your account for future bookings.");
      expect(officers).toContain("Going back $300.00 as account credit ");
    });

    it("a $200 bank transfer and $100 of account credit", async () => {
      const { booking, paymentId } = await awaitingTransferAsTheLodgeFilled({ creditCents: 10_000 });
      await xeroReports(booking, paymentId, 20_000);
      const { member, officers } = await expectEachToldOnce(booking);
      expect(await wentBack(booking)).toEqual({ status: "CANCELLED", cardCents: 0, creditCents: 30_000 });
      expect(member).toContain("A credit of $200.00 has been added to your account");
      expect(member).toContain("$100.00 of previously applied account credit has been restored to your account in full.");
      expect(officers).toContain("Going back $200.00 as account credit, $100.00 of applied account credit restored ");
    });

    it("$120 of cash on a $300 invoice closed by a credit note: the officers also get the alert to check it", async () => {
      const { booking, paymentId } = await awaitingTransferAsTheLodgeFilled();
      await xeroReports(booking, paymentId, 12_000, { status: "PAID", total: 300, amountCredited: 180 });
      await untilOfficersSent(booking, "admin-payment-failure");
      const { member } = await expectEachToldOnce(booking, ["admin-payment-failure:SENT"]);
      expect(await wentBack(booking)).toEqual({ status: "CANCELLED", cardCents: 0, creditCents: 12_000 });
      expect(member).toContain("A credit of $120.00 has been added to your account");
      expect(member).not.toContain("$300.00");
    });

    it("a transfer already given back, as only its Xero refund note records: no figure is named, and the officers are asked to check", async () => {
      const { booking, paymentId } = await awaitingTransferAsTheLodgeFilled();
      const noteOnly = await import("@/lib/xero-inbound/note-only-refunds");
      const read = vi.spyOn(noteOnly, "readNoteOnlyRefunds").mockResolvedValue({ cents: 30_000, doubt: null });
      try {
        await xeroReports(booking, paymentId, 30_000);
      } finally {
        read.mockRestore();
      }
      await untilOfficersSent(booking, "admin-payment-failure");
      const { member, officers } = await expectEachToldOnce(booking, ["admin-payment-failure:SENT"]);
      expect(await wentBack(booking)).toEqual({ status: "CANCELLED", cardCents: 0, creditCents: 0 });
      expect(member).toContain("The club will check your bank transfer for this booking and will be in touch about any refund.");
      expect(member).not.toContain("$");
      expect(officers).toContain("Going back The bank transfer is for the club to check ");
    });
  });

  describe("whose place was cancelled", () => {
    /** Sam's own place, and two guests' provisional half that Sam then pays for by link as the lodge fills. */
    async function paidForGuestsAsTheLodgeFilled(own: BookingStatus) {
      const ownHalf = await seed(own, 1);
      return { ownHalf, ...(await paysByLinkAsTheLodgeFills(await seed("PENDING", 2, { memberId: ownHalf.ownerId, parentBookingId: ownHalf.id }))) };
    }

    it("MUTATION SPLIT: only the guests' half is cancelled, and Sam is told their own paid place stands", async () => {
      const { ownHalf, booking, intent } = await paidForGuestsAsTheLodgeFilled("PAID");
      await webhookLands(intent);
      const { member, officers } = await expectEachToldOnce(booking);
      expect(await wentBack(booking)).toEqual({ status: "CANCELLED", cardCents: 30_000, creditCents: 0 });
      expect((await wentBack(ownHalf)).status).toBe("PAID");
      expect(member).toContain("so your guests' place has been cancelled. This only affects your guests' provisional place — your own booking is unaffected and remains confirmed.");
      expect(member).not.toContain("You no longer have a place");
      expect(member).not.toContain("your booking has been cancelled");
      expect(officers).toContain("so the place for their guests was cancelled automatically. Their own booking is unaffected and remains confirmed.");
    });

    it("MUTATION SPLIT, OWN HALF GONE SINCE: a delayed email does not promise a place Sam has cancelled", async () => {
      stopped.on = true;
      const { ownHalf, booking, intent } = await paidForGuestsAsTheLodgeFilled("PAID");
      await webhookLands(intent);
      stopped.on = false;
      await prisma.booking.update({ where: { id: ownHalf.id }, data: { status: "CANCELLED" } });
      expect(await sweep(31)).toMatchObject({ delivered: 2 });
      const { member } = await expectEachToldOnce(booking);
      expect(member).toContain("You no longer have a place on these dates.");
      expect(member).not.toContain("remains confirmed");
    });

    it("MUTATION JOINER: a group joiner who pays their own way has no place, whatever the organiser's booking says", async () => {
      const organiser = await seed("PAID", 1);
      const joiner = await seed("PAYMENT_PENDING", 2, { parentBookingId: organiser.id });
      await prisma.groupBooking.create({ data: {
        id: `${PREFIX}${organiser.id}`, organiserBookingId: organiser.id, organiserMemberId: organiser.ownerId, joinCode: organiser.id.slice(-8).toUpperCase(), paymentMode: "EACH_PAYS_OWN",
        joins: { create: { bookingId: joiner.id, joinerMemberId: joiner.ownerId, isMember: true } },
      } });
      const { booking, intent } = await paysByLinkAsTheLodgeFills(joiner);
      await webhookLands(intent);
      const { member, officers } = await expectEachToldOnce(booking);
      expect(member).toContain("so your booking has been cancelled. You no longer have a place on these dates.");
      expect(member).not.toContain("guests' place");
      expect(officers).toContain("so the booking was cancelled automatically.");
      expect(await told(organiser)).toMatchObject({ member: [], memberMail: [] });
    });
  });

  describe("who is told, and of what", () => {
    it("a booking with a promo code: the figure is what was charged after the discount, and the code can be used again", async () => {
      const booking = await seed("PAYMENT_PENDING", 2, { discountCents: 5_000, finalPriceCents: 25_000 });
      const promoCodeId = `${PREFIX}promo`;
      await prisma.promoCode.create({ data: { id: promoCodeId, code: promoCodeId.toUpperCase(), type: "FIXED_AMOUNT", valueCents: 5_000, currentRedemptions: 1 } });
      await prisma.promoRedemption.create({ data: { bookingId: booking.id, memberId: booking.ownerId, promoCodeId, discountCents: 5_000, freeNightsUsed: 0 } });
      const { intent } = await paysByLinkAsTheLodgeFills(booking);
      await webhookLands(intent);
      const { member } = await expectEachToldOnce(booking);
      expect(await wentBack(booking)).toEqual({ status: "CANCELLED", cardCents: 25_000, creditCents: 0 });
      expect(member).toContain("A refund of $250.00 is on its way");
      expect(member).not.toContain("$300.00");
      expect(await prisma.promoRedemption.count({ where: { promoCodeId } })).toBe(0);
      expect((await prisma.promoCode.findUniqueOrThrow({ where: { id: promoCodeId } })).currentRedemptions).toBe(0);
    });

    it("an owner whose email comes from another adult: one email, to that adult's address, that never sends them to a sign-in", async () => {
      const adult = await seed("PAID", 1);
      const { booking, intent } = await paidByCardAsTheLodgeFilled();
      const { email } = await prisma.member.findUniqueOrThrow({ where: { id: adult.ownerId }, select: { email: true } });
      await prisma.member.update({ where: { id: booking.ownerId }, data: { email, inheritEmailFromId: adult.ownerId, inheritEmailChoiceId: adult.ownerId, canLogin: false } });
      await webhookLands(intent);
      const { member } = await expectEachToldOnce(booking);
      expect(member).toContain("Hi Sam,");
      expect(member).toContain("Contact the Club");
      expect(member).not.toContain("Book Again");
    });

    it("a member who is only a guest on the booking is not emailed: its owner is", async () => {
      const guest = await seed("PAID", 1);
      const { booking, intent } = await paidByCardAsTheLodgeFilled();
      const { id } = await prisma.bookingGuest.findFirstOrThrow({ where: { bookingId: booking.id }, select: { id: true } });
      await prisma.bookingGuest.update({ where: { id }, data: { memberId: guest.ownerId, isMember: true } });
      await webhookLands(intent);
      await expectEachToldOnce(booking);
      expect(await told(guest)).toMatchObject({ member: [], memberMail: [] });
    });
  });

  describe("a card refund is never called made while it is only planned", () => {
    it("Stripe refuses at first and the retry job still owes it: on its way", async () => {
      const { booking, intent } = await paidByCardAsTheLodgeFilled();
      stripeRefusesRefunds();
      await webhookLands(intent);
      await untilOfficersSent(booking, "admin-payment-failure");
      const { member } = await expectEachToldOnce(booking, ["admin-payment-failure:SENT"]);
      expect((await wentBack(booking)).cardCents).toBe(0);
      expect(member).toContain("A refund of $300.00 is on its way to your original payment method.");
    });

    it("MUTATION RETRIES USED UP: they run out before the notices are delivered, so both say to check", async () => {
      const { booking, intent } = await paidByCardAsTheLodgeFilled();
      stripeRefusesRefunds();
      stopped.on = true;
      await webhookLands(intent);
      expect((await told(booking)).member).toEqual([]);
      await refundRetriesRunOut(booking);
      stopped.on = false;
      expect(await sweep(31)).toMatchObject({ delivered: 2 });
      const reached = await told(booking);
      expect(reached.member).toEqual([`${MEMBER_TEMPLATE}:SENT`]);
      expect(reached.memberMail[0]!.text).toContain("The club will be in touch about the $300.00 refund.");
      expect(reached.memberMail[0]!.text).not.toContain("on its way");
      expect(reached.officerMail.find((mail) => mail.subject.includes("Lodge Full When Payment Arrived"))!.text).toContain("Going back $300.00 for the club to check ");
    });

    it("MUTATION PAID ANOTHER WAY: the club pays the $300 back by hand before the notices go, so neither says it is still to come", async () => {
      const { booking, intent } = await paidByCardAsTheLodgeFilled();
      stripeRefusesRefunds();
      stopped.on = true;
      await webhookLands(intent);
      await refundRetriesRunOut(booking);
      const { id: operationId } = await prisma.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: booking.id }, select: { id: true } });
      await paidAnotherWay.closeCardRefundPaidAnotherWay({ operationId, amountCents: 30_000, paidBack: "full", expectedOwedCents: 30_000, note: "Bank transfer", actingMemberId: OFFICER });
      stopped.on = false;
      expect(await sweep(31)).toMatchObject({ delivered: 2 });
      const reached = await told(booking);
      expect(reached.memberMail[0]!.text).toContain("$300.00 could not go back to your card and was paid back to you another way.");
      expect(reached.memberMail[0]!.text).not.toContain("in touch");
      expect(reached.officerMail.find((mail) => mail.subject.includes("Lodge Full When Payment Arrived"))!.text).toContain("Going back $300.00 already paid back another way ");
    });

    it("MUTATION STALE COPY: an email that failed to send is replayed while the refund is still owed, and retired once it is not; the officers are told instead", async () => {
      const { booking, intent } = await paidByCardAsTheLodgeFilled();
      stripeRefusesRefunds();
      const { email } = await prisma.member.findUniqueOrThrow({ where: { id: booking.ownerId }, select: { email: true } });
      sendMail.mockImplementation(async (mail: { to: string }) => {
        if (String(mail.to).includes(email)) throw new Error("the mail server is down");
        return { messageId: `${PREFIX}-message` };
      });
      await webhookLands(intent);
      const copy = () => prisma.emailLog.findFirstOrThrow({ where: { bookingId: booking.id, templateName: MEMBER_TEMPLATE } });
      expect(await copy()).toMatchObject({ status: "FAILED", attempts: 1 });
      expect(await retry.replayStillWanted(await copy())).toBe(true);
      await refundRetriesRunOut(booking);
      expect(await retry.replayStillWanted(await copy())).toBe(false);
      expect(await sweep(31)).toMatchObject({ delivered: 1 });
      expect((await told(booking)).officers).toContain("admin-booking-notice-unsent:SENT");
      expect(await prisma.owedNotice.count({ where: { subjectId: booking.id } })).toBe(0);
    });
  });

  it.each(["card", "bank transfer"])("MUTATION NO EMAILS: %s, the owner's email is withheld and the officers are still told", async (method) => {
    if (method === "card") {
      const { booking, intent } = await paidByCardAsTheLodgeFilled({ noEmails: true });
      await webhookLands(intent);
      expect(await told(booking)).toMatchObject({ member: [`${MEMBER_TEMPLATE}:SKIPPED_NO_EMAILS`], officers: [`${OFFICERS_TEMPLATE}:SENT`], memberMail: [] });
      return;
    }
    const { booking, paymentId } = await awaitingTransferAsTheLodgeFilled({ data: { noEmails: true } });
    await xeroReports(booking, paymentId, 30_000);
    expect(await told(booking)).toMatchObject({ member: [`${MEMBER_TEMPLATE}:SKIPPED_NO_EMAILS`], officers: [`${OFFICERS_TEMPLATE}:SENT`], memberMail: [] });
  });

  it.each(["card", "bank transfer"])("MUTATION STOPPED AFTER THE COMMIT: %s, the sweep sends each notice once", async (method) => {
    stopped.on = true;
    let booking: Seeded;
    if (method === "card") {
      const paid = await paidByCardAsTheLodgeFilled();
      booking = paid.booking;
      await webhookLands(paid.intent);
    } else {
      const waiting = await awaitingTransferAsTheLodgeFilled();
      booking = waiting.booking;
      await xeroReports(booking, waiting.paymentId, 30_000);
    }
    expect(await told(booking)).toMatchObject({ member: [], officers: [] });
    expect(await prisma.owedNotice.count({ where: { subjectId: booking.id } })).toBe(2);
    stopped.on = false;
    expect((await sweep(29)).checked).toBe(0);
    expect(await sweep(31)).toMatchObject({ delivered: 2 });
    expect((await sweep(24 * 60)).checked).toBe(0);
    await expectEachToldOnce(booking);
  });

  it("a cancel put right before the sweep reaches it sends nothing", async () => {
    stopped.on = true;
    const { booking, intent } = await paidByCardAsTheLodgeFilled();
    await webhookLands(intent);
    stopped.on = false;
    await prisma.booking.update({ where: { id: booking.id }, data: { status: "PAYMENT_PENDING" } });
    expect(await sweep(31)).toMatchObject({ delivered: 0, cleared: 2 });
    expect(await told(booking)).toMatchObject({ member: [], officers: [] });
  });

  describe("a door that refuses before any money moves tells nobody", () => {
    const untouched = async (booking: Seeded) => {
      expect(await wentBack(booking)).toEqual({ status: "PAYMENT_PENDING", cardCents: 0, creditCents: 0 });
      expect(await told(booking)).toMatchObject({ member: [], officers: [] });
      expect(await prisma.owedNotice.count({ where: { subjectId: booking.id } })).toBe(0);
    };

    it("a payment link opened before paying", async () => {
      const booking = await seed("PAYMENT_PENDING");
      await fillLodge();
      expect((await payByLink(booking)).http).toBe(409);
      await untouched(booking);
    });

    it("an officer recording the payment", async () => {
      const { booking } = await awaitingTransferAsTheLodgeFilled({ invoiced: false });
      asOfficer();
      const recorded = await answer(await markPaidRoute.POST(send("POST", { direction: "paid", confirmed: true, notifyMember: false, expectedAmountCents: PARTY_CENTS }), params(booking)));
      expect(recorded.http).toBe(409);
      await untouched(booking);
    });

    it("an organiser paying for the group", async () => {
      const organiser = await seed("PAID", 1);
      const joinCode = organiser.id.slice(-8).toUpperCase();
      await prisma.groupBooking.create({ data: { id: `${PREFIX}${organiser.id}`, organiserBookingId: organiser.id, organiserMemberId: organiser.ownerId, joinCode, paymentMode: "ORGANISER_PAYS" } });
      const joiner = await seed("PAYMENT_PENDING", 2, { parentBookingId: organiser.id, organiserSettled: true });
      await fillLodge();
      await expect(groups.createGroupSettlementIntent(joinCode, organiser.ownerId)).rejects.toMatchObject({ status: 409 });
      await untouched(joiner);
    });

    it("a $120 part payment on a $300 invoice still open", async () => {
      const { booking, paymentId } = await awaitingTransferAsTheLodgeFilled();
      await xeroReports(booking, paymentId, 12_000, { status: "AUTHORISED", total: 300, amountDue: 180 });
      await untouched(booking);
    });
  });
});
