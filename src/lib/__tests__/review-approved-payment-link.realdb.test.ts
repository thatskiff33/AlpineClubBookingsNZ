/**
 * ALP-1281: the payment link a review approval emails to an owner who cannot
 * sign in, against real PostgreSQL and through the real review route.
 *
 * What only a database can show: the link in the email is the booking's one live
 * link, whichever way its email or a second mint goes; a payment that wins the
 * lodge lock leaves the older link alone; and the token is stored nowhere, in
 * the email log, the audit log, the reply or the app log.
 *
 * Only the seams a harness cannot run without are doubled: the session, the
 * delivery policy (a harness is never the club's live site) and the mail
 * transport. Runs only against the guarded, disposable realdb database.
 */
import { NextRequest } from "next/server";
import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { reviewCardKey } from "./support/review-card-key";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { raceSession } from "./support/race-session-double";

const { sendMail, logged } = vi.hoisted(() => ({ sendMail: vi.fn(), logged: vi.fn() }));

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("@/lib/logger", () => ({ default: { error: logged, warn: logged, info: logged, debug: logged } }));
vi.mock("@/lib/environment-delivery-policy", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/environment-delivery-policy")),
  resolveDeliveryPolicy: vi.fn(async () => ({ kind: "allow", grounds: "production", clearance: {} })),
}));
vi.mock("@/lib/email/internal", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/email/internal")),
  getEmailTransporter: vi.fn(async () => ({ transporter: { sendMail }, modeLabel: "alp1281 fake transport" })),
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const P = "ra1281";
const OFFICER = `${P}officer`;
const OWNER = `${P}owner`;
const OWNER_EMAIL = `${P}owner@example.test`;
const PARENT = `${P}parent`;
const LODGE = `${P}lodge`;
const BOOKING = `${P}booking`;
const OLD_LINK = `${P}oldlink`;
const OVERRIDDEN = "booking-review-approved";
const NOTE = "Bring a torch.";
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

let prisma: PrismaClient;
let notices: typeof import("@/lib/booking-review-approved-notice");
let context: typeof import("@/lib/payment-link-context");
let tokens: typeof import("@/lib/action-tokens");
let capacity: typeof import("@/lib/capacity");
let reviewRoute: (typeof import("@/app/api/admin/bookings/[id]/review/route"))["PATCH"];

async function clean(): Promise<void> {
  await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: BOOKING }, { actorMemberId: OFFICER }] } });
  await prisma.emailLog.deleteMany({ where: { bookingId: BOOKING } });
  await prisma.paymentLink.deleteMany({ where: { bookingId: BOOKING } });
  await prisma.payment.deleteMany({ where: { bookingId: BOOKING } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId: BOOKING } });
  await prisma.booking.deleteMany({ where: { id: BOOKING } });
  await prisma.emailTemplateOverride.deleteMany({ where: { templateName: OVERRIDDEN } });
}

const approve = async () =>
  reviewRoute(
    new NextRequest(`http://localhost/api/admin/bookings/${BOOKING}/review`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "APPROVED", adminNotes: NOTE, reviewKey: await reviewCardKey(BOOKING) }),
    }),
    { params: Promise.resolve({ id: BOOKING }) },
  );

const liveLinks = () =>
  prisma.paymentLink.findMany({ where: { bookingId: BOOKING, revokedAt: null, usedAt: null } });

const audited = (action: string) => prisma.auditLog.findFirst({ where: { targetId: BOOKING, action } });

