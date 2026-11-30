import { beforeEach, describe, expect, it, vi } from "vitest";

// #5501: the "Page" row of the officer's issue-report alert shows the page
// address the app stored, not the title the member's browser sent. The title is
// free text, so it gets a row of its own, labelled, and only when there is one.
// Pinned in the built-in HTML and in the editable body the sender's tokens fill.

const { sendToAdminsMock } = vi.hoisted(() => ({
  sendToAdminsMock: vi.fn<(input: unknown) => Promise<void>>(async () => undefined),
}));

vi.mock("@/lib/email/admin-alerts-shared", () => ({
  getAdminAlertEmails: vi.fn(),
  sendAdminAlertTo: vi.fn(),
  sendToAdmins: sendToAdminsMock,
  shouldSendDirectAdminSystemEmail: vi.fn(),
}));

import { EMAIL_AUDIT_DEFAULTS } from "@/lib/email-message-audit-defaults";
import { renderTemplateString } from "@/lib/email-message-renderer";
import { sendAdminIssueReportAlert } from "@/lib/email/admin-alerts-ops";

const PAGE_URL = "https://club.example/book?step=review";
const REPORT = {
  memberName: "Casey Member",
  memberEmail: "casey@example.com",
  pageUrl: PAGE_URL,
  description: "The review step shows the wrong guest ages.",
  issueReportUrl: "https://club.example/admin/issue-reports?report=issue-1",
  hasScreenshot: false,
};

type SentAlert = { html: string; templateData: Record<string, string | boolean> };

async function sendAlert(pageTitle: string | null): Promise<SentAlert> {
  await sendAdminIssueReportAlert({ ...REPORT, pageTitle });
  return sendToAdminsMock.mock.calls[0]![0] as SentAlert;
}

/** The text of the `<td>` after the one labelled `label`, or null. */
function infoRow(html: string, label: string): string | null {
  const match = html.match(new RegExp(`>${label}</td>\\s*<td[^>]*>([^<]*)</td>`));
  return match ? match[1]! : null;
}

describe("the issue-report alert's page rows (#5501)", () => {
  beforeEach(() => sendToAdminsMock.mockClear());

  it("shows the page address in the Page row and the escaped title in its own row", async () => {
    const { html } = await sendAlert("Book <b>now</b> | https://evil.example");

    expect(infoRow(html, "Page")).toBe(PAGE_URL);
    expect(infoRow(html, "Page title")).toBe("Book &lt;b&gt;now&lt;/b&gt; | https://evil.example");
  });

  it("has no Page title row when the browser sent no title", async () => {
    const { html } = await sendAlert(null);

    expect(infoRow(html, "Page")).toBe(PAGE_URL);
    expect(html).not.toContain("Page title");
  });

  it("writes the same two lines in the default editable body, and no title line without one", async () => {
    const { defaultBody } = EMAIL_AUDIT_DEFAULTS["admin-issue-report"];

    const withTitle = renderTemplateString(defaultBody, (await sendAlert("Book a Stay")).templateData);
    expect(withTitle).toContain(`\nPage: ${PAGE_URL}\nPage title: Book a Stay\nScreenshot:`);

    sendToAdminsMock.mockClear();
    const withoutTitle = renderTemplateString(defaultBody, (await sendAlert(null)).templateData);
    expect(withoutTitle).toContain(`\nPage: ${PAGE_URL}\nScreenshot:`);
    expect(withoutTitle).not.toContain("Page title");
  });

  it("keeps {{pageTitle}} as the title alone in an officer-edited body, never the address", async () => {
    const edited = "Reported from: {{pageTitle}} ({{pageUrl}})";

    expect(renderTemplateString(edited, (await sendAlert("Book a Stay")).templateData))
      .toBe(`Reported from: Book a Stay (${PAGE_URL})`);
    sendToAdminsMock.mockClear();
    expect(renderTemplateString(edited, (await sendAlert(null)).templateData))
      .toBe(`Reported from:  (${PAGE_URL})`);
  });
});
