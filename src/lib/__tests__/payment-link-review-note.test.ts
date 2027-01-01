import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ALP-1318: the payment-link page gives the club's review note only to the
 * booking's owner. The real link lookup, context builder, narrative and route
 * run here, so what is read is the JSON the page receives; only the database
 * and the two club settings are stubbed.
 */
const mocks = vi.hoisted(() => ({ link: vi.fn(), booking: vi.fn() }));

vi.mock("@/lib/prisma", async () => ({
  prisma: (await import("./support/narrative-snapshot-double")).servesItsOwnSnapshot({
    paymentLink: { findUnique: mocks.link, update: vi.fn().mockResolvedValue({}) },
    booking: { findUnique: mocks.booking },
    bookingEvent: { findMany: vi.fn().mockResolvedValue([]) },
    memberCredit: { aggregate: vi.fn().mockResolvedValue({ _sum: { amountCents: null } }) },
    manualRefundTask: { findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0), findFirst: vi.fn().mockResolvedValue(null) },
    paymentRecoveryOperation: { findMany: vi.fn().mockResolvedValue([]), findUnique: vi.fn().mockResolvedValue(null) },
    payment: { findMany: vi.fn().mockResolvedValue([]) },
    // ALP-1230: no refund on hold.
    refundRequest: { findFirst: vi.fn().mockResolvedValue(null) },
  }),
}));
vi.mock("@/lib/booking-cash-evidence", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/booking-cash-evidence")),
  readBookingCashCover: (await import("./support/narrative-snapshot-double")).fixtureCashCover,
}));
vi.mock("@/lib/module-settings", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/module-settings")),
  loadEffectiveModuleFlags: vi.fn().mockResolvedValue({}),
}));
vi.mock("@/lib/club-format-server", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/club-format-server")),
  clubFormatValues: async () => (await import("./support/club-format-fixture")).CLUB_FORMAT_TEST,
}));
vi.mock("@/lib/rate-limit", () => ({ applyRateLimit: vi.fn().mockResolvedValue(null), rateLimiters: {} }));

import { GET } from "@/app/api/pay/[token]/route";
import { issueActionToken } from "@/lib/action-tokens";
import { ADULT_SUPERVISION_REVIEW_REASON } from "@/lib/booking-review";

const TOKEN = issueActionToken().token;
const NOTE = "Words the officer wrote";
const REVIEW_REASON = "A child has no adult who has agreed to come on 1 Aug 2026.";
const OWNER_EMAIL = "tara@example.com";

type Contact = { contactEmail: string | null } | null;

interface LinkFacts {
  request?: Contact;
  join?: Contact;
  parentBookingId?: string;
  owner?: object;
  note?: string | null;
  adminReviewStatus?: "APPROVED" | "REJECTED";
}

/** The JSON the payment-link page is sent for a reviewed booking, and what its narrative says. */
async function pageFor({ request = null, join = null, parentBookingId, owner, note = NOTE, adminReviewStatus = "REJECTED" }: LinkFacts) {
  const booking = {
    id: "booking-1",
    memberId: "member-1",
    member: { id: "member-1", email: OWNER_EMAIL, firstName: "Tara", lastName: "Tester" },
    organisationId: null,
    organisation: null,
    status: adminReviewStatus === "REJECTED" ? "CANCELLED" : "PAYMENT_PENDING",
    checkIn: new Date("2026-08-01T00:00:00.000Z"),
    checkOut: new Date("2026-08-03T00:00:00.000Z"),
    finalPriceCents: 12000,
    deletedAt: null,
    guests: [{ id: "guest-1" }],
    payment: null,
    parentBookingId: parentBookingId ?? null,
    groupBookingJoin: join && { id: "join-1", ...join },
    lodgeId: "lodge-1",
    lodge: { name: "Default Lodge" },
    adminReviewStatus,
    adminReviewReason: REVIEW_REASON,
    adminReviewNotes: note,
    ...owner,
  };
  mocks.booking.mockResolvedValue(booking);
  mocks.link.mockResolvedValue({
    id: "link-1",
    bookingId: booking.id,
    bookingRequestId: request && "req-1",
    bookingRequest: request,
    revokedAt: null,
    usedAt: null,
    expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    booking,
  });
  const response = await GET(new Request("https://club.example/api/pay/x") as never, { params: Promise.resolve({ token: TOKEN }) });
  expect(response.status).toBe(200);
  const body = await response.text();
  return { body, narrative: (JSON.parse(body) as { narrative: { state: string; message: string } }).narrative };
}

beforeEach(() => {
  mocks.link.mockReset();
  mocks.booking.mockReset();
});

describe("the payment-link page's review note (ALP-1318)", () => {
  it.each<[string, LinkFacts]>([
    ["the requester who owns the booking", { request: { contactEmail: OWNER_EMAIL } }],
    ["the requester, whose address was typed another way", { request: { contactEmail: " Tara@Example.com" } }],
    ["the group joiner who owns the booking", { join: { contactEmail: OWNER_EMAIL }, parentBookingId: "organiser-1" }],
  ])("is shown to %s", async (_label, facts) => {
    const { narrative } = await pageFor(facts);
    expect(narrative).toMatchObject({ state: "declined", message: `This booking request was declined: ${NOTE}` });
  });

  it("still names the nights to the booking's owner, where the officer wrote no note", async () => {
    const { narrative } = await pageFor({ request: { contactEmail: OWNER_EMAIL }, note: null });
    expect(narrative.message).toBe(`This booking request was declined: ${REVIEW_REASON}`);
  });

  it.each<[string, LinkFacts]>([
    ["a guest's own share of a split payment", { parentBookingId: "parent-1" }],
    ["a requester the booking does not belong to", { request: { contactEmail: "requester@example.com" } }],
    ["a group joiner the booking no longer belongs to", { join: { contactEmail: "joiner@example.com" }, parentBookingId: "organiser-1" }],
    ["a group joiner with no address on record", { join: { contactEmail: null }, parentBookingId: "organiser-1" }],
    ["a link whose request is gone", {}],
    [
      "a booking whose owner has no address on record",
      {
        request: { contactEmail: "" },
        owner: { memberId: null, member: null, organisationId: "org-1", organisation: { name: "Example School", email: null } },
      },
    ],
  ])("is left out for %s, which still reads the decision", async (_label, facts) => {
    const { body, narrative } = await pageFor(facts);
    expect(narrative).toMatchObject({ state: "declined", message: `This booking request was declined: ${ADULT_SUPERVISION_REVIEW_REASON}` });
    expect(body).not.toContain(NOTE);
    // Nor the nights the stored reason names: a child stays alone on them.
    expect(body).not.toContain(REVIEW_REASON);
  });

  it.each<[string, LinkFacts]>([
    ["a guest's own share of a split payment", { parentBookingId: "parent-1" }],
    ["the requester who owns the booking", { request: { contactEmail: OWNER_EMAIL } }],
  ])("is never part of an approved booking's wording, for %s", async (_label, facts) => {
    const { body, narrative } = await pageFor({ ...facts, adminReviewStatus: "APPROVED" });
    expect(narrative.state).toBe("payable");
    expect(body).not.toContain(NOTE);
  });

  it("reads the link's contact and the booking's join contact with the link", async () => {
    await pageFor({ request: { contactEmail: OWNER_EMAIL } });
    expect(mocks.link).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          bookingRequest: { select: { contactEmail: true } },
          booking: { include: expect.objectContaining({ groupBookingJoin: { select: { id: true, contactEmail: true } } }) },
        }),
      }),
    );
  });
});
