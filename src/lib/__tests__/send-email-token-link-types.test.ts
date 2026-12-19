/**
 * `sendEmail`'s `templateData` accepts a `TokenLink` only for a
 * `TOKEN_LINK_TEMPLATES` email, and only under that row's link key
 * (`INV-AUTH-015`, #5635).
 *
 * An explicit type argument naming a wide data type (`sendEmail<"x",
 * EmailTemplateData>`) cannot be refused by the types, because it overrides
 * inference; `token-email-sender-census.test.ts` refuses it in the tree
 * instead, so no such case lives here.
 *
 * Each `@ts-expect-error` line MUST fail to type-check. The directive makes
 * that failure the passing state and turns a widened signature into a compile
 * error (TS2578, unused directive) under `tsc -p tsconfig.test.json`. Union
 * names and optional links are built with assertions or `declare`, which do
 * not narrow to the initialiser: a narrowed `"waitlist-offer"` would still
 * refuse the link, and would not pin the union check.
 *
 * The compiling calls are the other half of the same contract: a token-link
 * email, an optional link that may be empty, a composed calendar block that
 * is a plain string, and a union of two emails that share `resetUrl`.
 */
import { describe, expect, it } from "vitest";

import { sendEmail } from "@/lib/email/core";
import {
  sendAdminAlertTo,
  sendToAdmins,
  sendUnmuteableAdminAlert,
} from "@/lib/email/admin-alerts-shared";
import {
  buildTokenLink,
  type TokenLink,
  type TokenLinkTemplateName,
} from "@/lib/email-token-links";

const resetUrl = buildTokenLink("reset-password", "t");
const loginUrl = buildTokenLink("magic-login", "t");

const memberMail = {
  to: "member@example.org",
  bookingContext: "none" as const,
};

