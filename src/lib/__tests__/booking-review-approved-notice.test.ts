import { beforeEach, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { sendReviewApprovedNotice } from "@/lib/booking-review-approved-notice";
import { validateEmailTemplateContent, renderTemplateString } from "@/lib/email-message-renderer";
import { EMAIL_AUDIT_DEFAULTS } from "@/lib/email-message-audit-defaults";

const mocks = vi.hoisted(() => ({
  read: vi.fn(), member: vi.fn(), lock: vi.fn(), update: vi.fn(), create: vi.fn(),
  send: vi.fn(), amount: vi.fn(), error: vi.fn(), committed: false,
}));
vi.mock("@/lib/prisma", () => {
  const db = {
    booking: { findUnique: mocks.read }, member: { findUnique: mocks.member },
    paymentLink: { updateMany: mocks.update, create: mocks.create },
  };
  return { prisma: { ...db, $transaction: async (run: (tx: typeof db) => Promise<unknown>) => {
    const result = await run(db);
    mocks.committed = true;
    return result;
  } } };
});
vi.mock("@/lib/capacity", () => ({ acquireLodgeCapacityLock: mocks.lock }));
vi.mock("@/lib/email/core", () => ({ sendEmail: mocks.send }));
vi.mock("@/lib/logger", () => ({ default: { error: mocks.error, warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/booking-amount-owed", () => ({ readBookingAmountOwed: mocks.amount }));
vi.mock("@/lib/club-time-zone-runtime", () => ({ readClubTimeZoneOutsideRequest: async () => "Pacific/Auckland" }));

const member = { firstName: "Sam", email: "sam@example.test", active: true, role: "MEMBER", accessRoles: [], canLogin: false };
const booking = {
  id: "stay", lodgeId: "lodge", memberId: "owner", member, guests: [{}], payment: null,
  checkIn: new Date("2026-08-03"), checkOut: new Date("2026-08-04"), status: "PENDING",
  adminReviewStatus: "APPROVED", originBookingRequest: { id: "request" }, finalPriceCents: 5000,
};
const notify = (noBeds = false, stayNote?: string) =>
  sendReviewApprovedNotice("stay", "Bring a torch", CLUB_FORMAT_TEST, noBeds, stayNote);
beforeEach(() => {
  vi.clearAllMocks();
  mocks.committed = false;
  mocks.read.mockResolvedValue(booking);
  mocks.member.mockResolvedValue(member);
  mocks.amount.mockResolvedValue({ dueCents: 3456 });
  mocks.create.mockResolvedValue({ id: "fresh" });
  mocks.update.mockResolvedValue({ count: 1 });
  mocks.send.mockResolvedValue({ status: "sent" });
});

it.each([
  ["PENDING", false, true, "holding your beds"], ["PAYMENT_PENDING", false, true, "not held until you pay"],
  ["PAYMENT_PENDING", true, true, "holding your beds"],
  // A PENDING booking holds beds only when it came from a booking request (#737).
  ["PENDING", false, false, "not held until you pay"],
  // An edit can send a confirmed booking to review while it still owes its price.
  ["CONFIRMED", false, false, "holding your beds"],
] as const)("replaces even expired links after locking: %s, hold %s, from a request %s", async (status, hold, requested, text) => {
  mocks.read.mockResolvedValue({ ...booking, status, adminCapacityHoldAt: hold ? new Date() : null,
    originBookingRequest: requested ? booking.originBookingRequest : null });
  mocks.send.mockImplementationOnce(async () => ({ status: mocks.committed ? "sent" : "too_early" }));
  expect(await notify()).toBe("sent");
  expect(mocks.lock).toHaveBeenCalledWith(expect.anything(), "lodge");
  expect(mocks.lock).toHaveBeenCalledBefore(mocks.update);
  expect(mocks.update).toHaveBeenCalledWith({ where: { bookingId: "stay", revokedAt: null, usedAt: null }, data: expect.anything() });
  expect(mocks.update).toHaveBeenCalledBefore(mocks.create);
  const { html, templateData, templateName } = mocks.send.mock.calls[0][0];
  expect(templateData.payUrl).toContain("/pay/");
  expect(html).toContain(templateData.payUrl);
  expect(html).toContain(text);
  expect(html).toContain("34.56");
  expect(html).toContain("Bring a torch");
  expect(html).not.toContain("bumped");
  expect(mocks.create.mock.calls[0][0].data.bookingRequestId).toBe(requested ? "request" : undefined);
  expect(JSON.stringify(mocks.create.mock.calls)).not.toContain(templateData.payUrl.split("/pay/")[1]);
  const body = renderTemplateString(EMAIL_AUDIT_DEFAULTS[templateName as keyof typeof EMAIL_AUDIT_DEFAULTS].defaultBody, templateData);
  expect(body).toContain(text);
  expect(body).toContain(templateData.payUrl);
});

it.each([
  ["PENDING", null, "Save Payment Method"], ["PAYMENT_PENDING", null, "Complete Payment"],
  ["PAID", null, "View Booking"], ["PENDING", { source: "INTERNET_BANKING" }, "View Booking"],
  ["PENDING", { stripeCustomerId: "customer", stripeSetupIntentId: "setup", stripePaymentMethodId: "card" }, "View Booking"],
  ["CONFIRMED", null, "Complete Payment"], ["CONFIRMED", { status: "SUCCEEDED" }, "View Booking"],
  ["CONFIRMED", { source: "INTERNET_BANKING" }, "View Booking"], ["PAYMENT_PENDING", { source: "INTERNET_BANKING" }, "View Booking"],
] as const)("matches the signed-in page for %s / %j", async (status, payment, action) => {
  mocks.member.mockResolvedValue({ ...member, canLogin: true });
  mocks.read.mockResolvedValue({ ...booking, status, payment });
  expect(await notify()).toBe("sent");
  const { html, templateData, bookingContext } = mocks.send.mock.calls[0][0];
  expect(html).toContain(action);
  expect(html).toContain("/bookings/stay");
  expect(html.replaceAll("&#39;", "'")).toContain(templateData.approvalNote);
  expect(renderTemplateString(EMAIL_AUDIT_DEFAULTS["booking-review-approved"].defaultBody, templateData)).toContain(templateData.approvalNote);
  expect(bookingContext.recipient.memberId).toBe("owner");
  expect(mocks.update).not.toHaveBeenCalled();
});

// `INV-HOST-058`: no job charges it any more, so a saved card does not mean it is arranged.
it.each([null, { stripeCustomerId: "customer", stripeSetupIntentId: "setup", stripePaymentMethodId: "card" }])(
  "asks for payment now on a hold whose last non-member has gone (%j)", async (payment) => {
    mocks.member.mockResolvedValue({ ...member, canLogin: true });
    mocks.read.mockResolvedValue({ ...booking, originBookingRequest: null, hasNonMembers: false, payment });
    expect(await notify()).toBe("sent");
    const { html, templateData } = mocks.send.mock.calls[0][0];
    expect(html).toContain("Complete Payment");
    expect(templateData.approvalNote).toBe("an admin has approved your booking. You can now complete payment to confirm it.");
  });

it("tells the owner of an approved draft that no beds are held and when it is removed (ALP-1283)", async () => {
  mocks.member.mockResolvedValue({ ...member, canLogin: true });
  mocks.read.mockResolvedValue({ ...booking, status: "DRAFT", originBookingRequest: null, draftExpiresAt: new Date("2026-07-04T00:00:00.000Z") });
  expect(await notify()).toBe("sent");
  const { html, templateData } = mocks.send.mock.calls[0][0];
  expect(templateData.approvalNote).toBe(
    "an admin has approved your booking. It is still a draft and no beds are held for it. Open it to complete the booking, which needs room in the lodge. It is removed after 4 Jul 2026, 12:00 pm if it has not been completed by then.",
  );
  expect(html).toContain(templateData.approvalNote);
  expect(html).toContain("/bookings/stay");
  expect(mocks.update).not.toHaveBeenCalled();
});

it.each([
  "credit", "expired stay", "failed authority", "no beds", "no emails", "nothing owed", "organiser pays", "saved card", "parent's saved card",
])("keeps existing links: %s", async (reason) => {
  if (reason === "failed authority") mocks.member.mockRejectedValueOnce(new Error());
  if (reason === "nothing owed") mocks.amount.mockResolvedValue({ dueCents: 0 });
  const card = { payment: { stripeCustomerId: "customer", stripeSetupIntentId: "setup", stripePaymentMethodId: "card" } };
  mocks.read.mockResolvedValue({ ...booking, noEmails: reason === "no emails", organiserSettled: reason === "organiser pays",
    ...(reason === "saved card" ? card : {}), parentBooking: reason === "parent's saved card" ? card : null, creditElectionCents: reason === "credit" ? 100 : null,
    checkIn: reason === "expired stay" ? new Date("2026-06-01") : booking.checkIn });
  const contact = ["credit", "expired stay", "failed authority"].includes(reason);
  expect(await notify(reason === "no beds")).toBe(contact ? "contact_club" : "sent");
  expect(mocks.update).not.toHaveBeenCalled();
  const { templateName, html } = mocks.send.mock.calls[0][0];
  expect(templateName).toBe("booking-review-approved");
  if (contact) expect(html).toContain("Contact the club");
  else expect(html).not.toContain("complete payment");
  if (reason === "no beds") expect(html).toContain("Please do not pay yet");
  expect(html).not.toContain("/pay/");
});

it.each([
  ["CONFIRMED", { memberId: "owner" }], ["PAYMENT_PENDING", { memberId: "owner" }],
  ["CONFIRMED", { memberId: null, member: null, organisation: { name: "Hill School", email: "office@school.test" } }],
])("points a %s booking paid by internet banking at its invoice, never at a card: %j", async (status, owner) => {
  mocks.read.mockResolvedValue({ ...booking, ...owner, status, payment: { source: "INTERNET_BANKING", status: "PENDING" } });
  expect(await notify()).toBe("sent");
  const { templateName, html } = mocks.send.mock.calls[0][0];
  expect(templateName).toBe("booking-review-approved");
  expect(html).toContain("the club&#39;s invoice");
  expect(html).not.toContain("/pay/");
  expect(mocks.update).not.toHaveBeenCalled();
});

it.each([
  ["a switch to internet banking", { payment: { source: "INTERNET_BANKING", status: "PENDING" } }, "the club&#39;s invoice"],
  ["a charge to the saved card", { status: "CONFIRMED", savedCardClaimAt: new Date() }, "an admin has approved your booking."],
])("makes no card link after %s that wins the lodge lock", async (_what, change, text) => {
  mocks.lock.mockImplementationOnce(async () => { mocks.read.mockResolvedValue({ ...booking, ...change }); });
  expect(await notify()).toBe("sent");
  expect(mocks.send.mock.calls[0][0].html).toContain(text);
  expect(mocks.send.mock.calls[0][0].html).not.toContain("/pay/");
  expect(mocks.update).not.toHaveBeenCalled();
});

it.each(["PENDING", "PAYMENT_PENDING", "CONFIRMED"])("tells an owner who may sign in at another address to sign in, and keeps their link: %s", async (status) => {
  mocks.read.mockResolvedValue({ ...booking, status });
  mocks.member.mockResolvedValue({ ...member, canLogin: true, inheritEmailFromId: "parent", inheritEmailFrom: { email: "parent@example.test" } });
  expect(await notify()).toBe("sent");
  const { templateName, html } = mocks.send.mock.calls[0][0];
  expect(templateName).toBe("booking-review-approved");
  expect(html).toContain("Sign in to the website");
  expect(html).not.toContain("/pay/");
  expect(mocks.update).not.toHaveBeenCalled();
});

it.each([[true], [false]])("sends the built-in wording only when the lodge has no beds: %s", async (noBeds) => {
  mocks.read.mockResolvedValue({ ...booking, status: "PAID" });
  expect(await notify(noBeds)).toBe("sent");
  expect(mocks.send.mock.calls[0][0].builtInWording ?? false).toBe(noBeds);
});

it.each(["PAID", "CANCELLED"])("does not mint or email after a concurrent change to %s", async (status) => {
  mocks.lock.mockImplementationOnce(async () => { mocks.read.mockResolvedValue({ ...booking, status }); });
  expect(await notify()).toBe("superseded");
  expect(mocks.send).not.toHaveBeenCalled();
  expect(mocks.update).not.toHaveBeenCalled();
});

const inheriting = (parentEmail: string) => ({ ...member, inheritEmailFromId: "parent", inheritEmailFrom: { email: parentEmail } });
/** The member is asked to contact the club, no link is made, and the earlier one stays. */
const expectNoLink = async () => {
  expect(await notify()).toBe("contact_club");
  expect(mocks.send).toHaveBeenCalledTimes(1);
  expect(mocks.send.mock.calls[0][0].templateName).toBe("booking-review-approved");
  expect(mocks.send.mock.calls[0][0].html).toContain("Contact the club");
  expect(mocks.send.mock.calls[0][0].html).not.toContain("/pay/");
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.create).not.toHaveBeenCalled();
};

it("makes no link for an owner with no login whose copy of a parent's address is old", async () => {
  mocks.read.mockResolvedValue({ ...booking, member: inheriting("moved@example.test") });
  await expectNoLink();
  expect(mocks.lock).not.toHaveBeenCalled();
});

it("sends the link to an owner with no login whose copy of a parent's address matches", async () => {
  mocks.read.mockResolvedValue({ ...booking, member: inheriting("Sam@Example.test") });
  expect(await notify()).toBe("sent");
  expect(mocks.send.mock.calls[0][0]).toMatchObject({ to: member.email, templateName: "booking-review-approved-payment-link" });
});

it.each([
  ["the parent's address", inheriting(member.email), inheriting("moved@example.test")],
  ["the owner's own address", member, { ...member, email: "moved@example.test" }],
])("makes no link when %s changes before the lodge lock is held", async (_what, before, changed) => {
  mocks.read.mockResolvedValue({ ...booking, member: before });
  mocks.lock.mockImplementationOnce(async () => { mocks.read.mockResolvedValue({ ...booking, member: changed }); });
  await expectNoLink();
  expect(mocks.lock).toHaveBeenCalledTimes(1);
});

it("leaves the old link alone when the owner has no address that receives mail", async () => {
  mocks.read.mockResolvedValue({ ...booking, member: { ...member, email: "walk-in-1@no-email.invalid" } });
  mocks.member.mockResolvedValue({ ...member, email: "walk-in-1@no-email.invalid" });
  expect(await notify()).toBe("not_sent");
  expect(mocks.send).not.toHaveBeenCalled();
  expect(mocks.update).not.toHaveBeenCalled();
});

it("sends the ordinary email, to be withheld, when \"No emails\" is turned on meanwhile", async () => {
  mocks.lock.mockImplementationOnce(async () => { mocks.read.mockResolvedValue({ ...booking, noEmails: true }); });
  mocks.send.mockResolvedValue({ status: "withheld_for_booking", reason: "booking_no_emails" });
  expect(await notify()).toBe("withheld");
  expect(mocks.send.mock.calls[0][0].templateName).toBe("booking-review-approved");
  expect(mocks.update).not.toHaveBeenCalled();
});

it("calls an email whose \"No emails\" switch could not be read not sent, not withheld", async () => {
  mocks.read.mockResolvedValue({ ...booking, status: "PAID" });
  mocks.send.mockResolvedValue({ status: "withheld_for_booking", reason: "booking_flag_unreadable" });
  expect(await notify()).toBe("not_sent");
});

it("asks the member to contact the club, never the raw error, when the link cannot be made", async () => {
  mocks.create.mockRejectedValueOnce(new Error("database gone"));
  expect(await notify()).toBe("contact_club");
  expect(mocks.send.mock.calls[0][0].html).toContain("Contact the club");
  expect(mocks.send.mock.calls[0][0].html).not.toContain("/pay/");
});

it.each([
  ["throw", "not_sent"], ["suppressed", "not_sent"],
  ["No emails turned on after the link was made", "withheld"], ["an unreadable No emails switch", "not_sent"],
])("revokes only the undelivered link on %s", async (failure, outcome) => {
  mocks.send.mockImplementationOnce(async ({ html }) => {
    if (failure === "throw") throw new Error(html);
    if (failure === "suppressed") return { status: "suppressed" };
    return { status: "withheld_for_booking", reason: outcome === "withheld" ? "booking_no_emails" : "booking_flag_unreadable" };
  });
  expect(await notify()).toBe(outcome);
  expect(mocks.update.mock.lastCall?.[0].where).toEqual({ id: "fresh", revokedAt: null, usedAt: null });
  expect(JSON.stringify(mocks.error.mock.calls)).not.toContain("/pay/");
});

it("keeps saved review wording valid without the new token", () => {
  const bodyText = "Hi {{firstName}}, complete payment. {{adminNotesLine}}View: {{bookingUrl}}";
  expect(validateEmailTemplateContent({ templateName: "booking-review-approved", subject: "Approved", bodyText }).issues).toEqual([]);
  expect(renderTemplateString(bodyText, { firstName: "Sam", adminNotesLine: "", bookingUrl: "" })).toContain("Hi Sam, complete payment.");
});

it.each([
  ["a sign-in message", true, false],
  ["a payment link", false, false],
  ["a message without beds", false, true],
])("says what the approval took off the stay: %s (ALP-1269)", async (_name, canLogin, noBeds) => {
  const left = "The night of 1 September has passed, so your booking is now for 2 to 4 September, for $100.00.";
  mocks.member.mockResolvedValue({ ...member, canLogin });
  mocks.read.mockResolvedValue({ ...booking, status: "PAYMENT_PENDING" });
  expect(await notify(noBeds, left)).toBe("sent");
  expect(mocks.send.mock.calls[0][0].html).toContain(left);
  expect(mocks.send.mock.calls[0][0].templateData.approvalNote).toContain(left);

  mocks.send.mockClear();
  expect(await notify(noBeds)).toBe("sent");
  expect(mocks.send.mock.calls[0][0].html).not.toContain("so your booking is now");
});
