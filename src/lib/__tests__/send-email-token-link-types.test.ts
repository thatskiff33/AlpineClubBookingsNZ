/**
 * `sendEmail` accepts a `TokenLink` only for a `TOKEN_LINK_TEMPLATES` email,
 * and only under that row's link key (`INV-AUTH-015`, #5635).
 *
 * Each `@ts-expect-error` line MUST fail to type-check. The directive makes
 * that failure the passing state and turns a widened `sendEmail` signature
 * into a compile error (TS2578, unused directive) under
 * `tsc -p tsconfig.test.json`. The compiling calls are the other half of the
 * same contract: a token-link email, an optional link that may be empty, and
 * a composed calendar block that is a plain string.
 */
import { describe, expect, it } from "vitest";

import { sendEmail } from "@/lib/email/core";
import { sendToAdmins } from "@/lib/email/admin-alerts-shared";
import {
  buildTokenLink,
  type TokenLinkTemplateName,
} from "@/lib/email-token-links";

const resetUrl = buildTokenLink("reset-password", "t");

describe("#5635: a TokenLink is accepted only for a TOKEN_LINK_TEMPLATES email", () => {
  it("refuses a token link on an email that is not on the list, under the wrong key, or through an admin wrapper", () => {
    const nonTokenEmail = () =>
      sendEmail({
        to: "member@example.org",
        subject: "Spot available",
        html: "<p>offer</p>",
        bookingContext: "none",
        templateName: "waitlist-offer",
        templateData: {
          // @ts-expect-error — a TokenLink is not accepted on a non-token email (#5635)
          resetUrl,
        },
      });
    const wrongKey = () =>
      sendEmail({
        to: "member@example.org",
        subject: "Reset your password",
        html: "<p>reset</p>",
        bookingContext: "none",
        templateName: "password-reset",
        templateData: {
          // @ts-expect-error — password-reset carries its link as resetUrl, not loginUrl (#5635)
          loginUrl: resetUrl,
        },
      });
    const adminWrapper = () =>
      sendToAdmins({
        templateName: "admin-new-booking",
        preferenceKey: "adminNewBooking",
        subject: "New booking",
        html: "<p>booking</p>",
        templateData: {
          // @ts-expect-error — sendToAdmins cannot prove the template is on the token-link list (#5635)
          resetUrl,
        },
      });
    const mixedName: "password-reset" | "waitlist-offer" = "waitlist-offer";
    const unionWithNonToken = () =>
      sendEmail({
        to: "member@example.org",
        subject: "Spot available",
        html: "<p>offer</p>",
        bookingContext: "none",
        templateName: mixedName,
        templateData: {
          // @ts-expect-error — a union that includes a non-token email cannot carry a TokenLink (#5635)
          resetUrl,
        },
      });
    const nameOrUnknown: "password-reset" | "unknown" = "unknown";
    const unionWithUnknown = () =>
      sendEmail({
        to: "member@example.org",
        subject: "Reset your password",
        html: "<p>reset</p>",
        bookingContext: "none",
        templateName: nameOrUnknown,
        templateData: {
          // @ts-expect-error — "unknown" is not a token-link email, so the union cannot carry a TokenLink (#5635)
          resetUrl,
        },
      });
    const anyTokenEmail: TokenLinkTemplateName = "magic-link-login";
    const unionOfTokenEmails = () =>
      sendEmail({
        to: "member@example.org",
        subject: "Reset your password",
        html: "<p>reset</p>",
        bookingContext: "none",
        templateName: anyTokenEmail,
        templateData: {
          // @ts-expect-error — resetUrl is not the link key of every token-link email (#5635)
          resetUrl,
        },
      });

    expect(nonTokenEmail).toEqual(expect.any(Function));
    expect(wrongKey).toEqual(expect.any(Function));
    expect(adminWrapper).toEqual(expect.any(Function));
    expect(unionWithNonToken).toEqual(expect.any(Function));
    expect(unionWithUnknown).toEqual(expect.any(Function));
    expect(unionOfTokenEmails).toEqual(expect.any(Function));
  });

  it("still accepts a token-link email, an optional empty chore link, and a composed calendar block", () => {
    const passwordReset = () =>
      sendEmail({
        to: "member@example.org",
        subject: "Reset your password",
        html: "<p>reset</p>",
        bookingContext: "none",
        templateName: "password-reset",
        templateData: { resetUrl },
      });
    const choreLink: ReturnType<typeof buildTokenLink> | undefined = undefined;
    const choreRoster = () =>
      sendEmail({
        to: "member@example.org",
        subject: "Your chore roster",
        html: "<p>chores</p>",
        bookingContext: "none",
        templateName: "chore-roster",
        templateData: { choreLink: choreLink ?? "" },
      });
    const bookingConfirmed = () =>
      sendEmail({
        to: "member@example.org",
        subject: "Booking confirmed",
        html: "<p>confirmed</p>",
        bookingContext: "none",
        templateName: "booking-confirmed",
        templateData: { ical: "Add to calendar: https://example.org/calendar" },
      });
    const sharedResetName: "password-reset" | "admin-password-reset" =
      "password-reset";
    const sharedResetKey = () =>
      sendEmail({
        to: "member@example.org",
        subject: "Reset your password",
        html: "<p>reset</p>",
        bookingContext: "none",
        templateName: sharedResetName,
        templateData: { resetUrl },
      });

    expect(passwordReset).toEqual(expect.any(Function));
    expect(choreRoster).toEqual(expect.any(Function));
    expect(bookingConfirmed).toEqual(expect.any(Function));
    expect(sharedResetKey).toEqual(expect.any(Function));
  });
});
