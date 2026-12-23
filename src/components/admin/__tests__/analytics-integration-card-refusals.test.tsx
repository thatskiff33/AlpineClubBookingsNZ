// @vitest-environment jsdom

/**
 * A refused Google Analytics settings read, or "Ask visitors to choose again"
 * write, reads the one way every admin screen does (#5347): a worded 403 keeps
 * its own sentence, a bare 403 shows the shared save reason (or, for the
 * settings read, the card's own view-forbidden sentence), never the raw word
 * "Forbidden"; a 4xx shows the route's sentence; a 5xx or unreadable reply
 * shows the card's own message.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, vi } from "vitest";
import {
  itKeepsAWordedForbiddenLoad,
  itShowsEveryRefusal,
  itWordsA403Save,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";
import { DEFAULT_ANALYTICS_BANNER_MESSAGE } from "@/lib/analytics-settings-shared";

vi.mock("@/hooks/use-admin-area-edit-access", () => ({
  useAdminAreaEditAccess: () => true,
  ADMIN_VIEW_ONLY_ACTION_REASON: "View-only reason",
}));

import { AnalyticsIntegrationCard } from "@/components/admin/analytics-integration-card";

type Answer = () => Response | Promise<Response>;

const SETTINGS = {
  settings: {
    measurementId: "G-ABCDE12345",
    consentBannerEnabled: true,
    bannerMessage: DEFAULT_ANALYTICS_BANNER_MESSAGE,
    consentRevision: 1,
    updatedAt: "2026-08-01T00:00:00.000Z",
    updatedByMemberId: "mem_1",
  },
  status: "configured_with_banner",
  defaultBannerMessage: DEFAULT_ANALYTICS_BANNER_MESSAGE,
  privacyPolicy: { exists: true, published: true, publicPath: "/privacy", adminHref: "/admin/page-content" },
};

const LOAD_FALLBACK = "Could not load the Google Analytics settings.";
const RECONSENT_FALLBACK = "Could not ask visitors to choose again.";
const VIEW_FORBIDDEN =
  "Your admin role cannot view the Google Analytics settings. Finance view access is required. Refresh the page to see the latest permissions.";

/** The settings read answers `read`; the re-consent POST answers `write`. */
function stubFetch(read: Answer, write: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "POST" ? write() : read(),
    ),
  );
}

async function openDialog() {
  fireEvent.click(await screen.findByRole("button", { name: /Manage Google Analytics/ }));
}


async function failReconsent(answer: Answer) {
  stubFetch(() => Response.json(SETTINGS), answer);
  render(<AnalyticsIntegrationCard />);
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  await openDialog();
  fireEvent.click(await screen.findByRole("button", { name: "Ask visitors to choose again" }));
  fireEvent.click(screen.getByRole("button", { name: "Yes, ask visitors to choose again" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a refused settings read", () => {
  const submit = async (answer: Answer) => {
    stubFetch(answer, () => Response.json({}));
    render(<AnalyticsIntegrationCard />);
    fireEvent.click(await screen.findByRole("button", { name: /Set up Google Analytics/ }));
  };
  itShowsEveryRefusal({ submit, fallback: LOAD_FALLBACK });
  itKeepsAWordedForbiddenLoad({ submit });
  itWordsABareForbiddenLoad({ submit, viewForbidden: VIEW_FORBIDDEN });
});

describe("a refused re-consent", () => {
  itShowsEveryRefusal({ submit: failReconsent, fallback: RECONSENT_FALLBACK });
  itWordsA403Save({ submit: failReconsent });
});
