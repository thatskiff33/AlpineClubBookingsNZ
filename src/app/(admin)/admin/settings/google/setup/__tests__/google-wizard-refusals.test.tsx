// @vitest-environment jsdom

/**
 * A refused Google credential save or verification start reads the one way
 * every admin write does (#5347). Both are Full-Admin writes: a worded 403 keeps
 * its own sentence and a bare 403 says the change needs Full Admin access,
 * never the raw word "Forbidden" nor the area-edit reason; a 4xx shows the
 * route's sentence and a 5xx the step's own message. The refused value is never
 * shown.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  itShowsEveryRefusal,
  itWordsAFullAdminWrite,
  htmlErrorPage,
} from "@/lib/__tests__/support/failed-write-cases";
import type { WizardStepHelpers } from "@/components/admin/integration-wizard";
import type { GoogleWizardContext } from "../use-google-wizard-context";

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams("") }));
vi.mock("next-auth/react", () => ({ signIn: vi.fn() }));
vi.mock("@/components/confirm-its-you", () => ({
  fetchWithRecentAuth: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
}));

import { CredentialsStep, VerifyStep } from "../google-wizard-steps";

const context: GoogleWizardContext = {
  redirectUri: "https://example.test/api/auth/callback/google",
  legacyEnvVars: [],
  credentials: {
    client_id: { set: true, setAt: null },
    client_secret: { set: true, setAt: null },
  },
  isFullAdmin: true,
  needsReentry: false,
  verified: false,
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

async function saveCredentials(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<CredentialsStep context={context} helpers={helpers} />);
  fireEvent.change(screen.getByLabelText("Client ID"), { target: { value: "id-123.apps.googleusercontent.com" } });
  fireEvent.click(screen.getByRole("button", { name: "Replace credentials" }));
}

async function startVerify(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  render(<VerifyStep context={context} helpers={helpers} />);
  fireEvent.click(screen.getByRole("button", { name: /Verify with Google/i }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Google wizard refusals", () => {
  describe("saving the credentials", () => {
    itWordsAFullAdminWrite({ fallback: "Failed to save client_id.", submit: saveCredentials });

    it("shows the route's own sentence for a 4xx", async () => {
      await saveCredentials(() => Response.json({ error: "Client ID is not valid." }, { status: 400 }));
      expect(await screen.findByText("Client ID is not valid.")).toBeInTheDocument();
    });

    it("shows the step's own message for an HTML 502 and for a request that never gets an answer", async () => {
      await saveCredentials(() => htmlErrorPage(502));
      expect(await screen.findByText("Failed to save client_id.")).toBeInTheDocument();
      cleanup();
      await saveCredentials(() => Promise.reject(new TypeError("Failed to fetch")));
      expect(await screen.findByText("Failed to save.")).toBeInTheDocument();
      expect(screen.queryByText("Failed to fetch")).not.toBeInTheDocument();
    });
  });

  describe("starting the verification", () => {
    const fallback = "Could not start verification. Try again.";
    itShowsEveryRefusal({ fallback, submit: startVerify });
    itWordsAFullAdminWrite({ fallback, submit: startVerify });
  });
});
