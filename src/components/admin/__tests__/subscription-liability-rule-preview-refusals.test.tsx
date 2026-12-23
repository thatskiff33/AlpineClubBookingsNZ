// @vitest-environment jsdom

/**
 * A refused "Preview changes" on the subscription liability rule reads the one
 * way every admin screen does (#5347). The impact route needs Membership view
 * access: a worded 403 keeps its own sentence, a bare 403 shows the preview's
 * own "cannot preview" sentence, never the raw word "Forbidden", a 4xx shows the
 * route's sentence and a 5xx, or a request that never gets an answer, the
 * preview's own message. Wording only: nothing is saved or changed.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, vi } from "vitest";
import {
  itKeepsAWordedForbiddenLoad,
  itShowsEveryRefusal,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: {
      user: {
        id: "officer",
        adminPermissionMatrix: {
          overview: "view",
          bookings: "view",
          membership: "edit",
          finance: "edit",
          lodge: "view",
          content: "view",
          support: "view",
        },
      },
    },
  }),
}));

import { SubscriptionLiabilityRuleSection } from "@/components/admin/subscription-liability-rule-section";

const PREVIEW_FORBIDDEN =
  "Your admin role cannot preview who this rule would change. Membership view access is required. Refresh the page to see the latest permissions.";
const PREVIEW_FALLBACK = "Could not work out who this rule would change. Try again.";

async function preview(answer: () => Response | Promise<Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url.includes("/liability-impact")
        ? answer()
        : Response.json({
            settings: { mode: "HARD_BLOCK", requiredTypeAgeRule: "NOT_CHOSEN", liabilityAgeSource: "NOT_CHOSEN" },
          }),
    ),
  );
  render(<SubscriptionLiabilityRuleSection />);
  fireEvent.click(await screen.findByRole("button", { name: /choose rule|change rule/i }));
  fireEvent.click(screen.getByRole("radio", { name: /They still owe/i }));
  fireEvent.click(screen.getByRole("radio", { name: /first day of the season/i }));
  fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Subscription liability rule: a refused preview", () => {
  itWordsABareForbiddenLoad({ submit: preview, viewForbidden: PREVIEW_FORBIDDEN });
  itKeepsAWordedForbiddenLoad({ submit: preview });
  itShowsEveryRefusal({ fallback: PREVIEW_FALLBACK, submit: preview });
});
