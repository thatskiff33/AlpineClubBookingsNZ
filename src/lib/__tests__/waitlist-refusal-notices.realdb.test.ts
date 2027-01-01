/**
 * ALP-1447 (`INV-CAP-047`) on real PostgreSQL: a waiting member is emailed once
 * for each lodge and rule that stops an offer, from the real offer pass, both
 * real accepts, the real sweep and the real email retry job. Only the mail
 * transport is a double. A stop between the commit and the send is a case whose
 * delivery is switched off.
 *
 * Ordinary Vitest runs skip the file. It owns and cleans its own `s1447` rows.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseBookingFinancialHistoryForTeardown, releaseMemberJournalsForTeardown } from "./support/booking-financial-history-teardown";
import { CLUB_FORMAT_TEST as FORMAT } from "./support/club-format-fixture";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, untilBlockedChain } from "./support/race-lock-waits";

const lockout = vi.hoisted(() => ({ mode: "NO_BLOCK", unreadable: false }));
const fault = vi.hoisted(() => ({ recording: false, stopBeforeSending: false }));
const mail = vi.hoisted(() => ({ refuse: false, sent: [] as { to: string; subject: string; text: string }[] }));
vi.mock("@/lib/stripe", async (o) => (await import("./support/stripe-race-double")).stripeRaceDouble(await o()));
vi.mock("@/lib/environment-delivery-policy", async (o) => ({
  ...((await o()) as object),
  resolveDeliveryPolicy: vi.fn(async () => ({ kind: "allow", grounds: "production", clearance: {} })),
}));
vi.mock("@/lib/email/internal", async (o) => ({
  ...((await o()) as object),
  getEmailTransporter: vi.fn(async () => ({
    transporter: {
      sendMail: async (message: { to: string; subject: string; text: string }) => {
        if (mail.refuse) throw new Error("451 s1447 try later");
        mail.sent.push(message);
        return { messageId: `s1447-${mail.sent.length}` };
      },
    },
    modeLabel: "fake",
    mailService: "s1447 fake",
  })),
}));
vi.mock("@/lib/member-subscription-eligibility", async (o) => ({
  ...((await o()) as object),
  resolveSubscriptionLockoutMode: async () => lockout.mode,
  peekSubscriptionLockoutMode: async () => lockout.mode,
  peekSubscriptionLockoutModeStrict: async () => {
    if (lockout.unreadable) throw new Error("s1447 settings unreadable");
    return lockout.mode;
  },
}));
vi.mock("@/lib/owed-notice/store", async (o) => {
  const real = (await o()) as typeof import("@/lib/owed-notice/store");
  return {
    ...real,
    recordOwedNotices: async (...args: Parameters<typeof real.recordOwedNotices>) => {
      const markers = await real.recordOwedNotices(...args);
      if (fault.recording) throw new Error("s1447 rolled back");
      return markers;
    },
  };
});
vi.mock("@/lib/owed-notice/deliver", async (o) => {
  const real = (await o()) as typeof import("@/lib/owed-notice/deliver");
  return {
    ...real,
    deliverOwedNotice: async (...args: Parameters<typeof real.deliverOwedNotice>) => {
      if (!fault.stopBeforeSending) await real.deliverOwedNotice(...args);
    },
  };
});

const URL_ = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const P = "s1447";
const [A, B, SAM, PAT, OFF] = ["a", "b", "sam", "pat", "off"].map((x) => P + x) as [string, string, string, string, string];
const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
const IN = day("2026-09-01");
const OUT = day("2026-09-03");
const TEMPLATE = "waitlist-offer-blocked";
const HOUR = 60 * 60 * 1000;
let prisma: PrismaClient;
let waitlist: typeof import("@/lib/waitlist");
let drain: typeof import("@/lib/owed-notice/drain");
let retry: typeof import("@/lib/cron-email-retry");
let role: { restore(): void };
let serial = 0;

const pass = (lodgeId: string) => waitlist.processWaitlistForDates({ checkIn: IN, checkOut: OUT, lodgeId }, FORMAT);
const accept = (id: string, who = SAM) => waitlist.confirmWaitlistOffer(id, who, FORMAT);
/** An hour on, past the wait a sweep gives the send right after the commit. */
const sweep = () => drain.drainOwedNotices(new Date(Date.now() + HOUR));
const minStay = (lodgeId: string, minimumNights = 3) =>
  prisma.minimumStayPolicy.create({
    data: { name: "Minimum", startDate: day("2026-08-01"), endDate: day("2026-10-31"), triggerDays: [0, 1, 2, 3, 4, 5, 6], minimumNights, active: true, lodgeId },
  });
