// @vitest-environment jsdom

/**
 * A refused Stripe key or signing secret save reads the one way every admin
 * write does (#5347). Both are Full-Admin writes: a worded 403 keeps its own
 * sentence and a bare 403 says the change needs Full Admin access, never the
 * raw word "Forbidden" nor the area-edit reason; a 4xx shows the route's
 * sentence and a 5xx the step's own message. The refused value is never shown.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  itWordsAFullAdminWrite,
  htmlErrorPage,
} from "@/lib/__tests__/support/failed-write-cases";
import type { WizardStepHelpers } from "@/components/admin/integration-wizard";
import type { StripeWizardContext } from "../use-stripe-wizard-context";

vi.mock("@/components/confirm-its-you", () => ({
  fetchWithRecentAuth: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
}));

import { CredentialsStep, WebhookStep } from "../stripe-wizard-steps";

const context: StripeWizardContext = {
  webhookEndpointUrl: "https://example.test/api/webhooks/stripe",
  legacyEnvVars: [],
  credentials: {
    secret_key: { set: false, setAt: null },
    publishable_key: { set: false, setAt: null },
    webhook_secret: { set: false, setAt: null },
  },
  isFullAdmin: true,
  connected: false,
  accountName: null,
  keysNeedReentry: false,
  webhookSecretNeedsReentry: false,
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

async function saveKeys(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<CredentialsStep context={context} helpers={helpers} />);
  fireEvent.change(screen.getByLabelText("Secret key"), { target: { value: "sk_test_abc" } });
  fireEvent.click(screen.getByRole("button", { name: "Save keys" }));
}

async function saveSigningSecret(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<WebhookStep context={context} helpers={helpers} />);
  fireEvent.change(screen.getByLabelText("Signing secret"), { target: { value: "whsec_abc" } });
  fireEvent.click(screen.getByRole("button", { name: "Save signing secret" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Stripe wizard refusals", () => {
  describe.each([
    ["the keys", "Failed to save secret_key.", saveKeys],
    ["the signing secret", "Failed to save webhook_secret.", saveSigningSecret],
  ] as const)("saving %s", (_name, fallback, submit) => {
    itWordsAFullAdminWrite({ fallback, submit });

    it("shows the route's own sentence for a 4xx", async () => {
      await submit(() => Response.json({ error: "That key is not valid." }, { status: 400 }));
      expect(await screen.findByText("That key is not valid.")).toBeInTheDocument();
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
