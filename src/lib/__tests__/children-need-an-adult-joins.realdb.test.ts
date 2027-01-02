/**
 * ALP-1405 (`INV-HOST-060`): joining a group with a child who has a night with no
 * adult, by a signed-in member and by someone with no login. Through the real doors
 * against real PostgreSQL.
 *
 * What only a database can show: that a waiting join commits with its review, its beds
 * and no payment link; that no money moves before an officer approves and none is given
 * back because of the review; and two writers meeting on one booking.
 *
 * Only the session, Stripe, the delivery policy and the mail transport are doubles.
 * Runs only against the guarded, disposable realdb database.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { Role, type AgeTier, type Prisma, type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { inMemoryStripe } from "./support/in-memory-stripe";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, untilBlockedBy } from "./support/race-lock-waits";
import { raceSession } from "./support/race-session-double";
import { releaseOnDisconnect } from "./support/release-on-disconnect";
import { resetStripeRaceHooks } from "./support/stripe-race-double";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);
vi.mock("@/lib/environment-delivery-policy", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/environment-delivery-policy")),
  resolveDeliveryPolicy: vi.fn(async () => ({ kind: "allow", grounds: "production", clearance: {} })),
}));
const mail = vi.hoisted(() => ({ sent: [] as Array<{ to: string; subject: string; html: string }> }));
vi.mock("@/lib/email/internal", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/email/internal")),
  getEmailTransporter: vi.fn(async () => ({
    transporter: { sendMail: async (message: { to: string; subject: string; html: string }) => { mail.sent.push(message); return { messageId: "alp1405" }; } },
    modeLabel: "alp1405 fake transport",
  })),
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "cnc1405";
const OFFICER = `${PREFIX}officer`;
const LODGE = `${PREFIX}lodge`;
const SEASON = `${PREFIX}season`;
const BEDS = 20;
const NIGHT_CENTS = 5_000;
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const NOW = day("2026-07-01");
const [FRI, SAT, SUN] = ["2026-09-04", "2026-09-05", "2026-09-06"] as const;
const REASON = "Their aunt has the next room.";
const FINE = "I rang their aunt.";
const COMPLETE_PROFILE = {
  phoneCountryCode: "64", phoneAreaCode: "21", phoneNumber: "5550100",
  streetAddressLine1: "1 Test Street", streetCity: "Wellington", streetRegion: "Wellington", streetPostalCode: "6011", streetCountry: "New Zealand",
  postalAddressLine1: "1 Test Street", postalCity: "Wellington", postalRegion: "Wellington", postalPostalCode: "6011", postalCountry: "New Zealand",
  onboardingConfirmedAt: day("2026-06-01"), profileCompletedAt: day("2026-06-01"), detailsConfirmedAt: day("2026-06-01"),
};

let prisma: PrismaClient;
let holder: PrismaClient;
let observer: PrismaClient;
let cron: typeof import("@/lib/cron-confirm-pending");
let settle: typeof import("@/lib/group-settlement");
let webhook: typeof import("@/lib/stripe-webhook-service");
let joinRoute: typeof import("@/app/api/group-bookings/[code]/join/route");
let requestRoute: typeof import("@/app/api/group-bookings/[code]/join-request/route");
let verifyRoute: typeof import("@/app/api/group-bookings/join/verify/[token]/route");
let payRoute: typeof import("@/app/api/pay/[token]/payment-intent/route");
let reviewRoute: typeof import("@/app/api/admin/bookings/[id]/review/route");
let queueRoute: typeof import("@/app/api/admin/booking-reviews/route");
let role: SuiteEnvironmentRoleDeclaration | undefined;
const stripe = inMemoryStripe(PREFIX);

type Group = { id: string; code: string; organiserId: string; organiserBookingId: string };
type Guest = { firstName: string; lastName: string; ageTier: AgeTier };
const KID: Guest = { firstName: "Mia", lastName: "Reid", ageTier: "CHILD" };
const DAD: Guest = { firstName: "Tom", lastName: "Reid", ageTier: "ADULT" };

async function clean(): Promise<void> {
  const ids = (await prisma.booking.findMany({ where: { lodgeId: LODGE }, select: { id: true } })).map(({ id }) => id);
  const bookingId = { in: ids };
  const groups = { in: (await prisma.groupBooking.findMany({ where: { organiserBookingId: bookingId }, select: { id: true } })).map(({ id }) => id) };
  const memberId = { in: [
    ...(await prisma.member.findMany({ where: { OR: [{ email: { startsWith: PREFIX } }, { bookings: { some: { id: bookingId } } }] }, select: { id: true } })).map(({ id }) => id),
  ] };
  const payments = (await prisma.payment.findMany({ where: { bookingId }, select: { id: true } })).map(({ id }) => id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: bookingId }, { memberId }, { actorMemberId: memberId }, { subjectMemberId: memberId }] } });
  await prisma.owedNotice.deleteMany({ where: { subjectId: bookingId } });
  await prisma.processedWebhookEvent.deleteMany({ where: { eventId: { startsWith: `evt_${PREFIX}` } } });
  await prisma.emailLog.deleteMany({ where: { OR: [{ bookingId }, { to: { startsWith: PREFIX } }] } });
  await prisma.paymentLink.deleteMany({ where: { bookingId } });
  await releaseBookingFinancialHistoryForTeardown(prisma, ids);
  await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [...ids, ...payments] } } });
  await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId } });
  await prisma.manualRefundTask.deleteMany({ where: { bookingId } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId } });
  await prisma.hostingCoverageIncident.deleteMany({ where: { bookingId } });
  await prisma.bedAllocation.deleteMany({ where: { bookingId } });
  await prisma.payment.updateMany({ where: { bookingId }, data: { settledByTransactionId: null } });
  await prisma.paymentTransaction.deleteMany({ where: { paymentId: { in: payments } } });
  await prisma.payment.deleteMany({ where: { bookingId } });
  await prisma.bookingGuestNightAdjustment.deleteMany({ where: { bookingId } });
  await prisma.groupBookingSettlement.deleteMany({ where: { groupBookingId: groups } });
  await prisma.groupBookingJoin.deleteMany({ where: { groupBookingId: groups } });
  await prisma.groupBooking.deleteMany({ where: { id: groups } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId } });
  await prisma.booking.updateMany({ where: { id: bookingId }, data: { parentBookingId: null } });
  await prisma.booking.deleteMany({ where: { id: bookingId } });
  await prisma.adultMemberHostingPolicy.deleteMany({ where: { OR: [{ lodgeId: LODGE }, { lodgeId: null }] } });
  await prisma.familyGroupMember.deleteMany({ where: { memberId } });
  await prisma.familyGroup.deleteMany({ where: { name: { startsWith: PREFIX } } });
  await prisma.memberSubscription.deleteMany({ where: { memberId } });
  await prisma.member.updateMany({ where: { id: memberId }, data: { detailsConfirmedByMemberId: null } });
  await prisma.member.deleteMany({ where: { id: memberId, NOT: { id: OFFICER } } });
}

const address = () => `${PREFIX}${randomUUID()}@example.invalid`;
async function newMember(firstName: string, ageTier: AgeTier = "ADULT"): Promise<string> {
  const { id } = await prisma.member.create({ data: {
    email: address(), passwordHash: "not-a-password", firstName, lastName: "Reid", ageTier, role: Role.USER, canLogin: ageTier === "ADULT",
    dateOfBirth: day(ageTier === "ADULT" ? "1980-01-01" : "2017-01-01"), emailVerified: true, ...COMPLETE_PROFILE,
  } });
  await prisma.member.update({ where: { id }, data: { detailsConfirmedByMemberId: id } });
  if (ageTier === "ADULT") await prisma.memberAccessRole.create({ data: { memberId: id, role: "USER" } });
  return id;
}

/** Someone's paid stay, Friday and Saturday night, opened as a group. The organiser is an adult who stays both nights. */
async function newGroup(paymentMode: "EACH_PAYS_OWN" | "ORGANISER_PAYS" = "EACH_PAYS_OWN"): Promise<Group> {
  const organiserId = await newMember("Olive");
  const { id: organiserBookingId } = await prisma.booking.create({ data: {
    memberId: organiserId, lodgeId: LODGE, checkIn: day(FRI), checkOut: day(SUN), status: "PAID", totalPriceCents: 2 * NIGHT_CENTS, finalPriceCents: 2 * NIGHT_CENTS,
    guests: { create: [{ firstName: "Olive", lastName: "Reid", ageTier: "ADULT", isMember: true, memberId: organiserId, stayStart: day(FRI), stayEnd: day(SUN), priceCents: 2 * NIGHT_CENTS,
      nights: { create: [FRI, SAT].map((night) => ({ stayDate: day(night), priceCents: NIGHT_CENTS, priceSource: "SOLD" as const })) } }] },
  } });
  const code = randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase();
  const { id } = await prisma.groupBooking.create({ data: { organiserBookingId, organiserMemberId: organiserId, joinCode: code, paymentMode } });
  return { id, code, organiserId, organiserBookingId };
}