/** Every `/pay/` token in the emails handed to the transport, one per email. */
const emailedTokens = () =>
  sendMail.mock.calls.map(([mail]) => (mail.html as string).match(/href="[^"]*\/pay\/([^"/?]+)"/)?.[1] ?? "none");

/** The token is nowhere but the email: rows, reply and app log. */
async function expectStoredNowhere(token: string, reply = ""): Promise<void> {
  expect(token.length).toBeGreaterThan(20);
  const emailLogs = await prisma.emailLog.findMany({ where: { bookingId: BOOKING } });
  expect(emailLogs.length).toBeGreaterThan(0);
  const audits = await prisma.auditLog.findMany({ where: { targetId: BOOKING } });
  const links = await prisma.paymentLink.findMany({ where: { bookingId: BOOKING } });
  const written = JSON.stringify({ emailLogs, audits, links, reply, app: logged.mock.calls }, (_key, value: unknown) =>
    value instanceof Error ? `${value.name} ${value.message}` : value,
  );
  expect(written).not.toContain(token);
}

(RUN ? describe : describe.skip)("ALP-1281 the review approval's payment link, real PostgreSQL", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "ALP-1281 review approval payment link");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    notices = await import("@/lib/booking-review-approved-notice");
    context = await import("@/lib/payment-link-context");
    tokens = await import("@/lib/action-tokens");
    capacity = await import("@/lib/capacity");
    ({ PATCH: reviewRoute } = await import("@/app/api/admin/bookings/[id]/review/route"));
    await clean();
    const person = { passwordHash: "not-a-password", firstName: "Sam", lastName: "Proof", ageTier: "ADULT" as const };
    await prisma.member.upsert({ where: { id: OFFICER }, create: { ...person, id: OFFICER, email: `${OFFICER}@example.test`, role: "ADMIN", canLogin: true }, update: {} });
    await prisma.memberAccessRole.upsert({ where: { memberId_role: { memberId: OFFICER, role: "ADMIN" } }, create: { memberId: OFFICER, role: "ADMIN" }, update: {} });
    await prisma.member.upsert({ where: { id: OWNER }, create: { ...person, id: OWNER, email: OWNER_EMAIL, role: "USER", canLogin: false }, update: {} });
    await prisma.member.upsert({ where: { id: PARENT }, create: { ...person, id: PARENT, email: OWNER_EMAIL, role: "USER", canLogin: true }, update: {} });
    await prisma.lodge.upsert({ where: { id: LODGE }, create: { id: LODGE, name: "Review link proof", slug: LODGE }, update: { active: true } });
    await prisma.lodgeSettings.upsert({ where: { id: LODGE }, create: { id: LODGE, lodgeId: LODGE, capacity: 4 }, update: { capacity: 4 } });
  }, 120_000);

  beforeEach(async () => {
    sendMail.mockReset();
    sendMail.mockResolvedValue({ messageId: `${P}-message` });
    logged.mockReset();
    raceSession.current = { user: { id: OFFICER, role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } };
    await clean();
    await prisma.member.update({ where: { id: OWNER }, data: { inheritEmailFromId: null, canLogin: false } });
    await prisma.member.update({ where: { id: PARENT }, data: { email: OWNER_EMAIL } });
    await prisma.booking.create({ data: {
      id: BOOKING, memberId: OWNER, lodgeId: LODGE, checkIn: day("2026-09-01"), checkOut: day("2026-09-03"),
      status: "AWAITING_REVIEW", requiresAdminReview: true, adminReviewStatus: "PENDING", hasNonMembers: true,
      totalPriceCents: 30_000, finalPriceCents: 30_000,
      guests: { create: [{
        firstName: "Sam", lastName: "Proof", ageTier: "ADULT", isMember: false, priceCents: 30_000,
        stayStart: day("2026-09-01"), stayEnd: day("2026-09-03"),
      }] },
    } });
    const { tokenHash } = tokens.issueActionToken();
    await prisma.paymentLink.create({ data: { id: OLD_LINK, bookingId: BOOKING, tokenHash, expiresAt: day("2026-09-01") } });
  });

  afterAll(async () => {
    try {
      if (!prisma) return;
      await clean();
      await prisma.lodgeSettings.deleteMany({ where: { id: LODGE } });
      await prisma.lodge.deleteMany({ where: { id: LODGE } });
      await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER } });
      await prisma.member.deleteMany({ where: { id: { in: [OFFICER, OWNER, PARENT] } } });
    } finally {
      raceSession.current = null;
    }
  });

  it("emails the booking's one live link, and stores its token nowhere", async () => {
    const response = await approve();
    expect(response.status).toBe(200);
    const reply = await response.text();
    expect(JSON.parse(reply)).toEqual({ success: true, decision: "APPROVED", approvalEmail: "sent" });

    expect(sendMail).toHaveBeenCalledTimes(1);
    const mail = sendMail.mock.calls[0][0];
    expect(mail.to).toBe(OWNER_EMAIL);
    expect(mail.html).toContain("Pay for My Stay");
    expect(mail.html).toContain("Your beds are not held until you pay");
    expect(mail.html).toContain("300.00");
    expect(mail.html).toContain(NOTE);
    expect(mail.html).not.toContain(`/bookings/${BOOKING}`);

    const [token] = emailedTokens();
    const live = await liveLinks();
    expect(live).toHaveLength(1);
    expect(live[0].id).not.toBe(OLD_LINK);
    expect(live[0].tokenHash).toBe(tokens.hashActionToken(token));
    expect(await prisma.emailLog.findFirstOrThrow({ where: { bookingId: BOOKING } })).toMatchObject({
      templateName: "booking-review-approved-payment-link", status: "SENT", htmlBody: null,
    });
    await vi.waitFor(async () => {
      expect(await audited("booking.review.approve")).toMatchObject({ metadata: expect.objectContaining({ decision: "APPROVED" }) });
      expect(await audited("booking.review.approval_email")).toMatchObject({ metadata: expect.objectContaining({ approvalEmail: "sent" }) });
    });
    await expectStoredNowhere(token, reply);
  });

  it("emails a link for a confirmed booking an edit sent to review while its price is owed", async () => {
    await prisma.booking.update({ where: { id: BOOKING }, data: { status: "CONFIRMED" } });
    expect(await (await approve()).json()).toEqual({ success: true, decision: "APPROVED", approvalEmail: "sent" });
    expect(sendMail.mock.calls[0][0].html).toContain("is holding your beds");
    expect((await liveLinks()).map((link) => link.tokenHash)).toEqual([tokens.hashActionToken(emailedTokens()[0])]);
    expect(await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING } })).toMatchObject({ status: "CONFIRMED" });
    // Written after the reply: wait for it, or it lands in the next test, which expects none yet.
    await vi.waitFor(async () => expect(await audited("booking.review.approval_email")).not.toBeNull());
  });

  it("answers the officer while the mail server stalls, then takes the unsent link back", async () => {
    let refuse!: (err: Error) => void;
    sendMail.mockImplementation(() => new Promise((_resolve, reject) => { refuse = reject; }));
    const reply = await (await approve()).text();
    expect(JSON.parse(reply)).toEqual({ success: true, decision: "APPROVED", approvalEmail: "not_known_yet" });
    expect(await audited("booking.review.approve")).not.toBeNull();
    expect(await audited("booking.review.approval_email")).toBeNull();
    expect(await liveLinks()).toHaveLength(1);
    refuse(new Error("mail server refused"));
    await vi.waitFor(async () =>
      expect(await audited("booking.review.approval_email")).toMatchObject({ metadata: expect.objectContaining({ approvalEmail: "not_sent" }) }),
    { timeout: 20_000 });
    expect(await liveLinks()).toEqual([]);
    await expectStoredNowhere(emailedTokens()[0], reply);
  });

  it("keeps the approval and leaves no live link when the mail server refuses the email", async () => {
    sendMail.mockRejectedValue(new Error("mail server refused"));
    const response = await approve();
    expect(response.status).toBe(200);
    const reply = await response.text();
    expect(JSON.parse(reply)).toEqual({ success: true, decision: "APPROVED", approvalEmail: "not_sent" });
    expect(await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING } })).toMatchObject({
      status: "PAYMENT_PENDING", adminReviewStatus: "APPROVED",
    });
    expect(await liveLinks()).toEqual([]);
    expect(await prisma.paymentLink.count({ where: { bookingId: BOOKING } })).toBe(2);
    await expectStoredNowhere(emailedTokens()[0], reply);
  });

  it("keeps no copy of a failed ordinary approval email for the retry job to send later", async () => {
    await prisma.member.update({ where: { id: OWNER }, data: { inheritEmailFromId: PARENT } });
    await prisma.member.update({ where: { id: PARENT }, data: { email: `${P}moved@example.test` } });
    sendMail.mockRejectedValue(new Error("mail server refused"));
    expect(await (await approve()).json()).toEqual({ success: true, decision: "APPROVED", approvalEmail: "not_sent" });
    expect(await prisma.emailLog.findFirstOrThrow({ where: { bookingId: BOOKING } })).toMatchObject({
      templateName: "booking-review-approved", status: "FAILED", htmlBody: null, bookingRetryHtmlBody: null,
    });
    expect((await liveLinks()).map((link) => link.id)).toEqual([OLD_LINK]);
  });

  it.each([
    ["an old copy of", `${P}moved@example.test`, "contact_club"],
    ["a matching copy of", OWNER_EMAIL, "sent"],
  ])("sends a payment link only to a current address: the owner holds %s a parent's", async (_what, parentEmail, outcome) => {
    await prisma.member.update({ where: { id: OWNER }, data: { inheritEmailFromId: PARENT } });
    await prisma.member.update({ where: { id: PARENT }, data: { email: parentEmail } });
    expect(await (await approve()).json()).toEqual({ success: true, decision: "APPROVED", approvalEmail: outcome });
    const live = (await liveLinks()).map((link) => link.id);
    expect(live).toHaveLength(1);
    expect(live[0] === OLD_LINK).toBe(outcome === "contact_club");
    expect(emailedTokens()[0] === "none").toBe(outcome === "contact_club");
  });

  it("leaves the club's saved wording out when the lodge has no beds, and only then", async () => {
    await prisma.booking.update({ where: { id: BOOKING }, data: { status: "PAID", adminReviewStatus: "APPROVED" } });
    await prisma.emailTemplateOverride.create({ data: {
      templateName: OVERRIDDEN, subject: "Pay now", bodyText: "Hi {{firstName}}, you can now complete payment.",
    } });
    expect(await notices.sendReviewApprovedNotice(BOOKING, NOTE, CLUB_FORMAT_TEST, false)).toBe("sent");
    expect(await notices.sendReviewApprovedNotice(BOOKING, NOTE, CLUB_FORMAT_TEST, true)).toBe("sent");
    const [ordinary, noBeds] = sendMail.mock.calls.map(([mail]) => mail);
    expect(ordinary.html).toContain("you can now complete payment");
    expect(ordinary.subject).toContain("Pay now");
    expect(noBeds.html).toContain("Please do not pay yet");
    expect(noBeds.html).not.toContain("complete payment");
    expect(noBeds.subject).not.toContain("Pay now");
  });

  it.each([
    ["a payment", "superseded", null, (tx: Prisma.TransactionClient) =>
      tx.booking.update({ where: { id: BOOKING }, data: { status: "PAID" } })],
    ["a switch to internet banking", "sent", "internet banking", (tx: Prisma.TransactionClient) =>
      tx.payment.create({ data: { bookingId: BOOKING, amountCents: 30_000, source: "INTERNET_BANKING" } })],
    ["a charge to the saved card", "sent", "an admin has approved your booking.", (tx: Prisma.TransactionClient) =>
      tx.booking.update({ where: { id: BOOKING }, data: { status: "CONFIRMED", savedCardClaimAt: new Date() } })],
    ["a change of the parent's address", "contact_club", "Contact the club", (tx: Prisma.TransactionClient) =>
      tx.member.update({ where: { id: PARENT }, data: { email: `${P}moved@example.test` } })],
  ] as const)("leaves the older link alone when %s holding the lodge lock wins", async (_what, outcome, text, change) => {
    await prisma.booking.update({ where: { id: BOOKING }, data: { status: "PAYMENT_PENDING", adminReviewStatus: "APPROVED" } });
    await prisma.member.update({ where: { id: OWNER }, data: { inheritEmailFromId: PARENT } });
    let notice!: ReturnType<typeof notices.sendReviewApprovedNotice>;
    await prisma.$transaction(async (tx) => {
      await capacity.acquireLodgeCapacityLock(tx, LODGE);
      notice = notices.sendReviewApprovedNotice(BOOKING, NOTE, CLUB_FORMAT_TEST);
      // The mint is queued on the lodge key before the change is recorded.
      await vi.waitFor(async () => {
        const [{ waiting }] = await prisma.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
        expect(waiting).toBe(1);
      }, { timeout: 10_000 });
      await change(tx);
    }, { timeout: 30_000 });
    expect(await notice).toBe(outcome);
    expect(sendMail).toHaveBeenCalledTimes(text ? 1 : 0);
    if (text) {
      expect(sendMail.mock.calls[0][0].html).toContain(text);
      expect(emailedTokens()).toEqual(["none"]);
    }
    expect((await liveLinks()).map((link) => link.id)).toEqual([OLD_LINK]);
  });

  it("leaves one live link, one of the two emailed, when two mints overlap", async () => {
    await prisma.booking.update({ where: { id: BOOKING }, data: { status: "PAYMENT_PENDING", adminReviewStatus: "APPROVED" } });
    const send = () => notices.sendReviewApprovedNotice(BOOKING, NOTE, CLUB_FORMAT_TEST);
    expect(await Promise.all([send(), send()])).toEqual(["sent", "sent"]);
    const live = await liveLinks();
    expect(live).toHaveLength(1);
    expect(emailedTokens().map((token) => tokens.hashActionToken(token))).toContain(live[0].tokenHash);
    expect(await prisma.paymentLink.count({ where: { bookingId: BOOKING } })).toBe(3);
  });

  // ALP-1269 (`INV-CAP-044`): the approval shortens and reprices a waitlist stay
  // before the notice runs, so what the notice reads again is the nights left.
  describe("a waitlist stay whose first night passed while it waited for review", () => {
    const NIGHTS = ["2026-09-01", "2026-09-02", "2026-09-03"];

    beforeAll(async () => {
      const { id: membershipTypeId } = await prisma.membershipType.findUniqueOrThrow({ where: { key: "NON_MEMBER" } });
      await prisma.season.create({ data: {
        id: `${P}season`, name: "Winter", type: "WINTER", active: true, lodgeId: LODGE,
        startDate: day("2026-08-01"), endDate: day("2026-09-30"),
        membershipTypeRates: { create: [{ membershipTypeId, ageTier: "CHILD", pricePerNightCents: 5_000 }] },
      } });
    });

    beforeEach(async () => {
      await prisma.booking.update({ where: { id: BOOKING }, data: {
        checkOut: day("2026-09-04"), waitlistRequestedCheckIn: day("2026-09-01"), totalPriceCents: 15_000, finalPriceCents: 15_000,
        guests: { deleteMany: {}, create: [{
          firstName: "Kit", lastName: "Proof", ageTier: "CHILD", isMember: false, priceCents: 15_000,
          stayStart: day("2026-09-01"), stayEnd: day("2026-09-04"),
          nights: { create: NIGHTS.map((night) => ({ stayDate: day(night), priceCents: 5_000, priceSource: "SOLD" })) },
        }] },
      } });
    });

    afterAll(async () => {
      if (prisma) await prisma.season.deleteMany({ where: { id: `${P}season` } });
    });

    it("emails the nights left and the new amount, and the payment page agrees", async () => {
      vi.setSystemTime(new Date("2026-09-01T22:00:00Z"));
      expect(await (await approve()).json()).toEqual({
        success: true, decision: "APPROVED", approvalEmail: "sent", checkIn: "2026-09-02", checkOut: "2026-09-04", priceCents: 10_000, removedGuestCount: 0,
        booked: false, creditReturnedCents: 0,
      });
      const { html } = sendMail.mock.calls[0][0];
      expect(html).toContain("Pay for My Stay");
      expect(html).toMatch(/2 Sept? 2026/);
      expect(html).toContain("$100.00");
      expect(html).toContain("The night of 1 September has passed, so your booking is now for 2 to 4 September, for $100.00.");
      expect(html).not.toMatch(/\b1 Sept? 2026/);
      expect(html).not.toContain("150.00");
      const [token] = emailedTokens();
      expect(await context.getPaymentLinkContext(token)).toMatchObject({
        state: "payable", payable: { checkIn: "2026-09-02T00:00:00.000Z", guestCount: 1, amountCents: 10_000 },
      });
    });

    it("emails the nights left to an owner who can sign in, with no payment link", async () => {
      await prisma.member.update({ where: { id: PARENT }, data: { email: `${P}moved@example.test` } });
      await prisma.member.update({ where: { id: OWNER }, data: { canLogin: true } });
      vi.setSystemTime(new Date("2026-09-01T22:00:00Z"));
      expect(await (await approve()).json()).toMatchObject({ approvalEmail: "sent", priceCents: 10_000 });
      const { html } = sendMail.mock.calls[0][0];
      expect(html).toContain(`/bookings/${BOOKING}`);
      expect(html).toContain("so your booking is now for 2 to 4 September, for $100.00.");
      expect(html).toMatch(/2 Sept? 2026/);
      expect(html).not.toMatch(/\b1 Sept? 2026/);
      expect(emailedTokens()).toEqual(["none"]);
    });

    it("sends nothing and leaves the older link alone when no night is left", async () => {
      vi.setSystemTime(new Date("2026-09-03T22:00:00Z"));
      expect((await approve()).status).toBe(409);
      expect(sendMail).not.toHaveBeenCalled();
      expect(await prisma.emailLog.count({ where: { bookingId: BOOKING } })).toBe(0);
      expect((await liveLinks()).map((link) => link.id)).toEqual([OLD_LINK]);
      expect(await prisma.booking.findUniqueOrThrow({ where: { id: BOOKING } })).toMatchObject({
        status: "AWAITING_REVIEW", adminReviewStatus: "PENDING", finalPriceCents: 15_000,
      });
    });
  });
});