const liftMinStay = (lodgeId: string) => prisma.minimumStayPolicy.deleteMany({ where: { lodgeId } });
const cap = (id: string, capacity: number) =>
  prisma.lodgeSettings.upsert({ where: { id }, create: { id, lodgeId: id, capacity }, update: { capacity } });

async function waiting({ who = SAM, lodgeId = A, alternates = [], createdById, noEmails = false, checkOut = OUT }: {
  who?: string; lodgeId?: string; alternates?: string[]; createdById?: string; noEmails?: boolean; checkOut?: Date;
} = {}) {
  serial += 1;
  const nights = Array.from({ length: (checkOut.getTime() - IN.getTime()) / 86_400_000 }, (_, i) => new Date(IN.getTime() + i * 86_400_000));
  const booking = await prisma.booking.create({
    data: {
      id: `${P}bk${serial}`, memberId: who, lodgeId, createdById, noEmails, status: "WAITLISTED",
      checkIn: IN, checkOut, createdAt: new Date(Date.UTC(2026, 5, 1, 0, serial)),
      totalPriceCents: 5000 * nights.length, finalPriceCents: 5000 * nights.length,
      waitlistAlternateLodges: { create: alternates.map((id) => ({ lodgeId: id })) },
      guests: {
        create: [{
          firstName: "Robin", lastName: "Secret", ageTier: "ADULT", isMember: true, memberId: who, stayStart: IN, stayEnd: checkOut,
          priceCents: 5000 * nights.length, nights: { create: nights.map((stayDate) => ({ stayDate, priceCents: 5000 })) },
        }],
      },
    },
  });
  return booking.id;
}
/** A paid guest in a lodge's only bed, so an entry for it can be offered only elsewhere. */
async function full(lodgeId: string) {
  await cap(lodgeId, 1);
  await prisma.booking.update({ where: { id: await waiting({ who: PAT, lodgeId, checkOut: day("2026-09-04") }) }, data: { status: "PAID" } });
}
const status = async (id: string) => (await prisma.booking.findUniqueOrThrow({ where: { id } })).status;
const receipts = async () =>
  (await prisma.waitlistRefusalReceipt.findMany({ where: { booking: { lodgeId: { startsWith: P } } }, orderBy: [{ offeredLodgeId: "asc" }, { refusalCode: "asc" }] }))
    .map(({ offeredLodgeId, refusalCode }) => `${offeredLodgeId} ${refusalCode}`);
const owed = () => prisma.owedNotice.count({ where: { kind: TEMPLATE, subjectId: { startsWith: P } } });
const logs = () => prisma.emailLog.findMany({ where: { templateName: TEMPLATE, to: { startsWith: P } } });
const told = () => mail.sent.filter(({ subject }) => subject.startsWith("Your waitlist place at"));

async function clean() {
  const mine = { startsWith: P };
  const ids = (await prisma.booking.findMany({ where: { lodgeId: mine }, select: { id: true } })).map((b) => b.id);
  const id = { in: ids };
  await releaseBookingFinancialHistoryForTeardown(prisma, ids);
  await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: mine }, { memberId: mine }, { subjectMemberId: mine }] } });
  await prisma.owedNotice.deleteMany({ where: { subjectId: mine } });
  await prisma.emailLog.deleteMany({ where: { OR: [{ to: mine }, { bookingId: mine }] } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId: id } });
  await prisma.bedAllocation.deleteMany({ where: { bookingId: id } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId: mine } });
  await prisma.payment.deleteMany({ where: { bookingId: id } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId: id } });
  await prisma.booking.deleteMany({ where: { id } });
  await prisma.promoRedemption.deleteMany({ where: { bookingId: mine } });
  await prisma.promoCode.deleteMany({ where: { code: mine } });
  await prisma.minimumStayPolicy.deleteMany({ where: { lodgeId: mine } });
  await prisma.memberSubscription.deleteMany({ where: { memberId: mine } });
  await prisma.emailTemplateOverride.deleteMany({ where: { templateName: TEMPLATE } });
}