const asOfficer = () => { raceSession.current = { user: { id: OFFICER, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } }; };
const asMember = (id: string) => { raceSession.current = { user: { id, role: "USER", accessRoles: [{ role: "USER" }], canLogin: true } }; };
const send = (method: string, body: unknown, url = "http://localhost/api") =>
  new NextRequest(url, { method, headers: { "content-type": "application/json", "x-forwarded-for": `2001:db8:${randomUUID().slice(9, 23).replaceAll("-", ":")}::1` }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) });
const answer = async (response: Response) => ({ http: response.status, body: (await response.json()) as Record<string, any> });

/** A signed-in parent and their child, who is a member too. */
async function family() {
  const [parentId, kidId] = [await newMember("Tom"), await newMember("Mia", "CHILD")];
  await prisma.member.update({ where: { id: kidId }, data: { detailsConfirmedByMemberId: parentId } });
  await prisma.familyGroup.create({ data: { name: `${PREFIX}${randomUUID()}`, memberships: { create: [{ memberId: parentId }, { memberId: kidId }] } } });
  return { parentId, kid: { ...KID, isMember: true, memberId: kidId }, parent: { ...DAD, isMember: true, memberId: parentId } };
}
const memberJoins = async (group: Group, memberId: string, guests: object[], extra: object = {}) => {
  asMember(memberId);
  return answer(await joinRoute.POST(send("POST", { guests, ...extra }), { params: Promise.resolve({ code: group.code }) }));
};
const signUp = async (group: Group, guests: Guest[], extra: object = {}, contactEmail = address()) =>
  answer(await requestRoute.POST(send("POST", { contactFirstName: "Tom", contactLastName: "Reid", contactEmail, guests, ...extra }), { params: Promise.resolve({ code: group.code }) }));
/** The link in the last sign-up email. */
const confirmToken = () => mail.sent.map(({ html }) => /\/join\/verify\/([a-f0-9]{64})/.exec(html)?.[1]).filter(Boolean).at(-1)!;
const confirm = async (token: string) =>
  answer(await verifyRoute.POST(send("POST", null), { params: Promise.resolve({ token }) }));
