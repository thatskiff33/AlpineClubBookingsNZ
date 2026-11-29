// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MailFeedbackSetup } from "@/lib/email/mail-feedback/setup";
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
    secretVersion: null,
    unusedSecrets: [],
    ...overrides,
  }) as MailFeedbackSetup;

const VERSION = "a".repeat(64);
const stored = { secretState: "set", secretSetAt: "2026-06-30T00:00:00.000Z", secretVersion: VERSION };
const unused = (service: "mailgun" | "postmark", serviceLabel: string, credentialKey: string) => ({
  service,
  serviceLabel,
  credentialKey,
  state: "set" as const,
  setAt: "2026-06-30T00:00:00.000Z",
  version: `${service}-version`,
});
const ok = () => vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));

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
    render(<MailFeedbackCard setup={relay(stored)} />);
    expect(screen.getByText("Connected")).toBeTruthy();
  });

  it("MUTATION: removes the stored secret at the version the page showed, and shows the service as not connected", async () => {
    const fetchMock = ok();
    vi.stubGlobal("fetch", fetchMock);
    render(<MailFeedbackCard setup={relay(stored)} />);

    fireEvent.click(screen.getByRole("button", { name: "Remove stored webhook password" }));

    await waitFor(() => expect(screen.getByText("Not connected")).toBeTruthy());
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`/api/admin/integrations/mail-feedback/credentials?key=smtp2go_webhook_password&version=${VERSION}`);
    expect(init.method).toBe("DELETE");
    expect(screen.getByText(/Reports from SMTP2GO are refused until a new one is saved/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove stored webhook password" })).toBeNull();
  });

  it("offers no removal when nothing is stored", () => {
    render(<MailFeedbackCard setup={relay()} />);
    expect(screen.queryByRole("button", { name: /^Remove/ })).toBeNull();
  });

  it("MUTATION: a secret saved here can be removed without reloading, at the version the save returned", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "DELETE"
        ? new Response(JSON.stringify({ ok: true }), { status: 200 })
        : new Response(JSON.stringify({ ok: true, setAt: "2026-07-01T00:00:00.000Z", version: "new-version" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<MailFeedbackCard setup={relay()} />);

    fireEvent.click(screen.getByRole("button", { name: "Generate" }));
    fireEvent.click(screen.getByRole("button", { name: "Save webhook password" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove stored webhook password" }));

    await waitFor(() => expect(screen.getByText("Not connected")).toBeTruthy());
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("version=new-version");
  });

  it("MUTATION: keeps the secret shown as stored when the removal is refused", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "This was changed or removed since the page loaded." }), { status: 409 })),
    );
    render(<MailFeedbackCard setup={relay(stored)} />);

    fireEvent.click(screen.getByRole("button", { name: "Remove stored webhook password" }));

    await waitFor(() => expect(screen.getByText(/changed or removed since the page loaded/)).toBeTruthy());
    expect(screen.getByText("Connected")).toBeTruthy();
  });

  it("MUTATION: saves a generated password, write-only, under the service's credential key", async () => {
    const fetchMock = ok();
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
    expect(screen.getByText(/Only a Full Admin can set or remove the signing secret/)).toBeTruthy();
  });

  it("tells a club whose relay names no service how to turn reports on", () => {
    render(<MailFeedbackCard setup={{ kind: "relay-undeclared", unusedSecrets: [] }} />);
    expect(screen.getByText(/set EMAIL_RELAY_SERVICE/)).toBeTruthy();
  });

  it("shows nothing for SES, whose reports come through SNS", () => {
    const { container } = render(<MailFeedbackCard setup={{ kind: "aws-ses", unusedSecrets: [] }} />);
    expect(container.textContent).toBe("");
  });

  describe("a secret stored for a service that is not the declared one", () => {
    const mailgun = unused("mailgun", "Mailgun", "mailgun_signing_key");
    const postmark = unused("postmark", "Postmark", "postmark_webhook_password");

    it.each([
      ["beside the declared service's card", relay({ unusedSecrets: [mailgun] })],
      ["when the relay names no service", { kind: "relay-undeclared", unusedSecrets: [mailgun] } as MailFeedbackSetup],
      ["when email goes through SES", { kind: "aws-ses", unusedSecrets: [mailgun] } as MailFeedbackSetup],
      ["when nothing sends email", { kind: "none", unusedSecrets: [mailgun] } as MailFeedbackSetup],
    ])("MUTATION: is shown %s, with a way to remove it", (_label, setup) => {
      render(<MailFeedbackCard setup={setup} />);
      expect(screen.getByText("Stored secrets for mail services not in use")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Remove Mailgun secret" })).toBeTruthy();
    });

    it("MUTATION: removes the one chosen, at its own version, and leaves the others", async () => {
      const fetchMock = ok();
      vi.stubGlobal("fetch", fetchMock);
      render(<MailFeedbackCard setup={{ kind: "aws-ses", unusedSecrets: [mailgun, postmark] }} />);

      fireEvent.click(screen.getByRole("button", { name: "Remove Postmark secret" }));

      await waitFor(() => expect(screen.getByText("Removed the stored secret for Postmark.")).toBeTruthy());
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("/api/admin/integrations/mail-feedback/credentials?key=postmark_webhook_password&version=postmark-version");
      expect(init.method).toBe("DELETE");
      expect(screen.queryByRole("button", { name: "Remove Postmark secret" })).toBeNull();
      expect(screen.getByRole("button", { name: "Remove Mailgun secret" })).toBeTruthy();
    });

    it("MUTATION: lets only a Full Admin remove one", () => {
      access.fullAdmin = false;
      render(<MailFeedbackCard setup={{ kind: "aws-ses", unusedSecrets: [mailgun] }} />);
      expect((screen.getByRole("button", { name: "Remove Mailgun secret" }) as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByText("Only a Full Admin can remove a stored secret.")).toBeTruthy();
    });
  });
});