describe.runIf(process.env.RUN_CONCURRENCY_RACE_TESTS === "1")("waitlist refusal notices", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(URL_, "waitlist refusal notices");
    process.env.DATABASE_URL = URL_;
    role = (await import("./helpers/environment-role")).declareEnvironmentRoleForSuite("non-production");
    ({ prisma } = await import("@/lib/prisma"));
    waitlist = await import("@/lib/waitlist");
    drain = await import("@/lib/owed-notice/drain");
    retry = await import("@/lib/cron-email-retry");
    for (const id of [SAM, PAT, OFF]) {
      await prisma.member.upsert({
        where: { id },
        create: {
          id, email: `${id}@example.org`, passwordHash: "x", firstName: id.slice(5), lastName: "Test", ageTier: "ADULT",
          role: id === OFF ? "ADMIN" : "USER", canLogin: true, dateOfBirth: day("1980-01-01"), emailVerified: true,
        },
        update: {},
      });
    }
    const types = await prisma.membershipType.findMany({ select: { id: true } });
    for (const id of [A, B]) {
      await prisma.lodge.upsert({ where: { id }, create: { id, name: `Lodge ${id} & Sons`, slug: id, active: true }, update: {} });
      await prisma.season.deleteMany({ where: { lodgeId: id } });
      await prisma.season.create({
        data: {
          lodgeId: id, name: "W", type: "WINTER", startDate: day("2026-06-01"), endDate: day("2026-10-31"), active: true,
          membershipTypeRates: { create: types.map((t) => ({ membershipTypeId: t.id, ageTier: null, pricePerNightCents: 5000 })) },
        },
      });
    }
  }, 120_000);
  beforeEach(async () => {
    Object.assign(lockout, { mode: "NO_BLOCK", unreadable: false });
    Object.assign(fault, { recording: false, stopBeforeSending: false });
    mail.refuse = false;
    await clean();
    mail.sent = [];
    for (const id of [A, B]) {
      await cap(id, 2);
      await prisma.lodge.update({ where: { id }, data: { active: true, name: `Lodge ${id} & Sons` } });
    }
  });
  afterAll(async () => {
    await clean();
    const mine = { startsWith: P };
    await releaseMemberJournalsForTeardown(prisma, [SAM, PAT, OFF]);
    await prisma.season.deleteMany({ where: { lodgeId: mine } });
    await prisma.lodgeSettings.deleteMany({ where: { lodgeId: mine } });
    await prisma.lodge.deleteMany({ where: { id: mine } });
    await prisma.member.deleteMany({ where: { id: mine } });
    role?.restore();
    await prisma.$disconnect();
  });

  it("tells only the member, once, when nobody gets an offer, however often the search runs", async () => {
    await minStay(A);
    const sam = await waiting();
    expect(await pass(A)).toEqual({ offeredBookingId: null });
    await pass(A);
    await Promise.all([pass(A), pass(A), pass(A)]);
    await sweep();
    expect(await receipts()).toEqual([`${A} MINIMUM_STAY`]);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]).toMatchObject({ to: `${SAM}@example.org` });
    const text = mail.sent[0]!.text.replace(/\s+/g, " ");
    expect(text).toContain(`Lodge ${A} & Sons cannot offer you a place for 1 to 3 September: its minimum stay is 3 nights, and yours is shorter.`);
    expect(text).toContain("You keep your place in the queue. To change your dates or your party, ask a booking officer.");
    expect(text).toContain(`This is about Lodge ${A} & Sons only.`);
    expect([await owed(), await status(sam)]).toEqual([0, "WAITLISTED"]);
  });

  it("owes one notice when two searches first meet the same member at once", async () => {
    await minStay(A);
    await waiting();
    await Promise.all([pass(A), pass(A)]);
    expect([(await receipts()).length, told().length, (await logs()).length]).toEqual([1, 1, 1]);
  });

  it("tells them again for another lodge and for another reason, and never for one already told", async () => {
    await minStay(A);
    await minStay(B, 5);
    await waiting({ alternates: [B] });
    await pass(A);
    expect(told().map(({ subject }) => subject)).toEqual([expect.stringContaining(`Lodge ${A}`)]);
    await pass(B);
    expect(told().map(({ subject }) => subject)).toEqual([expect.stringContaining(`Lodge ${A}`), expect.stringContaining(`Lodge ${B}`)]);
    expect(told()[1]!.text.replace(/\s+/g, " ")).toContain(`Lodge ${B} & Sons cannot offer you a place for 1 to 3 September: its minimum stay is 5 nights`);

    await liftMinStay(A);
    lockout.mode = "NON_MEMBER_PRICING";
    await pass(A);
    expect(await receipts()).toEqual([`${A} MINIMUM_STAY`, `${A} PAID_UP_ADULT`, `${B} MINIMUM_STAY`]);
    expect(told()).toHaveLength(3);
    const text = told()[2]!.text.replace(/\s+/g, " ");
    expect(text).toContain("this booking needs a paid-up adult member staying with the party.");
    expect(text).not.toMatch(/unpaid|overdue|owes|Robin|Secret|subscription/i);

    lockout.mode = "NO_BLOCK";
    await minStay(A, 4);
    await pass(A);
    expect(told()).toHaveLength(3);
  });

  it("tells them about the blocked lodge only, and their own lodge still offers", async () => {
    await minStay(B);
    await full(A);
    const sam = await waiting({ alternates: [B] });
    await pass(B);
    expect(told()).toHaveLength(1);
    // It promises nothing of the other lodges: one may be blocked too, or never able to offer.
    expect(told()[0]!.text).not.toContain("other lodge");
    await cap(A, 2);
    expect((await pass(A)).offeredBookingId).toBe(sam);
  });

  it("tells the member passed over when the next one is offered the place", async () => {
    await minStay(A);
    const sam = await waiting();
    const pat = await waiting({ who: PAT, checkOut: day("2026-09-04") });
    expect((await pass(A)).offeredBookingId).toBe(pat);
    expect(await status(sam)).toBe("WAITLISTED");
    expect(told().map(({ to }) => to)).toEqual([`${SAM}@example.org`]);
  });

  it("says nothing of their own lodge when the same search offers them another", async () => {
    await minStay(A);
    const sam = await waiting({ alternates: [B] });
    expect((await pass(B)).offeredBookingId).toBe(sam);
    expect([await receipts(), told()]).toEqual([[], []]);
  });

  it("says nothing of a lodge the party could not move to whatever its rule", async () => {
    await minStay(B);
    await full(A);
    const sam = await waiting({ alternates: [B] });
    // Pat agreed to this lodge, and member guests are switched off, so nobody can ask Pat again for B.
    await prisma.bookingGuest.updateMany({ where: { bookingId: sam }, data: { memberId: PAT, consentStatus: "CONFIRMED" } });
    await pass(B);
    expect(await receipts()).toEqual([]);
  });

  it("says nothing of another lodge to an entry with a promo code, which is only offered its own", async () => {
    await minStay(B);
    await full(A);
    const sam = await waiting({ alternates: [B] });
    const code = await prisma.promoCode.create({ data: { code: `${P}PROMO`, description: "x", type: "PERCENTAGE", valueCents: 0, percentOff: 10 } });
    await prisma.promoRedemption.create({ data: { promoCodeId: code.id, bookingId: sam, memberId: SAM, discountCents: 0 } });
    await pass(B);
    expect(await receipts()).toEqual([]);
  });

  it("writes and sends nothing when a page reads the reason", async () => {
    await minStay(A);
    const id = await waiting();
    const { waitlistOfferBlocked } = await import("@/lib/waitlist-offer-blocked");
    const entry = await prisma.booking.findUniqueOrThrow({ where: { id }, include: { guests: { include: { nights: true } } } });
    expect((await waitlistOfferBlocked([entry], day("2026-07-01"))).size).toBe(1);
    expect([await receipts(), await owed(), mail.sent]).toEqual([[], 0, []]);
  });

  it("honours an officer's short stay at its own lodge only", async () => {
    await minStay(A);
    await minStay(B);
    await full(A);
    const sam = await waiting({ alternates: [B], createdById: OFF });
    await pass(B);
    expect(await receipts()).toEqual([`${B} MINIMUM_STAY`]);
    await cap(A, 2);
    expect((await pass(A)).offeredBookingId).toBe(sam);
    expect(told()).toHaveLength(1);
  });

  it("leaves out an entry with No emails on, and withholds one switched on after it was owed", async () => {
    await minStay(A);
    await waiting({ noEmails: true });
    await pass(A);
    expect(await receipts()).toEqual([]);

    fault.stopBeforeSending = true;
    const pat = await waiting({ who: PAT });
    await pass(A);
    await prisma.booking.update({ where: { id: pat }, data: { noEmails: true } });
    await sweep();
    expect(mail.sent).toEqual([]);
    expect(await logs()).toEqual([expect.objectContaining({ bookingId: pat, status: "SKIPPED_NO_EMAILS" })]);
    expect(await owed()).toBe(0);
  });

  describe.each([A, B])("an accept refused at %s", (lodge) => {
    async function offered() {
      if (lodge === B) await full(A);
      const sam = await waiting({ alternates: [B] });
      expect((await pass(lodge)).offeredBookingId).toBe(sam);
      await minStay(lodge);
      mail.sent = [];
      return sam;
    }

    it("tells the member once, when it puts them back on the waitlist", async () => {
      const sam = await offered();
      expect((await accept(sam)).code).toBe("MINIMUM_STAY_VIOLATION");
      expect([await status(sam), await receipts()]).toEqual(["WAITLISTED", [`${lodge} MINIMUM_STAY`]]);
      await pass(lodge);
      expect(told()).toHaveLength(1);
    });

    it("tells them about the paid-up adult rule too", async () => {
      const sam = await offered();
      await liftMinStay(lodge);
      lockout.mode = "NON_MEMBER_PRICING";
      expect((await accept(sam)).code).toBe("PAID_UP_ADULT_MEMBER_REQUIRED");
      expect([await status(sam), await receipts(), told().length]).toEqual(["WAITLISTED", [`${lodge} PAID_UP_ADULT`], 1]);
    });

    it("records and sends nothing when the offer ended before it could go back", async () => {
      const sam = await offered();
      let refusal: ReturnType<typeof accept> | undefined;
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        const holder = await backendPid(tx);
        refusal = accept(sam);
        await untilBlockedChain(prisma, holder, 1);
        await tx.booking.update({ where: { id: sam }, data: { status: "CANCELLED" } });
      }, { timeout: 30_000 });
      expect((await refusal!).code).toBe("MINIMUM_STAY_VIOLATION");
      expect([await status(sam), await receipts(), await owed(), mail.sent]).toEqual(["CANCELLED", [], 0, []]);
    });

    it("keeps the offer and owes nothing when the return rolls back", async () => {
      const sam = await offered();
      fault.recording = true;
      expect((await accept(sam)).code).toBe("MINIMUM_STAY_VIOLATION");
      expect([await status(sam), await receipts(), await owed(), mail.sent]).toEqual(["WAITLIST_OFFERED", [], 0, []]);
    });
  });

  it("records and sends nothing when the search rolls back, and tells them on the next one", async () => {
    await minStay(A);
    await waiting();
    fault.recording = true;
    expect(await pass(A)).toEqual({ offeredBookingId: null, failed: true });
    expect([await receipts(), await owed(), mail.sent]).toEqual([[], 0, []]);
    fault.recording = false;
    await pass(A);
    expect(told()).toHaveLength(1);
  });

  it("sends after a stop between the commit and the send, once", async () => {
    await minStay(A);
    await waiting();
    fault.stopBeforeSending = true;
    await pass(A);
    // A later search finds the receipt, so it owes no second notice.
    const now = Date.now();
    vi.setSystemTime(now + 60_000);
    await pass(A);
    vi.setSystemTime(now);
    expect([await owed(), mail.sent]).toEqual([1, []]);
    await Promise.all([sweep(), sweep()]);
    await sweep();
    expect([await owed(), told().length, (await logs()).length]).toEqual([0, 1, 1]);
  });

  it("keeps the notice while a setting it must ask about cannot be read", async () => {
    await minStay(A);
    await waiting();
    lockout.unreadable = true;
    await pass(A);
    await sweep();
    expect([await owed(), mail.sent]).toEqual([1, []]);
    lockout.unreadable = false;
    await drain.drainOwedNotices(new Date(Date.now() + 2 * HOUR));
    expect([await owed(), told().length]).toEqual([0, 1]);
  });

  /** Why a notice recorded as owed is no longer true. */
  const STALE: [string, (id: string) => Promise<unknown>][] = [
    ["the booking was cancelled", (id) => prisma.booking.update({ where: { id }, data: { status: "CANCELLED" } })],
    ["another lodge has offered them a place", async () => { await cap(A, 2); await pass(A); }],
    ["they no longer wait for that lodge", (id) => prisma.bookingWaitlistAlternateLodge.deleteMany({ where: { bookingId: id } })],
    ["the lodge closed", () => prisma.lodge.update({ where: { id: B }, data: { active: false } })],
    ["the rule was lifted", () => liftMinStay(B)],
    ["the lodge refuses them for another reason instead", async () => { await liftMinStay(B); lockout.mode = "NON_MEMBER_PRICING"; }],
  ];
  it.each(STALE)("sends nothing late once %s", async (_why, change) => {
    await minStay(B);
    await full(A);
    const sam = await waiting({ alternates: [B] });
    fault.stopBeforeSending = true;
    await pass(B);
    await change(sam);
    await sweep();
    expect([await owed(), told(), await receipts()]).toEqual([0, [], []]);
  });

  it("tells them once when a reason that cleared before the send comes back", async () => {
    await minStay(A);
    await waiting();
    fault.stopBeforeSending = true;
    await pass(A);
    await liftMinStay(A);
    await sweep();
    fault.stopBeforeSending = false;
    await minStay(A, 4);
    await pass(A);
    await pass(A);
    expect(told().map(({ text }) => text.replace(/\s+/g, " "))).toEqual([expect.stringContaining("its minimum stay is 4 nights")]);
  });

  it("keeps the receipt of an email that went before its notice was cleared", async () => {
    await minStay(A);
    await waiting();
    fault.stopBeforeSending = true;
    await pass(A);
    const notice = await prisma.owedNotice.findFirstOrThrow({ where: { kind: TEMPLATE, subjectId: { startsWith: P } } });
    fault.stopBeforeSending = false;
    await sweep();
    // As a stop between the send and the clear leaves it, with the reason gone by the next sweep.
    await prisma.owedNotice.create({ data: { ...notice, payload: undefined } });
    await liftMinStay(A);
    await sweep();
    await minStay(A);
    await pass(A);
    expect([await owed(), told().length, await receipts()]).toEqual([0, 1, [`${A} MINIMUM_STAY`]]);
  });

  it("tells them once after No emails, on when their accept was refused, goes off", async () => {
    const sam = await waiting();
    await pass(A);
    await minStay(A);
    await prisma.booking.update({ where: { id: sam }, data: { noEmails: true } });
    await accept(sam);
    expect([(await logs()).map((row) => row.status), told()]).toEqual([["SKIPPED_NO_EMAILS"], []]);
    await prisma.booking.update({ where: { id: sam }, data: { noEmails: false } });
    await pass(A);
    await pass(A);
    expect([told().length, await receipts()]).toEqual([1, [`${A} MINIMUM_STAY`]]);
  });

  it("keeps the receipt when No emails withheld only a second copy of an email that may have arrived", async () => {
    const sam = await waiting();
    await minStay(A);
    await pass(A);
    await prisma.emailLog.updateMany({ where: { bookingId: sam, templateName: TEMPLATE }, data: { status: "SKIPPED_NO_EMAILS", handoverState: "UNCONFIRMED" } });
    await pass(A);
    expect(told()).toHaveLength(1);
  });

  it("keeps the notice while the age tiers cannot be read", async () => {
    await waiting();
    lockout.mode = "NON_MEMBER_PRICING";
    fault.stopBeforeSending = true;
    await pass(A);
    expect(await receipts()).toEqual([`${A} PAID_UP_ADULT`]);
    (await import("@/lib/age-tier")).invalidateAgeTierCache();
    vi.spyOn(prisma.ageTierSetting, "findMany").mockRejectedValue(new Error("s1447 down"));
    try {
      await sweep();
    } finally {
      vi.restoreAllMocks();
    }
    expect([await owed(), mail.sent]).toEqual([1, []]);
  });

  describe("a send the mail server refused", () => {
    async function failedThenRetried(change: (id: string) => Promise<unknown> = async () => undefined) {
      await full(A);
      const sam = await waiting({ alternates: [B] });
      mail.refuse = true;
      await pass(B);
      expect(await logs()).toEqual([expect.objectContaining({ status: "FAILED", bookingId: sam })]);
      mail.refuse = false;
      await prisma.emailLog.updateMany({ where: { templateName: TEMPLATE }, data: { lastAttemptAt: new Date(Date.now() - 2 * HOUR) } });
      await change(sam);
      await retry.retryFailedEmails();
      await retry.retryFailedEmails();
      await sweep();
      return logs();
    }

    it("goes once when the retry job replays it", async () => {
      await minStay(B);
      expect(await failedThenRetried()).toEqual([expect.objectContaining({ status: "SENT" })]);
      expect(told()).toHaveLength(1);
    });

    it("goes in the club's own wording too", async () => {
      await minStay(B);
      await prisma.emailTemplateOverride.create({
        data: { templateName: TEMPLATE, subject: "Your waitlist place at {{lodgeName}}", bodyText: "Kia ora {{firstName}}\n\n{{lodgeRefusalNote}}" },
      });
      expect(await failedThenRetried()).toEqual([expect.objectContaining({ status: "SENT" })]);
      expect(told()[0]!.text).toContain("Kia ora");
    });

    it("replays a copy for a lodge whose name looks like markup", async () => {
      await minStay(B);
      await prisma.lodge.update({ where: { id: B }, data: { name: "Hut &lt;Top&gt; <b>" } });
      expect(await failedThenRetried()).toEqual([expect.objectContaining({ status: "SENT" })]);
    });

    it.each([
      ["the minimum changed", async () => { await liftMinStay(B); await minStay(B, 5); }, async () => undefined, "its minimum stay is 5 nights"],
      ["another lodge offered, and that offer then ended",
        async () => { await cap(A, 2); await pass(A); },
        async (id: string) => {
          expect(await status(id)).toBe("WAITLIST_OFFERED");
          await cap(A, 1);
          await prisma.booking.update({ where: { id }, data: { status: "WAITLISTED", waitlistOfferedAt: null, waitlistOfferExpiresAt: null } });
        },
        "its minimum stay is 3 nights"],
      ["No emails was on for a while",
        (id: string) => prisma.booking.update({ where: { id }, data: { noEmails: true } }),
        (id: string) => prisma.booking.update({ where: { id }, data: { noEmails: false } }),
        "its minimum stay is 3 nights"],
    ] as [string, (id: string) => Promise<unknown>, (id: string) => Promise<unknown>, string][])(
      "lets the next search tell them once, in words true then, after %s", async (_why, change, after, words) => {
        await minStay(B);
        const [failed] = await failedThenRetried(change);
        expect(told()).toEqual([]);
        await after(failed!.bookingId!);
        await pass(B);
        await pass(B);
        expect(told().map(({ text }) => text.replace(/\s+/g, " "))).toEqual([expect.stringContaining(words)]);
      });

    it("does not email again once every try is used up", async () => {
      await minStay(B);
      await full(A);
      await waiting({ alternates: [B] });
      mail.refuse = true;
      await pass(B);
      for (let run = 0; run < 3; run += 1) {
        await prisma.emailLog.updateMany({ where: { templateName: TEMPLATE }, data: { lastAttemptAt: new Date(Date.now() - 2 * HOUR) } });
        await retry.retryFailedEmails();
      }
      mail.refuse = false;
      await pass(B);
      await pass(B);
      expect([(await logs()).map((row) => row.status), told(), await receipts()]).toEqual([["FAILED"], [], [`${B} MINIMUM_STAY`]]);
    });

    it("keeps the receipt when an earlier copy may have arrived", async () => {
      await minStay(B);
      await failedThenRetried(async () => {
        await prisma.emailLog.updateMany({ where: { templateName: TEMPLATE }, data: { handoverState: "UNCONFIRMED" } });
        await liftMinStay(B);
      });
      await minStay(B);
      await pass(B);
      expect([told(), await receipts()]).toEqual([[], [`${B} MINIMUM_STAY`]]);
    });

    it.each([
      ...STALE,
      ["the minimum changed", async () => { await liftMinStay(B); await minStay(B, 5); }] as (typeof STALE)[number],
    ])("is not replayed once %s", async (_why, change) => {
      await minStay(B);
      expect(await failedThenRetried(change)).toEqual([expect.objectContaining({ status: "FAILED", errorMessage: expect.stringContaining("no longer wanted") })]);
      expect(told()).toEqual([]);
    });
  });

  it("sends the first few of a long queue at once and leaves the rest to the sweep", async () => {
    const { WAITLIST_REFUSAL_NOTICES_SENT_AT_ONCE: atOnce } = await import("@/lib/waitlist-refusal-notices");
    await minStay(A);
    for (let i = 0; i <= atOnce; i += 1) await waiting();
    await pass(A);
    expect([told().length, await owed()]).toEqual([atOnce, 1]);
    await sweep();
    expect([told().length, await owed()]).toEqual([atOnce + 1, 0]);
  });
});