const payLinksEmailed = () => mail.sent.flatMap(({ html }) => /\/pay\/([a-f0-9]{64})/.exec(html)?.[1] ?? []);
const openLink = async (token: string) => answer(await payRoute.POST(send("POST", {}), { params: Promise.resolve({ token }) }));

/** Signed up with a gap, shown the dates, gone on, and confirmed. */
async function waitingSignUp(group: Group, guests: Guest[] = [KID]) {
  expect(await signUp(group, guests, { adultSupervisionNights: [FRI, SAT] })).toMatchObject({ http: 201 });
  const token = confirmToken();
  const reply = await confirm(token);
  expect(reply, JSON.stringify(reply.body)).toMatchObject({ http: 201, body: { outcome: "waiting" } });
  return { token, bookingId: reply.body.bookingId as string };
}
/** Confirmed while the lodge allowed it, so on hold with a payment link and never judged: a join from before the upgrade. */
async function joinedBefore(group: Group, guests: Guest[] = [KID]) {
  await choose("DISABLED");
  expect(await signUp(group, guests)).toMatchObject({ http: 201 });
  const reply = await confirm(confirmToken());
  expect(reply).toMatchObject({ http: 201, body: { outcome: "created" } });
  await prisma.adultMemberHostingPolicy.deleteMany({ where: { scopeKey: "club-wide" } });
  return { bookingId: reply.body.bookingId as string, link: reply.body.payToken as string };
}

async function card(bookingId: string) {
  asOfficer();
  const listed = await answer(await queueRoute.GET(send("GET", null, `http://localhost/api?status=PENDING&bookingId=${bookingId}`)));
  return listed.body.data[0]?.reviewCard as { key: string; reasonRequired: boolean; uncoveredNights: Array<{ name: string; nights: string[] }> };
}
const decide = async (bookingId: string, { key, ...body }: { key?: string; status?: string; adminNotes?: string } = {}) => {
  const reviewKey = key ?? (await card(bookingId)).key;
  asOfficer();
  return answer(await reviewRoute.PATCH(send("PATCH", { status: "APPROVED", adminNotes: FINE, reviewKey, ...body }), { params: Promise.resolve({ id: bookingId }) }));
};
const read = (id: string) => prisma.booking.findUniqueOrThrow({ where: { id }, include: { payment: true, paymentLinks: true, guests: true } });
/** An email sent after the reply: given longer than Vitest's one second, for a busy machine. */
const eventually = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 15_000 });
const officerEmails = () => prisma.emailLog.count({ where: { templateName: "admin-booking-review-waiting", to: `${OFFICER}@example.invalid` } });
/** What officers were sent. The log row counted above is written just before the send, so this waits for the email. */
const officerEmailSent = () => vi.waitFor(() => {
  const sent = mail.sent.find(({ to }) => to.includes(OFFICER));
  if (!sent) throw new Error("no officers' email sent yet");
  return sent.html;
}, { timeout: 15_000 });
const newBookingEmails = () => prisma.emailLog.count({ where: { templateName: "admin-new-booking", to: `${OFFICER}@example.invalid` } });
const approvalEmail = async () => (await eventually(async () => {
  const sent = mail.sent.filter(({ html }) => /has approved your booking/.test(html));
  expect(sent.length).toBeGreaterThan(0);
  return sent;
})).at(-1)!.html;
const choose = (supervisionMode: "DISABLED" | "ADMIN_REVIEW_REQUIRED") =>
  prisma.adultMemberHostingPolicy.create({ data: { scopeKey: "club-wide", mode: "DISABLED", capacityMode: "NO_HOLD", supervisionMode } });

const NO_REVIEW = { requiresAdminReview: false, adminReviewStatus: null, adultSupervisionEvidence: null };
const OPEN = { requiresAdminReview: true, adminReviewStatus: "PENDING" };
const nothingBooked = async (group: Group) => {
  expect(await prisma.booking.count({ where: { parentBookingId: group.organiserBookingId } })).toBe(0);
  expect(await prisma.owedNotice.count({ where: { kind: "booking-review-waiting-officers" } })).toBe(0);
};

