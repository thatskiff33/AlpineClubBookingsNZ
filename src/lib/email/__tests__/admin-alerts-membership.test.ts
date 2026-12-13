import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// #1938: the admin-initiated member-delete alert deep-links to the review queue
// (/admin/deletion-requests), not the member record, so a second admin can act
// on it directly.
const h = vi.hoisted(() => ({
  sendToAdmins: vi.fn(),
  shouldSendDirectAdminSystemEmail: vi.fn().mockResolvedValue(true),
  sendEmail: vi.fn().mockResolvedValue({ status: "sent" }),
  deleteRequestedTemplate: vi.fn(
    (_data: { reviewUrl: string }) => "<html>delete requested</html>",
  ),
}));

vi.mock("../admin-alerts-shared", () => ({
  sendToAdmins: h.sendToAdmins,
  shouldSendDirectAdminSystemEmail: h.shouldSendDirectAdminSystemEmail,
}));
vi.mock("../core", () => ({ sendEmail: h.sendEmail }));
// Derived from the module's own exports (#2689 review), so a new template
// cannot arrive here as `undefined`.
vi.mock("@/lib/email-templates/admin-membership", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  adminMemberDeleteRequestedTemplate: h.deleteRequestedTemplate,
}));

import { sendAdminMemberDeleteRequestedAlert } from "@/lib/email/admin-alerts-membership";
import { adminHref } from "@/lib/admin-hubs";

const ORIGINAL_URL = process.env.NEXTAUTH_URL;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEXTAUTH_URL = "https://club.example.test";
});
afterEach(() => {
  process.env.NEXTAUTH_URL = ORIGINAL_URL;
});

describe("sendAdminMemberDeleteRequestedAlert (#1938)", () => {
  it(`deep-links the review email at ${adminHref("deletion-requests")}, not the member page`, async () => {
    await sendAdminMemberDeleteRequestedAlert({
      requesterName: "Admin One",
      memberId: "member-42",
      memberName: "Erroneous Record",
      reason: "Duplicate created in error",
    });

    expect(h.deleteRequestedTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        reviewUrl: `https://club.example.test${adminHref("deletion-requests")}`,
      }),
    );
    const reviewUrl = h.deleteRequestedTemplate.mock.calls[0]?.[0].reviewUrl;
    expect(reviewUrl).not.toContain(`${adminHref("members")}/`);
  });

  // #5499: the builder used to paste NEXTAUTH_URL in as written, so a setting
  // with a trailing slash or a path gave `https://club.example.test//admin/...`.
  it.each(["https://club.example.test/", "https://club.example.test/bookings/"])(
    "builds a well-formed link when the setting is %s",
    async (setting) => {
      process.env.NEXTAUTH_URL = setting;
      await sendAdminMemberDeleteRequestedAlert({
        requesterName: "Admin One",
        memberId: "member-42",
        memberName: "Erroneous Record",
        reason: "Duplicate created in error",
      });

      expect(h.deleteRequestedTemplate.mock.calls.at(-1)?.[0].reviewUrl).toBe(
        `https://club.example.test${adminHref("deletion-requests")}`,
      );
    },
  );

  it("sends via the dedicated member-delete-request alert category", async () => {
    await sendAdminMemberDeleteRequestedAlert({
      requesterName: "Admin One",
      memberId: "member-42",
      memberName: "Erroneous Record",
      reason: "Duplicate created in error",
    });

    // #1938: this alert now filters on its own dedicated `adminMemberDeleteRequest`
    // preference key (additive, default on) rather than the shared
    // `adminFamilyGroupRequest` ("Member requests") category, so an admin who
    // mutes family-group/application alerts no longer silently mutes
    // delete-request review alerts.
    expect(h.sendToAdmins).toHaveBeenCalledWith(
      expect.objectContaining({
        templateName: "admin-member-delete-requested",
        preferenceKey: "adminMemberDeleteRequest",
      }),
    );
  });
});