describe("#5635: a TokenLink is accepted only in TOKEN_LINK_TEMPLATES templateData", () => {
  it("refuses a token link on an email that is not on the list, under the wrong key, or through an admin wrapper", () => {
    const nonTokenEmail = () =>
      sendEmail({
        ...memberMail,
        subject: "Spot available",
        html: "<p>offer</p>",
        templateName: "waitlist-offer",
        templateData: {
          // @ts-expect-error — a TokenLink is not accepted on a non-token email (#5635)
          resetUrl,
        },
      });
    const wrongKey = () =>
      sendEmail({
        ...memberMail,
        subject: "Reset your password",
        html: "<p>reset</p>",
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
    const mixedName = "waitlist-offer" as "password-reset" | "waitlist-offer";
    const unionWithNonToken = () =>
      sendEmail({
        ...memberMail,
        subject: "Spot available",
        html: "<p>offer</p>",
        templateName: mixedName,
        templateData: {
          // @ts-expect-error — a union that includes a non-token email cannot carry a TokenLink (#5635)
          resetUrl,
        },
      });
    const nameOrUnknown = "unknown" as "password-reset" | "unknown";
    const unionWithUnknown = () =>
      sendEmail({
        ...memberMail,
        subject: "Reset your password",
        html: "<p>reset</p>",
        templateName: nameOrUnknown,
        templateData: {
          // @ts-expect-error — "unknown" is not a token-link email, so the union cannot carry a TokenLink (#5635)
          resetUrl,
        },
      });
    const anyTokenEmail = "magic-link-login" as TokenLinkTemplateName;
    const unionOfTokenEmails = () =>
      sendEmail({
        ...memberMail,
        subject: "Reset your password",
        html: "<p>reset</p>",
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

  it("refuses a TokenLink when an explicit type argument, a string key, or a never/any name would skip inference", () => {
    const explicitName = () =>
      sendEmail<"waitlist-offer">({
        ...memberMail,
        subject: "Spot available",
        html: "<p>offer</p>",
        templateName: "waitlist-offer",
        // @ts-expect-error — sendEmail<"waitlist-offer"> must still refuse a TokenLink (#5635)
        templateData: {
          resetUrl,
        },
      });
    const explicitDataNoName = () =>
      // @ts-expect-error — omitting templateName sends under "unknown", so a TokenLink is refused (#5635)
      sendEmail<"password-reset", { resetUrl: TokenLink }>({
        ...memberMail,
        subject: "Reset your password",
        html: "<p>reset</p>",
        templateData: {
          resetUrl,
        },
      });
    const key: string = "firstName";
    const computedKey = () =>
      sendEmail({
        ...memberMail,
        subject: "Reset your password",
        html: "<p>reset</p>",
        templateName: "password-reset",
        // @ts-expect-error — a string index key is not the template's link key (#5635)
        templateData: {
          [key]: loginUrl,
        },
      });
    const bag: Record<string, TokenLink> = { firstName: loginUrl };
    const recordBag = () =>
      sendEmail({
        ...memberMail,
        subject: "Reset your password",
        html: "<p>reset</p>",
        templateName: "password-reset",
        // @ts-expect-error — Record<string, TokenLink> is not accepted on a token-link email (#5635)
        templateData: bag,
      });
    const neverName = () =>
      sendEmail({
        ...memberMail,
        subject: "Spot available",
        html: "<p>offer</p>",
        templateName: undefined as never,
        templateData: {
          // @ts-expect-error — templateName typed never cannot carry a TokenLink (#5635)
          firstName: resetUrl,
        },
      });
    const anyName = () =>
      sendEmail({
        ...memberMail,
        subject: "Spot available",
        html: "<p>offer</p>",
        templateName: "waitlist-offer" as any,
        templateData: {
          // @ts-expect-error — templateName typed any cannot carry a TokenLink (#5635)
          firstName: resetUrl,
        },
      });

    expect(explicitName).toEqual(expect.any(Function));
    expect(explicitDataNoName).toEqual(expect.any(Function));
    expect(computedKey).toEqual(expect.any(Function));
    expect(recordBag).toEqual(expect.any(Function));
    expect(neverName).toEqual(expect.any(Function));
    expect(anyName).toEqual(expect.any(Function));
  });

  it("refuses a TokenLink in the subject and an any value in templateData", () => {
    const subjectLink = () =>
      sendEmail({
        ...memberMail,
        // @ts-expect-error — a TokenLink is not accepted as the subject (#5635)
        subject: resetUrl,
        html: "<p>reset</p>",
        templateName: "password-reset",
        templateData: { resetUrl },
      });
    const anyValue = "hidden" as any;
    const anyTemplateValue = () =>
      sendEmail({
        ...memberMail,
        subject: "Spot available",
        html: "<p>offer</p>",
        templateName: "waitlist-offer",
        templateData: {
          // @ts-expect-error — a templateData property typed any is refused (#5635)
          firstName: anyValue,
        },
      });

    expect(subjectLink).toEqual(expect.any(Function));
    expect(anyTemplateValue).toEqual(expect.any(Function));
  });

  it("refuses a TokenLink through every admin-alert wrapper and its build form", () => {
    const adminMail = {
      templateName: "admin-new-booking",
      preferenceKey: "adminNewBooking" as const,
    };
    const dataBesideBuild = () =>
      // @ts-expect-error — the build form takes no direct templateData, which would be checked while build's is sent (#5635)
      sendToAdmins({
        ...adminMail,
        templateData: {},
        build: async () => ({ subject: "s", html: "h", templateData: { resetUrl } }),
      });
    const buildReturnsLink = () =>
      sendToAdmins({
        ...adminMail,
        // @ts-expect-error — build's templateData is checked like the direct form's (#5635)
        build: async () => ({
          subject: "New booking",
          html: "<p>booking</p>",
          templateData: { resetUrl },
        }),
      });
    const alertTo = () =>
      sendAdminAlertTo({
        ...adminMail,
        emails: ["admin@example.org"],
        subject: "New booking",
        html: "<p>booking</p>",
        templateData: {
          // @ts-expect-error — sendAdminAlertTo cannot prove the template is on the token-link list (#5635)
          resetUrl,
        },
      });
    const linkAsRecipient = () =>
      sendAdminAlertTo({
        ...adminMail,
        // @ts-expect-error — a TokenLink is not an admin address (#5635)
        emails: [resetUrl],
        subject: "New booking",
        html: "<p>booking</p>",
      });
    const unmuteable = () =>
      sendUnmuteableAdminAlert({
        templateName: "admin-new-booking",
        requirement: { area: "support", level: "edit" },
        subject: "New booking",
        html: "<p>booking</p>",
        templateData: {
          // @ts-expect-error — sendUnmuteableAdminAlert cannot prove the template is on the token-link list (#5635)
          resetUrl,
        },
      });

    expect(dataBesideBuild).toEqual(expect.any(Function));
    expect(buildReturnsLink).toEqual(expect.any(Function));
    expect(alertTo).toEqual(expect.any(Function));
    expect(linkAsRecipient).toEqual(expect.any(Function));
    expect(unmuteable).toEqual(expect.any(Function));
  });

  it("refuses a TokenLink as text, to or logRecipient, and with a name that may be omitted", () => {
    const textLink = () =>
      sendEmail({
        ...memberMail,
        subject: "Reset your password",
        html: "<p>reset</p>",
        // @ts-expect-error — a TokenLink is not accepted as the plain-text body (#5635)
        text: resetUrl,
        templateName: "password-reset",
        templateData: { resetUrl },
      });
    const toLink = () =>
      sendEmail({
        bookingContext: "none",
        // @ts-expect-error — a TokenLink is not a recipient address (#5635)
        to: resetUrl,
        subject: "Reset your password",
        html: "<p>reset</p>",
        templateName: "password-reset",
        templateData: { resetUrl },
      });
    const logRecipientLink = () =>
      sendEmail({
        ...memberMail,
        subject: "Reset your password",
        html: "<p>reset</p>",
        // @ts-expect-error — a TokenLink is not accepted as the logged recipient (#5635)
        logRecipient: resetUrl,
        templateName: "password-reset",
        templateData: { resetUrl },
      });
    const optionalName = "password-reset" as string | undefined;
    const optionalNameLink = () =>
      sendEmail({
        ...memberMail,
        subject: "Reset your password",
        html: "<p>reset</p>",
        templateName: optionalName,
        templateData: {
          // @ts-expect-error — `N` falls back to `string` for a `string | undefined` name, and a `string` name cannot carry a TokenLink (#5635)
          resetUrl,
        },
      });
    const optionalTokenName = "password-reset" as "password-reset" | undefined;
    const optionalTokenNameLink = () =>
      sendEmail({
        ...memberMail,
        subject: "Reset your password",
        html: "<p>reset</p>",
        templateName: optionalTokenName,
        templateData: {
          // @ts-expect-error — `N` falls back to `string` here too, not `"password-reset"`, so the `string` name refuses the TokenLink (#5635)
          resetUrl,
        },
      });

    // The two cases above never reach the `N | DefaultTemplateName` arm: `N`
    // widens to `string`. Pinning `N` reaches it, and the arm refuses the link
    // because the name may be omitted and then is sent as "unknown".
    const pinnedOptionalTokenNameLink = () =>
      // @ts-expect-error — a name that may be omitted is checked as "password-reset" | "unknown", so it cannot carry a TokenLink (#5635)
      sendEmail<"password-reset", { resetUrl: TokenLink }>({
        ...memberMail,
        subject: "Reset your password",
        html: "<p>reset</p>",
        templateName: optionalTokenName,
        templateData: { resetUrl },
      });

    expect(textLink).toEqual(expect.any(Function));
    expect(toLink).toEqual(expect.any(Function));
    expect(logRecipientLink).toEqual(expect.any(Function));
    expect(optionalNameLink).toEqual(expect.any(Function));
    expect(optionalTokenNameLink).toEqual(expect.any(Function));
    expect(pinnedOptionalTokenNameLink).toEqual(expect.any(Function));
  });

  it("still accepts a token-link email, an optional empty chore link, and a composed calendar block", () => {
    const passwordReset = () =>
      sendEmail({
        ...memberMail,
        subject: "Reset your password",
        html: "<p>reset</p>",
        templateName: "password-reset",
        templateData: { resetUrl },
      });
    const choreRoster = (choreLink: TokenLink | undefined) =>
      sendEmail({
        ...memberMail,
        subject: "Your chore roster",
        html: "<p>chores</p>",
        templateName: "chore-roster",
        templateData: { choreLink: choreLink ?? "" },
      });
    const bookingConfirmed = () =>
      sendEmail({
        ...memberMail,
        subject: "Booking confirmed",
        html: "<p>confirmed</p>",
        templateName: "booking-confirmed",
        templateData: { ical: "Add to calendar: https://example.org/calendar" },
      });
    const htmlMayHoldAWidenedLink = () =>
      sendEmail({
        ...memberMail,
        subject: "Reset your password",
        html: `<p>${resetUrl}</p>`,
        templateName: "password-reset",
        templateData: { resetUrl },
      });
    const sharedResetName = "password-reset" as
      | "password-reset"
      | "admin-password-reset";
    const sharedResetKey = () =>
      sendEmail({
        ...memberMail,
        subject: "Reset your password",
        html: "<p>reset</p>",
        templateName: sharedResetName,
        templateData: { resetUrl },
      });
    const optionalName = "waitlist-offer" as string | undefined;
    const optionalNamePlainData = () =>
      sendEmail({
        ...memberMail,
        subject: "Spot available",
        html: "<p>offer</p>",
        templateName: optionalName,
        templateData: { firstName: "Ana" },
      });

    expect(optionalNamePlainData).toEqual(expect.any(Function));
    expect(passwordReset).toEqual(expect.any(Function));
    expect(choreRoster).toEqual(expect.any(Function));
    expect(bookingConfirmed).toEqual(expect.any(Function));
    expect(htmlMayHoldAWidenedLink).toEqual(expect.any(Function));
    expect(sharedResetKey).toEqual(expect.any(Function));
  });
});
