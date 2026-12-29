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
const notify = (noBeds = false) => sendReviewApprovedNotice("stay", "Bring a torch", CLUB_FORMAT_TEST, noBeds);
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
] as const)("matches the signed-in page for %s / %j", async (status, payment, action) => {
  mocks.member.mockResolvedValue({ ...member, canLogin: true });
  mocks.read.mockResolvedValue({ ...booking, status, payment });
  expect(await notify()).toBe("sent");
  const { html, templateData, bookingContext } = mocks.send.mock.calls[0][0];
  expect(html).toContain(action);
  expect(html).toContain("/bookings/stay");
  expect(html).toContain(templateData.approvalNote);
  expect(renderTemplateString(EMAIL_AUDIT_DEFAULTS["booking-review-approved"].defaultBody, templateData)).toContain(templateData.approvalNote);
  expect(bookingContext.recipient.memberId).toBe("owner");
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

it.each(["PAID", "CANCELLED"])("does not mint or email after a concurrent change to %s", async (status) => {
  mocks.lock.mockImplementationOnce(async () => { mocks.read.mockResolvedValue({ ...booking, status }); });
  expect(await notify()).toBe("superseded");
  expect(mocks.send).not.toHaveBeenCalled();
  expect(mocks.update).not.toHaveBeenCalled();
});

it("does not send the old address a link once the owner's address changes", async () => {
  mocks.lock.mockImplementationOnce(async () => {
    mocks.read.mockResolvedValue({ ...booking, member: { ...member, email: "new@example.test" } });
  });
  expect(await notify()).toBe("not_sent");
  expect(mocks.send).not.toHaveBeenCalled();
  expect(mocks.update).not.toHaveBeenCalled();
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
  mocks.send.mockResolvedValue({ status: "withheld_for_booking" });
  expect(await notify()).toBe("not_sent");
  expect(mocks.send.mock.calls[0][0].templateName).toBe("booking-review-approved");
  expect(mocks.update).not.toHaveBeenCalled();
});

it("asks the member to contact the club, never the raw error, when the link cannot be made", async () => {
  mocks.create.mockRejectedValueOnce(new Error("database gone"));
  expect(await notify()).toBe("contact_club");
  expect(mocks.send.mock.calls[0][0].html).toContain("Contact the club");
  expect(mocks.send.mock.calls[0][0].html).not.toContain("/pay/");
});

it.each(["throw", "suppressed"])("revokes only the undelivered link on %s", async (failure) => {
  mocks.send.mockImplementationOnce(async ({ html }) => {
    if (failure === "throw") throw new Error(html);
    return { status: "suppressed" };
  });
  expect(await notify()).toBe("not_sent");
  expect(mocks.update.mock.lastCall?.[0].where).toEqual({ id: "fresh", revokedAt: null, usedAt: null });
  expect(JSON.stringify(mocks.error.mock.calls)).not.toContain("/pay/");
});

it("keeps saved review wording valid without the new token", () => {
  const bodyText = "Hi {{firstName}}, complete payment. {{adminNotesLine}}View: {{bookingUrl}}";
  expect(validateEmailTemplateContent({ templateName: "booking-review-approved", subject: "Approved", bodyText }).issues).toEqual([]);
  expect(renderTemplateString(bodyText, { firstName: "Sam", adminNotesLine: "", bookingUrl: "" })).toContain("Hi Sam, complete payment.");
});
