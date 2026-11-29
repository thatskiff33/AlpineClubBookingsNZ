// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MailFeedbackCard } from "../mail-feedback-card";

const access = vi.hoisted(() => ({ fullAdmin: true }));

vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { accessRoles: ["ADMIN"] } }, status: "authenticated" }),
}));
vi.mock("@/lib/access-roles", () => ({ isFullAdmin: () => access.fullAdmin }));

const relay = (overrides: Record<string, unknown> = {}) =>
  ({
    kind: "relay",
    service: "smtp2go",
    serviceLabel: "SMTP2GO",
    webhookPath: "/api/webhooks/mail-feedback/smtp2go",
    credentialKey: "smtp2go_webhook_password",
    secretState: "not_set",
    secretSetAt: null,
    ...overrides,
  }) as const;

// #5520: the Email Deliverability page's card for connecting a relay
// service's bounce and complaint reports.
describe("MailFeedbackCard (#5520)", () => {
  beforeEach(() => {
    access.fullAdmin = true;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("MUTATION: shows whether the service is connected and the address to give it", () => {
    render(<MailFeedbackCard setup={relay()} />);
    expect(screen.getByText("Not connected")).toBeTruthy();
    expect(screen.getByText(/webhook:<password>@localhost(:\d+)?\/api\/webhooks\/mail-feedback\/smtp2go$/)).toBeTruthy();
  });

  it("shows a stored secret as connected", () => {
    render(<MailFeedbackCard setup={relay({ secretState: "set", secretSetAt: "2026-06-30T00:00:00.000Z" })} />);
    expect(screen.getByText("Connected")).toBeTruthy();
  });

  it("MUTATION: saves a generated password, write-only, under the service's credential key", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<MailFeedbackCard setup={relay()} />);

    fireEvent.click(screen.getByRole("button", { name: "Generate" }));
    const field = screen.getByLabelText(/Webhook password/) as HTMLInputElement;
    const generated = field.value;
    expect(generated).toMatch(/^[A-Za-z0-9_-]{43}$/);
    fireEvent.click(screen.getByRole("button", { name: "Save webhook password" }));

    await waitFor(() => expect(screen.getByText("Connected")).toBeTruthy());
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/admin/integrations/credentials");
    expect(JSON.parse(String(init.body))).toEqual({
      provider: "mail-feedback",
      key: "smtp2go_webhook_password",
      value: generated,
    });
    expect(field.value).toBe("");
  });

  it("MUTATION: lets only a Full Admin enter the secret", () => {
    access.fullAdmin = false;
    render(<MailFeedbackCard setup={relay({ service: "resend", serviceLabel: "Resend", credentialKey: "resend_signing_secret" })} />);
    expect((screen.getByLabelText(/Signing secret/) as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Generate" })).toBeNull();
    expect(screen.getByText(/Only a Full Admin can set the signing secret/)).toBeTruthy();
  });

  it("tells a club whose relay names no service how to turn reports on", () => {
    render(<MailFeedbackCard setup={{ kind: "relay-undeclared" }} />);
    expect(screen.getByText(/set EMAIL_RELAY_SERVICE/)).toBeTruthy();
  });

  it("shows nothing for SES, whose reports come through SNS", () => {
    const { container } = render(<MailFeedbackCard setup={{ kind: "aws-ses" }} />);
    expect(container.textContent).toBe("");
  });
});
