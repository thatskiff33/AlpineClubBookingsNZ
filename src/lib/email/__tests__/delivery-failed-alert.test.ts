import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  overrides: new Map<string, { subject: string | null; bodyText: string | null }>(),
  sendEmail: vi.fn(),
  getAdminEmails: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    emailTemplateOverride: {
      findUnique: async ({ where }: { where: { templateName: string } }) =>
        mocks.overrides.get(where.templateName) ?? null,
    },
  },
}));
vi.mock("@/lib/email", () => ({
  sendEmail: mocks.sendEmail,
  getAdminEmails: mocks.getAdminEmails,
}));

import { getEmailTemplateDefinition } from "@/lib/email-message-registry";
import { prepareEmailMessage, validateEmailTemplateContent } from "@/lib/email-message-renderer";
import { adminEmailWithheldTemplate } from "@/lib/email-templates/admin-ops";
import { alertOfficersOfUndeliveredEmail } from "@/lib/email/delivery-failed-alert";

type Undelivered = Parameters<typeof alertOfficersOfUndeliveredEmail>[0];

const EMAIL = { recipient: "member@example.org", templateName: "booking-modified" };
const RETRIES_RAN_OUT: Undelivered = { ...EMAIL, attemptCount: 3 };
const UNCONFIRMED: Undelivered = { ...EMAIL, stranded: "unconfirmed" };
const NEVER_SENT: Undelivered = { ...EMAIL, stranded: "never_sent" };

const SAVED_FAILURE_WORDING = {
  subject: "Our own failure title",
  bodyText:
    "Please send it again: {{originalRecipient}} {{originalTemplateName}} failed {{attemptCount}} times and will not be retried.",
};

/** What an officer reads: the sender's message, through the real saved-wording step. */
async function readAlert(email: Undelivered) {
  await alertOfficersOfUndeliveredEmail(email);
  expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
  const sent = mocks.sendEmail.mock.calls[0]![0];
  return prepareEmailMessage(sent);
}

beforeEach(() => {
  mocks.overrides.clear();
  mocks.sendEmail.mockReset().mockResolvedValue(undefined);
  mocks.getAdminEmails.mockReset().mockResolvedValue(["officer@example.org"]);
});

// ALP-1115: every alert here used to go out as `admin-email-failure`, so a club's
// saved "will not be retried" replaced "it may have arrived, check first", and an
// officer could send a member a second copy.
describe.each([
  ["no saved wording", false],
  ["a saved wording for admin-email-failure", true],
])("alertOfficersOfUndeliveredEmail with %s", (_label, saved) => {
  beforeEach(() => {
    if (saved) mocks.overrides.set("admin-email-failure", SAVED_FAILURE_WORDING);
  });

  it("says an unconfirmed email may have arrived, and to check before re-sending", async () => {
    const { subject, html, bodyOverrideApplied } = await readAlert(UNCONFIRMED);
    expect(bodyOverrideApplied).toBe(false);
    expect(subject).toBe("Email delivery not confirmed");
    expect(html).toContain("may or may not have been delivered");
    expect(html).toContain("will not be sent again automatically");
    expect(html).toContain("Check with the recipient before you press Try again");
    expect(html).toContain("member@example.org");
  });

  it("says an email with no copy was never sent, and to look for a newer one first", async () => {
    const { subject, html, bodyOverrideApplied } = await readAlert(NEVER_SENT);
    expect(bodyOverrideApplied).toBe(false);
    expect(subject).toBe("Email delivery permanently failed");
    expect(html).toContain("This email was never sent");
    expect(html).toContain("check the recipient has not had a newer copy");
  });

  it("leaves the held-back email alert's own text alone", async () => {
    const html = adminEmailWithheldTemplate({
      emailName: "Booking Modified",
      templateName: "booking-modified",
      bookingId: "bk_1",
      nextStep: "retry-job",
    });
    const prepared = await prepareEmailMessage({ templateName: "admin-email-withheld", subject: "Held back", html });
    expect(prepared.bodyOverrideApplied).toBe(false);
    expect(prepared.html).toContain("do not send it again yourself");
  });

  it("uses the club's wording, when there is one, for an email whose retries ran out", async () => {
    const { subject, html, bodyOverrideApplied } = await readAlert(RETRIES_RAN_OUT);
    expect(bodyOverrideApplied).toBe(saved);
    expect(subject).toBe(saved ? "Our own failure title" : "Email delivery permanently failed");
    expect(html).toContain(
      saved
        ? "member@example.org booking-modified failed 3 times and will not be retried"
        : "Email to member@example.org (template: booking-modified) has failed after 3 attempts and will not be retried",
    );
  });
});

describe("a saved wording for admin-email-interrupted", () => {
  const definition = getEmailTemplateDefinition("admin-email-interrupted")!;

  it.each([
    [UNCONFIRMED, "Email delivery not confirmed", "may or may not have been delivered", "before you press Try again"],
    [NEVER_SENT, "Email delivery permanently failed", "This email was never sent", "has not had a newer copy"],
  ])("still says what happened to this email and what to do: %o", async (email, title, outcome, whatToDo) => {
    // The form saved with its default text, plus a line of the club's own.
    mocks.overrides.set("admin-email-interrupted", {
      subject: definition.defaultSubject,
      bodyText: `${definition.defaultBody}\n\nRing the office first.`,
    });
    const { subject, html, bodyOverrideApplied } = await readAlert(email);
    expect(bodyOverrideApplied).toBe(true);
    expect(subject).toBe(title);
    for (const text of [outcome, whatToDo, "member@example.org", "booking-modified", "Ring the office first."]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain("{{");
  });

  it("cannot be saved without the sentences that differ per email", () => {
    const { missingRequiredTokens } = validateEmailTemplateContent({
      templateName: "admin-email-interrupted",
      subject: "",
      bodyText: "{{originalRecipient}} {{originalTemplateName}} was not sent. Send it again.",
    });
    expect(missingRequiredTokens).toEqual(["interruptedOutcome", "interruptedWhatToDo"]);
  });

  it("cannot be saved with a subject that titles both cases the same", () => {
    // MUTATION PROOF: drop its row from REQUIRED_SUBJECT_TEMPLATE_TOKENS and this fails.
    const check = (subject: string) =>
      validateEmailTemplateContent({ templateName: "admin-email-interrupted", subject, bodyText: definition.defaultBody });
    const typedByHand = check("Email failed, please send it again");
    expect(typedByHand.missingRequiredSubjectTokens).toEqual(["interruptedLabel"]);
    expect(typedByHand.issues.map(({ message }) => message).join()).toContain("may already have arrived");
    expect(check("Lodge office: {{interruptedLabel}}").issues).toEqual([]);
    expect(check(definition.defaultSubject).issues).toEqual([]);
  });
});

it.each(["admin-email-failure", "admin-email-withheld", "admin-email-interrupted"])(
  "raises no alert about an undelivered %s alert",
  async (templateName) => {
    await alertOfficersOfUndeliveredEmail({ ...UNCONFIRMED, templateName });
    await alertOfficersOfUndeliveredEmail({ ...RETRIES_RAN_OUT, templateName });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  },
);
