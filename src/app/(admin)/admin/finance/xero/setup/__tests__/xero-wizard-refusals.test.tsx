// @vitest-environment jsdom

/**
 * The Xero setup wizard reads a refused reply the one way every admin screen does
 * (#5347). Saving a credential or the webhook key is a Full-Admin write: a worded
 * 403 keeps its own sentence and a bare 403 says the change needs Full Admin
 * access, never the raw word "Forbidden" nor the area-edit reason; a 4xx shows the
 * route's sentence and a 5xx the step's own message. The connected-organisation
 * read keeps a worded 403's sentence and words a bare one itself. The refused
 * value is never read or shown.
 */

import "@testing-library/jest-dom/vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { htmlErrorPage, itWordsAFullAdminWrite } from "@/lib/__tests__/support/failed-write-cases";
import type { WizardStepHelpers } from "@/components/admin/integration-wizard";
import type { XeroWizardContext } from "../use-xero-wizard-context";

vi.mock("@/components/confirm-its-you", () => ({
  fetchWithRecentAuth: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
}));
vi.mock("@/components/club-identity-provider", () => ({
  useClubIdentity: () => ({ name: "Test Club", bookingsName: "Test Bookings" }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: { user: { accessRoles: ["FULL_ADMIN"] } },
    status: "authenticated",
  }),
}));

import { ConnectStep, CredentialsStep } from "../xero-wizard-steps";
import { WebhooksStep } from "../xero-completion-steps";
import { useXeroWizardContext, type XeroWizardServerConfig } from "../use-xero-wizard-context";

const context: XeroWizardContext = {
  redirectUri: "https://example.test/api/admin/xero/callback",
  companyUrl: "https://example.test",
  legacyEnvVars: [],
  credentials: {
    client_id: { set: false, setAt: null },
    client_secret: { set: false, setAt: null },
    webhook_key: { set: false, setAt: null },
  },
  isFullAdmin: true,
  connected: false,
  needsReentry: false,
  orgName: null,
  orgBaseCurrency: null,
  clubChargeCurrencyCode: "NZD",
  orgError: null,
  orgErrorAt: null,
  orgErrorAttempts: 0,
  orgLoading: false,
  webhookDeliveryUrl: "https://example.test/api/webhooks/xero",
  webhooksVerifiable: true,
  webhookVerified: false,
};

const helpers: WizardStepHelpers = {
  canEdit: true,
  refresh: vi.fn(),
  goNext: vi.fn(),
  isVerified: false,
  optional: false,
  acknowledged: false,
  skip: vi.fn(),
  reportSaving: vi.fn(),
  ancestorRendersViewOnlyBanner: true,
};

type Answer = () => Response | Promise<Response>;

async function saveClientId(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<CredentialsStep context={context} helpers={helpers} />);
  fireEvent.change(screen.getByLabelText("Client ID"), { target: { value: "client-id-abc" } });
  fireEvent.click(screen.getByRole("button", { name: "Save credentials" }));
}

async function saveWebhookKey(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<WebhooksStep context={context} helpers={helpers} />);
  fireEvent.change(screen.getByPlaceholderText("Xero webhooks key"), { target: { value: "webhook-key-abc" } });
  fireEvent.click(screen.getByRole("button", { name: "Save key" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Xero wizard refusals", () => {
  describe.each([
    ["the client ID", "Failed to save client_id.", saveClientId],
    ["the webhook key", "Failed to save the webhook key.", saveWebhookKey],
  ] as const)("saving %s", (_name, fallback, submit) => {
    itWordsAFullAdminWrite({ fallback, submit });

    it("shows the route's own sentence for a 4xx", async () => {
      await submit(() => Response.json({ error: "That value is not valid." }, { status: 400 }));
      expect(await screen.findByText("That value is not valid.")).toBeInTheDocument();
    });

    it("shows the step's own message for an HTML 502 and for a request that never gets an answer", async () => {
      await submit(() => htmlErrorPage(502));
      expect(await screen.findByText(fallback)).toBeInTheDocument();
      cleanup();
      await submit(() => Promise.reject(new TypeError("Failed to fetch")));
      expect(await screen.findByText("Failed to save.")).toBeInTheDocument();
      expect(screen.queryByText("Failed to fetch")).not.toBeInTheDocument();
    });
  });
});

describe("the connected-organisation read", () => {
  const SERVER_CONFIG: XeroWizardServerConfig = {
    redirectUri: "https://club.example.test/api/admin/xero/callback",
    companyUrl: "https://club.example.test",
    legacyEnvVars: [],
    webhookDeliveryUrl: "https://club.example.test/api/webhooks/xero",
    webhooksVerifiable: true,
    clubChargeCurrencyCode: "NZD",
  };

  function stubOrg(answer: Answer) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url.startsWith("/api/admin/integrations/credentials")) {
          return Response.json({ credentials: { client_id: { set: true, setAt: null }, client_secret: { set: true, setAt: null } } });
        }
        if (url.startsWith("/api/admin/xero/status")) return Response.json({ connected: true, needsReentry: false });
        if (url.startsWith("/api/admin/xero/webhook/verify-status")) return Response.json({ verified: false });
        if (url.startsWith("/api/admin/xero/organisation")) return answer();
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );
  }

  it("keeps a worded 403's own sentence, which the connect step then shows", async () => {
    stubOrg(() => Response.json({ error: "Confirm it's you before continuing." }, { status: 403 }));
    const { result } = renderHook(() => useXeroWizardContext(SERVER_CONFIG));
    await waitFor(() => expect(result.current.context.orgError?.kind).toBe("forbidden"));
    expect(result.current.context.orgError?.message).toBe("Confirm it's you before continuing.");

    render(<ConnectStep context={{ ...context, connected: true, orgError: result.current.context.orgError }} helpers={helpers} />);
    expect(screen.getByText("Confirm it's you before continuing.")).toBeInTheDocument();
    expect(screen.queryByText(/cannot read the Xero organisation details/i)).not.toBeInTheDocument();
  });

  it("words a bare 403 itself, naming the finance access the read needs, never the raw word", async () => {
    stubOrg(() => Response.json({ error: "Forbidden" }, { status: 403 }));
    const { result } = renderHook(() => useXeroWizardContext(SERVER_CONFIG));
    await waitFor(() => expect(result.current.context.orgError?.kind).toBe("forbidden"));
    expect(result.current.context.orgError?.message).toBeUndefined();

    render(<ConnectStep context={{ ...context, connected: true, orgError: result.current.context.orgError }} helpers={helpers} />);
    expect(screen.getByText(/cannot read the Xero organisation details/i)).toBeInTheDocument();
    expect(screen.getByText(/finance access/i)).toBeInTheDocument();
    expect(screen.queryByText("Forbidden")).not.toBeInTheDocument();
  });
});