/** Two writers in a fixed order: a third connection holds the key both need, and lets them go. */
async function inOrder<First, Second>(first: () => Promise<First>, second: () => Promise<Second>, hold: (tx: Prisma.TransactionClient) => Promise<unknown> = (tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`): Promise<[First, Second]> {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let holding!: (pid: number) => void;
  const heldBy = new Promise<number>((resolve) => { holding = resolve; });
  const blocker = holder.$transaction(async (tx) => {
    await hold(tx);
    holding(await backendPid(tx));
    await released;
  }, { maxWait: 10_000, timeout: 30_000 });
  const pid = await heldBy;
  const running: Array<Promise<unknown>> = [];
  try {
    running.push(first());
    await untilBlockedBy(observer, [pid]);
    running.push(second());
    await untilBlockedBy(observer, [pid], 2);
  } finally {
    release();
    await blocker;
    await Promise.allSettled(running);
  }
  return (await Promise.all(running)) as [First, Second];
}

(RUN ? describe : describe.skip)("ALP-1405 joining a group with a child's night and no adult, real PostgreSQL", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "ALP-1405 joining with no adult");
    process.env.DATABASE_URL = RACE_DB_URL;
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    ({ prisma } = await import("@/lib/prisma"));
    cron = await import("@/lib/cron-confirm-pending");
    settle = await import("@/lib/group-settlement");
    webhook = await import("@/lib/stripe-webhook-service");
    joinRoute = await import("@/app/api/group-bookings/[code]/join/route");
    requestRoute = await import("@/app/api/group-bookings/[code]/join-request/route");
    verifyRoute = await import("@/app/api/group-bookings/join/verify/[token]/route");
    payRoute = await import("@/app/api/pay/[token]/payment-intent/route");
    reviewRoute = await import("@/app/api/admin/bookings/[id]/review/route");
    queueRoute = await import("@/app/api/admin/booking-reviews/route");
    const [{ PrismaClient: SeparateClient }, { createPrismaPgAdapter }] = await Promise.all([import("@prisma/client"), import("@/lib/prisma-adapter")]);
    const separate = (name: string) => {
      const url = new URL(RACE_DB_URL);
      url.searchParams.set("application_name", `${PREFIX}-${name}`);
      return releaseOnDisconnect(new SeparateClient<Prisma.PrismaClientOptions>({ adapter: createPrismaPgAdapter(url.toString()) }));
    };
    holder = separate("holder");
    observer = separate("observer");
    await clean();
    await prisma.member.upsert({ where: { id: OFFICER }, create: {
      id: OFFICER, email: `${OFFICER}@example.invalid`, passwordHash: "not-a-password", firstName: "Review", lastName: "Officer", ageTier: "ADULT", role: Role.ADMIN, canLogin: true,
    }, update: {} });
    await prisma.memberAccessRole.upsert({ where: { memberId_role: { memberId: OFFICER, role: "ADMIN" } }, create: { memberId: OFFICER, role: "ADMIN" }, update: {} });
    await prisma.lodge.upsert({ where: { id: LODGE }, create: { id: LODGE, name: "Join proof", slug: LODGE }, update: { active: true } });
    await prisma.lodgeSettings.upsert({ where: { id: LODGE }, create: { id: LODGE, lodgeId: LODGE, capacity: BEDS }, update: { capacity: BEDS } });
    await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON } });
    await prisma.season.deleteMany({ where: { id: SEASON } });
    const types = await prisma.membershipType.findMany({ select: { id: true } });
    await prisma.season.create({ data: {
      id: SEASON, lodgeId: LODGE, name: "Join proof", type: "WINTER", startDate: day("2026-06-01"), endDate: day("2026-10-31"), active: true,
      membershipTypeRates: { create: types.map(({ id }) => ({ membershipTypeId: id, ageTier: null, pricePerNightCents: NIGHT_CENTS })) },
    } });
  }, 120_000);
  beforeEach(async () => {
    vi.setSystemTime(NOW);
    stripe.install();
    mail.sent.length = 0;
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
      await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON } });
      await prisma.season.deleteMany({ where: { id: SEASON } });
      await prisma.lodgeSettings.deleteMany({ where: { id: LODGE } });
      await prisma.lodge.deleteMany({ where: { id: LODGE } });
      await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER } });
      await prisma.member.deleteMany({ where: { id: OFFICER } });
      await Promise.all([holder?.$disconnect(), observer?.$disconnect()]);
    } finally {
      role?.restore();
    }
  });

  describe("signing up with no login", () => {
    it("sign-up answers a known and an unknown email the same, and names no child", async () => {
      const group = await newGroup();
      const { email: known } = await prisma.member.findUniqueOrThrow({ where: { id: await newMember("Kay") } });
      const asked = [await signUp(group, [KID], {}, known), await signUp(group, [KID])];
      expect(asked[0]).toEqual(asked[1]);
      expect(asked[0]).toMatchObject({ http: 409, body: { code: "ADULT_SUPERVISION_CONFIRM_REQUIRED", adultSupervision: { nights: [FRI, SAT] } } });
      expect(JSON.stringify(asked)).not.toMatch(/Mia|Reid/);
      expect([await prisma.groupBookingJoin.count({ where: { groupBookingId: group.id } }), mail.sent.length]).toEqual([0, 0]);
      const goesOn = { adultSupervisionNights: [FRI, SAT] };
      const after = [await signUp(group, [KID], goesOn, known), await signUp(group, [KID], goesOn)];
      expect(after[0]).toEqual(after[1]);
      expect(after[0]).toMatchObject({ http: 201 });
      expect(await prisma.groupBookingJoin.count({ where: { groupBookingId: group.id } })).toBe(1);
    });

    it("dates other than the ones shown are asked about again", async () => {
      const group = await newGroup();
      for (const adultSupervisionNights of [[FRI], [FRI, SUN], [FRI, SAT, SUN], []]) {
        expect(await signUp(group, [KID], { adultSupervisionNights })).toMatchObject({ http: 409, body: { adultSupervision: { nights: [FRI, SAT] } } });
      }
      expect(await prisma.groupBookingJoin.count({ where: { groupBookingId: group.id } })).toBe(0);
    });

    it.each([["an adult is coming too", [DAD, KID], false], ["the lodge allows it", [KID], true]] as const)("goes on as before when %s", async (_, guests, off) => {
      if (off) await choose("DISABLED");
      const group = await newGroup();
      expect(await signUp(group, [...guests])).toMatchObject({ http: 201 });
      const reply = await confirm(confirmToken());
      expect(reply).toMatchObject({ http: 201, body: { outcome: "created", payToken: expect.any(String), priceCents: guests.length * 2 * NIGHT_CENTS } });
      const booking = await read(reply.body.bookingId);
      expect(booking).toMatchObject({ status: "PENDING", ...NO_REVIEW, paymentLinks: [{ revokedAt: null }] });
      expect(await prisma.owedNotice.count({ where: { subjectId: booking.id } })).toBe(0);
      expect(await officerEmails()).toBe(0);
      expect(await openLink(reply.body.payToken)).toMatchObject({ http: 200, body: { clientSecret: expect.any(String) } });
      expect(await confirm(confirmToken())).toMatchObject({ http: 200, body: { outcome: "already_done", standing: "payable" } });
    });
  });

  describe("confirming a sign-up with a gap", () => {
    it("waits with its beds: no payment link, no link email, one email to officers, though the organiser is an adult", async () => {
      const group = await newGroup();
      const { bookingId } = await waitingSignUp(group);
      const booking = await read(bookingId);
      expect(booking).toMatchObject({
        status: "AWAITING_REVIEW", ...OPEN, paymentLinks: [], payment: null,
        memberReviewJustification: expect.stringMatching(/^Automatic: /),
        adultSupervisionEvidence: { uncovered: [{ guestId: booking.guests[0]!.id, nights: [FRI, SAT] }] },
      });
      await eventually(async () => expect(await officerEmails()).toBe(1));
      expect(payLinksEmailed()).toEqual([]);
      const toOfficers = await officerEmailSent();
      expect(toOfficers).toMatch(/Someone joined a group booking/);
      expect(toOfficers).toMatch(/It keeps its beds while it waits/);
      expect(toOfficers).not.toMatch(/Automatic:|Mia/);
      const { checkCapacityForGuestRanges } = await import("@/lib/capacity");
      const nights = (await checkCapacityForGuestRanges(LODGE, day(FRI), day(SUN), [], undefined, prisma)).nightDetails;
      expect(nights.map(({ occupiedBeds }) => occupiedBeds)).toEqual([2, 2]);
    });

    it("the link says where it stands each time: waiting, payable, paid, and ended when declined", async () => {
      const group = await newGroup();
      const first = await waitingSignUp(group);
      const standing = async (token: string) => (await confirm(token)).body;
      expect(await standing(first.token)).toMatchObject({ outcome: "already_done", standing: "waiting" });
      await decide(first.bookingId);
      expect(await standing(first.token)).toMatchObject({ standing: "payable" });
      await prisma.booking.update({ where: { id: first.bookingId }, data: { status: "PAID" } });
      expect(await standing(first.token)).toMatchObject({ standing: "paid" });
      const second = await waitingSignUp(group);
      expect(await decide(second.bookingId, { status: "REJECTED" })).toMatchObject({ http: 200 });
      expect(await standing(second.token)).toMatchObject({ standing: "ended" });
      expect(await read(second.bookingId)).toMatchObject({ status: "CANCELLED" });
    });

    it("the lodge's choice at the confirm decides, not the one at sign-up", async () => {
      const group = await newGroup();
      await choose("DISABLED");
      await signUp(group, [KID]);
      await prisma.adultMemberHostingPolicy.deleteMany({ where: { scopeKey: "club-wide" } });
      expect(await confirm(confirmToken())).toMatchObject({ body: { outcome: "waiting" } });
    });

    it("the page is told the dates only while the link is live and unused, and then where the booking stands", async () => {
      const { resolveGroupJoinLinkState } = await import("@/lib/group-join-link-state");
      const group = await newGroup();
      await signUp(group, [KID], { adultSupervisionNights: [FRI, SAT] });
      const token = confirmToken();
      expect(await resolveGroupJoinLinkState(token)).toEqual({ standing: null, noAdultNights: [FRI, SAT] });
      vi.setSystemTime(day("2026-07-04"));
      expect(await resolveGroupJoinLinkState(token)).toEqual({ standing: null, noAdultNights: [] });
      vi.setSystemTime(NOW);
      await confirm(token);
      expect(await resolveGroupJoinLinkState(token)).toEqual({ standing: "waiting", noAdultNights: [] });
      expect(await resolveGroupJoinLinkState("f".repeat(64))).toEqual({ standing: null, noAdultNights: [] });
    });

    it("once approved, the approval emails the payment link, and the joiner pays by it", async () => {
      const group = await newGroup();
      const { bookingId } = await waitingSignUp(group);
      expect(await decide(bookingId)).toMatchObject({ http: 200, body: { approvalEmail: "sent" } });
      expect(await read(bookingId)).toMatchObject({ status: "PAYMENT_PENDING", adminReviewStatus: "APPROVED", adminReviewNotes: FINE });
      expect(await approvalEmail()).toMatch(/beds are not held until you pay/);
      const [link, ...more] = payLinksEmailed();
      expect(more.every((other) => other === link)).toBe(true);
      const offered = await openLink(link!);
      expect(offered).toMatchObject({ http: 200, body: { clientSecret: expect.any(String) } });
      stripe.capture(offered.body.paymentIntentId);
      await webhook.processStripeWebhookEvent(stripe.succeededEvent(offered.body.paymentIntentId));
      expect(await read(bookingId)).toMatchObject({ status: "PAID", adminReviewStatus: "APPROVED", payment: { status: "SUCCEEDED", amountCents: 2 * NIGHT_CENTS } });
    });
  });

  it("a free place approved for someone with no login is booked, not left waiting to be paid", async () => {
    const { id: membershipTypeId } = await prisma.membershipType.findUniqueOrThrow({ where: { key: "NON_MEMBER" } });
    await prisma.membershipTypeSeasonRate.create({ data: { seasonId: SEASON, membershipTypeId, ageTier: "CHILD", pricePerNightCents: 0 } });
    try {
      const { token, bookingId } = await waitingSignUp(await newGroup());
      expect(await read(bookingId)).toMatchObject({ finalPriceCents: 0, payment: null });
      expect(await decide(bookingId)).toMatchObject({ http: 200, body: { booked: true } });
      expect(await read(bookingId)).toMatchObject({ status: "PAID", payment: { amountCents: 0, status: "SUCCEEDED" }, paymentLinks: [] });
      expect((await confirm(token)).body).toMatchObject({ standing: "paid" });
    } finally {
      await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON, ageTier: "CHILD" } });
    }
  });

  describe("a payment link sent before approval", () => {
    it("a joiner with no login cannot pay by a link sent before approval", async () => {
      const { bookingId, link } = await joinedBefore(await newGroup());
      expect(await openLink(link)).toMatchObject({ http: 409, body: { error: expect.stringMatching(/^An officer needs to look at this booking/) } });
      expect(stripe.intents.size).toBe(0);
      expect(await read(bookingId)).toMatchObject({ status: "PENDING", ...OPEN });
      await eventually(async () => expect(await officerEmails()).toBe(1));
      expect(await officerEmailSent()).toMatch(/went to pay for their place/);
      expect(await openLink(link)).toMatchObject({ http: 409 });
      expect(await officerEmails()).toBe(1);

      await decide(bookingId);
      const replacement = payLinksEmailed().at(-1)!;
      expect(replacement).not.toBe(link);
      expect(await openLink(link)).toMatchObject({ http: 410 });
      expect(await openLink(replacement)).toMatchObject({ http: 200, body: { clientSecret: expect.any(String) } });
    });

    it.each([["an adult is coming too", [DAD, KID], false], ["the lodge allows it", [KID], true]] as const)("still pays when %s", async (_, guests, off) => {
      const { bookingId, link } = await joinedBefore(await newGroup(), [...guests]);
      if (off) await choose("DISABLED");
      expect(await openLink(link)).toMatchObject({ http: 200, body: { clientSecret: expect.any(String) } });
      expect(await read(bookingId)).toMatchObject({ status: "PENDING", ...NO_REVIEW });
    });

    it("is not handed back a card payment started before the lodge asked", async () => {
      const { link } = await joinedBefore(await newGroup());
      await choose("DISABLED");
      expect(await openLink(link)).toMatchObject({ http: 200 });
      await prisma.adultMemberHostingPolicy.deleteMany({ where: { scopeKey: "club-wide" } });
      expect(await openLink(link)).toMatchObject({ http: 409, body: { code: "OPEN_REVIEW_BLOCKS_PAYMENT" } });
    });

    it("a card form opened just before the review still records its payment, and nothing is refunded", async () => {
      const { bookingId, link } = await joinedBefore(await newGroup());
      await choose("DISABLED");
      const { body: { paymentIntentId } } = await openLink(link);
      await prisma.adultMemberHostingPolicy.deleteMany({ where: { scopeKey: "club-wide" } });
      expect(await openLink(link)).toMatchObject({ http: 409 });
      stripe.capture(paymentIntentId);
      await webhook.processStripeWebhookEvent(stripe.succeededEvent(paymentIntentId));
      expect(await read(bookingId)).toMatchObject({ status: "PAID", ...OPEN, payment: { status: "SUCCEEDED", amountCents: 2 * NIGHT_CENTS } });
      expect(stripe.refunds).toEqual([]);
      expect(await prisma.manualRefundTask.count({ where: { bookingId } })).toBe(0);
    });

    it("a payment taken and not yet recorded is recorded by the link, not refused", async () => {
      const { bookingId, link } = await joinedBefore(await newGroup());
      await choose("DISABLED");
      const { body: { paymentIntentId } } = await openLink(link);
      await prisma.adultMemberHostingPolicy.deleteMany({ where: { scopeKey: "club-wide" } });
      stripe.capture(paymentIntentId);
      expect(await openLink(link)).toMatchObject({ http: 200, body: { alreadyPaid: true } });
      expect(await read(bookingId)).toMatchObject({ status: "PAID", ...NO_REVIEW });
    });
  });

  describe("a signed-in member", () => {
    it("is shown the nights by name and nothing is booked, then sends it with a reason: waiting, beds held, nothing to pay, one email", async () => {
      const [group, { parentId, kid }] = [await newGroup(), await family()];
      expect(await memberJoins(group, parentId, [kid])).toMatchObject({ http: 409, body: {
        code: "ADULT_SUPERVISION_CONFIRM_REQUIRED", error: expect.stringMatching(/Nothing has been booked/),
        adultSupervision: { nights: [FRI, SAT], children: [{ name: "Mia Reid", nights: [FRI, SAT] }] },
      } });
      await nothingBooked(group);
      const joined = await memberJoins(group, parentId, [kid], { adultSupervisionReason: REASON });
      expect(joined, JSON.stringify(joined.body)).toMatchObject({ http: 201, body: { status: "AWAITING_REVIEW", requiresPayment: false } });
      expect(await read(joined.body.bookingId)).toMatchObject({ status: "AWAITING_REVIEW", ...OPEN, payment: null, memberReviewJustification: REASON });
      await eventually(async () => expect(await officerEmails()).toBe(1));
      expect(await newBookingEmails()).toBe(0);
      expect(await officerEmailSent()).toContain(REASON);
    });

    it.each([["an adult is coming too", false], ["the lodge allows it", true]] as const)("joins as before when %s", async (_, off) => {
      if (off) await choose("DISABLED");
      const [group, { parentId, kid, parent }] = [await newGroup(), await family()];
      const joined = await memberJoins(group, parentId, off ? [kid] : [parent, kid]);
      expect(joined, JSON.stringify(joined.body)).toMatchObject({ http: 201, body: { status: "PAYMENT_PENDING", requiresPayment: true } });
      expect(await read(joined.body.bookingId)).toMatchObject(NO_REVIEW);
      await eventually(async () => expect(await newBookingEmails()).toBe(1));
      expect(await officerEmails()).toBe(0);
    });

    it("a reason that arrives with every night covered sends and books nothing", async () => {
      const [group, { parentId, kid, parent }] = [await newGroup(), await family()];
      expect(await memberJoins(group, parentId, [parent, kid], { adultSupervisionReason: REASON })).toMatchObject({ http: 409, body: { code: "ADULT_SUPERVISION_NIGHTS_COVERED" } });
      await nothingBooked(group);
    });

    it("an officer cannot approve a waiting joiner without their own reason", async () => {
      const [group, { parentId, kid }] = [await newGroup(), await family()];
      const { body: { bookingId } } = await memberJoins(group, parentId, [kid], { adultSupervisionReason: REASON });
      expect(await card(bookingId)).toMatchObject({ reasonRequired: true, uncoveredNights: [{ name: "Mia Reid", nights: [FRI, SAT] }] });
      const before = await read(bookingId);
      for (const adminNotes of ["", "   "]) {
        expect(await decide(bookingId, { adminNotes })).toMatchObject({ http: 400, body: { error: expect.stringMatching(/Add admin notes/) } });
      }
      expect(await read(bookingId)).toEqual(before);
      expect(await decide(bookingId)).toMatchObject({ http: 200 });
      expect(await read(bookingId)).toMatchObject({ status: "PAYMENT_PENDING", adminReviewStatus: "APPROVED", adminReviewNotes: FINE, adminReviewedById: OFFICER });
      expect(await approvalEmail()).toMatch(/You can now complete payment/);
    });

    it("with an adult added while it waits, an officer still releases it, and needs no reason", async () => {
      const [group, { parentId, kid }] = [await newGroup(), await family()];
      const { body: { bookingId } } = await memberJoins(group, parentId, [kid], { adultSupervisionReason: REASON });
      await prisma.bookingGuest.create({ data: { bookingId, firstName: "Tom", lastName: "Reid", ageTier: "ADULT", isMember: false, stayStart: day(FRI), stayEnd: day(SUN), priceCents: 0,
        nights: { create: [FRI, SAT].map((night) => ({ stayDate: day(night), priceCents: 0, priceSource: "SOLD" as const })) } } });
      expect(await card(bookingId)).toMatchObject({ reasonRequired: false, uncoveredNights: [] });
      expect((await read(bookingId)).status).toBe("AWAITING_REVIEW");
      expect(await decide(bookingId, { adminNotes: "" })).toMatchObject({ http: 200 });
    });
  });

  describe("a group its organiser pays for", () => {
    async function twoJoiners() {
      const [group, waits, comes] = [await newGroup("ORGANISER_PAYS"), await family(), await family()];
      const waiting = await memberJoins(group, waits.parentId, [waits.kid], { adultSupervisionReason: REASON });
      expect(waiting).toMatchObject({ http: 201, body: { status: "AWAITING_REVIEW", organiserSettled: true } });
      const ready = await memberJoins(group, comes.parentId, [comes.parent]);
      return { group, waiting: waiting.body.bookingId as string, ready: ready.body.bookingId as string };
    }
    const organiserPays = async (group: Group) => {
      const started = await settle.createGroupSettlementIntent(group.code, group.organiserId);
      if (started.outcome !== "ready") throw new Error(`the organiser's payment did not start: ${started.outcome}`);
      const [intent] = [...stripe.intents.values()].slice(-1);
      stripe.capture(intent!.id);
      return { amountCents: started.amountCents, apply: () => webhook.processStripeWebhookEvent(stripe.succeededEvent(intent!.id)) };
    };

    it("cancelling the group releases a waiting joiner's beds, ends the review and tells them once", async () => {
      const { settleGroupBookingOnOrganiserCancel } = await import("@/lib/group-cancel");
      const { checkCapacityForGuestRanges } = await import("@/lib/capacity");
      const group = await newGroup("ORGANISER_PAYS");
      const { parentId, kid } = await family();
      const { body: { bookingId } } = await memberJoins(group, parentId, [kid], { adultSupervisionReason: REASON });
      const { email } = await prisma.member.findUniqueOrThrow({ where: { id: parentId } });
      const { key } = await card(bookingId);
      const occupied = async () => (await checkCapacityForGuestRanges(LODGE, day(FRI), day(SUN), [], undefined, prisma)).nightDetails.map(({ occupiedBeds }) => occupiedBeds);
      await prisma.booking.update({ where: { id: group.organiserBookingId }, data: { status: "CANCELLED" } });
      expect(await occupied()).toEqual([1, 1]);
      const cancel = () => settleGroupBookingOnOrganiserCancel(group.organiserBookingId, group.organiserId, "127.0.0.1", CLUB_FORMAT_TEST);
      await cancel();
      expect(await read(bookingId)).toMatchObject({ status: "CANCELLED", adminReviewStatus: "PENDING", payment: null });
      expect(await occupied()).toEqual([0, 0]);
      expect(await card(bookingId)).toBeUndefined();
      expect((await decide(bookingId, { key })).http).toBe(409);
      await cancel();
      await eventually(async () => expect(await prisma.emailLog.findMany({
        where: { bookingId, to: email, templateName: "booking-cancelled" }, select: { status: true },
      })).toEqual([{ status: "SENT" }]));
    });

    it("a joiner waiting for an officer is on no organiser bill", async () => {
      const { group, waiting, ready } = await twoJoiners();
      const paid = await organiserPays(group);
      expect(paid.amountCents).toBe(2 * NIGHT_CENTS);
      await paid.apply();
      expect((await read(ready)).status).toBe("PAID");
      expect(await read(waiting)).toMatchObject({ status: "AWAITING_REVIEW", ...OPEN, organiserSettled: false, payment: null });
    });

    it("a joiner approved before the organiser pays is on the bill, and is sent no payment request", async () => {
      const { group, waiting } = await twoJoiners();
      await decide(waiting);
      const html = await approvalEmail();
      expect(html).toMatch(/View Booking/);
      expect(html).not.toMatch(/complete payment|Complete Payment|\/pay\//);
      expect((await organiserPays(group)).amountCents).toBe(4 * NIGHT_CENTS);
    });

    it("a joiner approved after the organiser paid is asked to pay", async () => {
      const { group, waiting } = await twoJoiners();
      await (await organiserPays(group)).apply();
      await decide(waiting);
      expect(await read(waiting)).toMatchObject({ status: "PAYMENT_PENDING", organiserSettled: false });
      expect(await approvalEmail()).toMatch(/You can now complete payment/);
    });

    it("an approval and the organiser's payment landing together, in either order, charge the organiser for the bill they saw", async () => {
      for (const order of ["approval first", "payment first"]) {
        const { group, waiting, ready } = await twoJoiners();
        const paid = await organiserPays(group);
        const { key } = await card(waiting);
        const approve = () => decide(waiting, { key });
        await (order === "approval first" ? inOrder(approve, paid.apply) : inOrder(paid.apply, approve));
        expect((await read(ready)).status, order).toBe("PAID");
        expect(await read(waiting), order).toMatchObject({ status: "PAYMENT_PENDING", adminReviewStatus: "APPROVED", organiserSettled: false, payment: null });
      }
      expect(stripe.refunds).toEqual([]);
    });
  });

  it("a join already paid or approved is never opened again", async () => {
    const paid = await joinedBefore(await newGroup());
    await prisma.booking.update({ where: { id: paid.bookingId }, data: { status: "PAID" } });
    const approved = await joinedBefore(await newGroup());
    await openLink(approved.link);
    await decide(approved.bookingId);
    const before = await Promise.all([read(paid.bookingId), read(approved.bookingId)]);
    expect(await openLink(paid.link)).toMatchObject({ http: 410 });
    expect(await openLink(payLinksEmailed().at(-1)!)).toMatchObject({ http: 200 });
    const review = ({ status, adminReviewStatus, adminReviewedAt, adultSupervisionEvidence }: Awaited<ReturnType<typeof read>>) => ({ status, adminReviewStatus, adminReviewedAt, adultSupervisionEvidence });
    expect((await Promise.all([read(paid.bookingId), read(approved.bookingId)])).map(review)).toEqual(before.map(review));
  });

  describe("two at once", () => {
    it("a double confirm makes one booking, one review and one email", async () => {
      const group = await newGroup();
      await signUp(group, [KID], { adultSupervisionNights: [FRI, SAT] });
      const token = confirmToken();
      const { acquireLodgeCapacityLock } = await import("@/lib/capacity");
      const [first, second] = await inOrder(() => confirm(token), () => confirm(token), (tx) => acquireLodgeCapacityLock(tx, LODGE));
      expect(first).toMatchObject({ http: 201, body: { outcome: "waiting" } });
      expect(second).toMatchObject({ http: 200, body: { outcome: "already_done", standing: "waiting", bookingId: first.body.bookingId } });
      expect(await prisma.booking.count({ where: { parentBookingId: group.organiserBookingId } })).toBe(1);
      await eventually(async () => expect(await officerEmails()).toBe(1));
    });

    it("two approvals: one decides, and one payment link is sent", async () => {
      const { bookingId } = await waitingSignUp(await newGroup());
      const { key } = await card(bookingId);
      const [first, second] = await inOrder(() => decide(bookingId, { key }), () => decide(bookingId, { key }));
      expect([first.http, second.http]).toEqual([200, 409]);
      await approvalEmail();
      expect((await read(bookingId)).paymentLinks).toHaveLength(1);
    });

    it("the old link used beside the approval, in either order, opens no second review and offers no payment before it", async () => {
      for (const order of ["approval first", "link first"]) {
        const { bookingId, link } = await joinedBefore(await newGroup());
        // The hold job has opened the review, and the link was resolved before it did.
        await openLink(link);
        const { key } = await card(bookingId);
        const [use, approve] = [() => openLink(link), () => decide(bookingId, { key })];
        const replies = await Promise.all(order === "approval first" ? [approve(), use()] : [use(), approve()]);
        expect(replies.map(({ http }) => http), order).toContain(200);
        expect(await read(bookingId), order).toMatchObject({ status: "PENDING", adminReviewStatus: "APPROVED" });
      }
    });

    it("the old link used beside the hold job opens one review and sends one email", async () => {
      for (const order of ["job first", "link first"]) {
        const { bookingId, link } = await joinedBefore(await newGroup());
        await prisma.booking.update({ where: { id: bookingId }, data: { nonMemberHoldUntil: day("2026-06-30") } });
        const [use, job] = [() => openLink(link), () => cron.confirmPendingBookings()];
        const before = await officerEmails();
        const [first, second] = await (order === "job first" ? inOrder(job, use) : inOrder(use, job));
        expect(order === "job first" ? second : first, order).toMatchObject({ http: 409, body: { code: "OPEN_REVIEW_BLOCKS_PAYMENT" } });
        expect(await read(bookingId), order).toMatchObject({ status: "PENDING", ...OPEN });
        await eventually(async () => expect(await officerEmails()).toBe(before + 1));
        expect(await prisma.emailLog.count({ where: { bookingId, templateName: "admin-booking-review-waiting" } })).toBeLessThanOrEqual(1);
      }
      expect(stripe.intents.size).toBe(0);
    });
  });
});
