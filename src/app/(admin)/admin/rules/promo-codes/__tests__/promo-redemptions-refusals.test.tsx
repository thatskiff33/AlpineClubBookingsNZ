// @vitest-environment jsdom

/**
 * A refused promo-code redemptions load or CSV export reads the one way every
 * admin screen does (#5347). Both need Bookings view access: a worded 403 keeps
 * its own sentence, a bare 403 shows the panel's own "cannot view" or "cannot
 * export" sentence, never the raw word "Forbidden", a 4xx shows the route's
 * sentence and a 5xx, or a request that never gets an answer, the panel's own
 * message.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  itKeepsAWordedForbiddenLoad,
  itShowsEveryRefusal,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";
import { PromoRedemptionsPanel } from "../promo-redemptions-panel";

vi.mock("@/components/lodge-select", () => ({
  useLodgeOptions: () => ({ lodges: [], loading: false }),
}));

const VIEW_FORBIDDEN =
  "Your admin role cannot view this promo code's redemptions. Bookings view access is required. Refresh the page to see the latest permissions.";
const EXPORT_FORBIDDEN =
  "Your admin role cannot export this promo code's redemptions. Bookings view access is required. Refresh the page to see the latest permissions.";

const LIST = {
  code: {
    id: "promo-1",
    code: "WINTER20",
    description: null,
    type: "PERCENTAGE",
    active: true,
    archived: false,
    internal: false,
    capUsage: { redemptions: 0, uniqueMembers: 0 },
    caps: { maxRedemptionsTotal: null, maxUniqueMembersTotal: null, maxUsesPerMember: null, lifetimeFreeNightsCap: null },
  },
  totals: {
    all: { redemptions: 0, uniqueMembers: 0, discountCents: 0, freeNightsUsed: 0, benefitFreeRedemptions: 0 },
    filtered: { redemptions: 0, uniqueMembers: 0, discountCents: 0, freeNightsUsed: 0, benefitFreeRedemptions: 0 },
  },
  // A total above zero is what enables the export button.
  pagination: { page: 1, pageSize: 50, total: 1 },
  export: null,
  rows: [],
};

type Answer = () => Response | Promise<Response>;

function renderPanel() {
  render(
    <PromoRedemptionsPanel
      promo={{ id: "promo-1", code: "WINTER20", description: null, type: "PERCENTAGE", archived: false }}
      onBack={() => undefined}
    />,
  );
}

async function load(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  renderPanel();
}

async function exportCsv(answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => (url.includes("export=1") ? answer() : Response.json(LIST))),
  );
  renderPanel();
  fireEvent.click(await screen.findByRole("button", { name: /CSV/ }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Promo redemptions: a refused load", () => {
  itWordsABareForbiddenLoad({ submit: load, viewForbidden: VIEW_FORBIDDEN });
  itKeepsAWordedForbiddenLoad({ submit: load });
  itShowsEveryRefusal({ fallback: "Failed to load redemptions", submit: load });
});

describe("Promo redemptions: a refused export", () => {
  itWordsABareForbiddenLoad({ submit: exportCsv, viewForbidden: EXPORT_FORBIDDEN });
  itKeepsAWordedForbiddenLoad({ submit: exportCsv });
  itShowsEveryRefusal({ fallback: "Failed to export redemptions", submit: exportCsv });
});
