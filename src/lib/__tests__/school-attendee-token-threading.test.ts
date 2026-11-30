import { afterEach, describe, expect, it, vi } from "vitest";

// #1797: school-attendee-confirmation is a registered (admin-editable)
// template. Its default body carries the whole confirm link as {{confirmUrl}}
// (INV-AUTH-015), so the sender MUST thread it into sendEmail's templateData —
// otherwise an admin override would render the confirm link blank — and must
// not hand the raw token to the template. The render-path test drives
// sampleData, not the real sender, so this guards the actual behaviour.
vi.mock("@/lib/email/core", () => ({
  sendEmail: vi.fn().mockResolvedValue(undefined),
}));

import { sendEmail } from "@/lib/email/core";
import { sendSchoolAttendeeConfirmationEmail } from "../email/booking-requests";

const mockedSendEmail = vi.mocked(sendEmail);

afterEach(() => {
  mockedSendEmail.mockClear();
});

describe("school-attendee confirmation threads its confirm-link token (#1797)", () => {
  it("passes the whole confirm link, not the raw token, in templateData", async () => {
    await sendSchoolAttendeeConfirmationEmail({
      bookingContext: {
        bookingId: "bk_test",
        recipientMemberId: "member_1",
      },
      email: "coordinator@school.example",
      firstName: "Sam",
      schoolName: "Example School",
      token: "tok-abc123",
      checkIn: new Date("2026-08-01"),
      checkOut: new Date("2026-08-03"),
      guestCount: 12,
      isReminder: false,
    });

    expect(mockedSendEmail).toHaveBeenCalledTimes(1);
    const call = mockedSendEmail.mock.calls[0][0];
    expect(call.templateName).toBe("school-attendee-confirmation");
    // The required body token {{confirmUrl}} is the link on the configured
    // origin; the raw token never reaches the template.
    expect(call.templateData?.confirmUrl).toBe(
      "http://localhost:3000/school-bookings/confirm/tok-abc123",
    );
    expect(call.templateData).not.toHaveProperty("token");
  });
});
