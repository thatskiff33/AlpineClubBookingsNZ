// @vitest-environment jsdom

/**
 * A refused site-style save or logo upload reads the one way every admin write
 * does (#5347): a worded 403 keeps its own sentence, a bare 403 shows the shared
 * reason (never the raw word "Forbidden"), a 4xx shows the route's sentence and
 * a 5xx or unreadable reply shows the wizard's own sentence.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, vi } from "vitest";
import { SiteStyleWizard } from "@/app/(admin)/admin/website/site-style/site-style-wizard";
import { DEFAULT_CLUB_THEME_VALUES } from "@/lib/club-theme-schema";
import { itShowsEveryRefusal, itWordsA403Save } from "@/lib/__tests__/support/failed-write-cases";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: {
      user: {
        id: "admin-1",
        adminPermissionMatrix: {
          overview: "edit",
          bookings: "edit",
          membership: "edit",
          finance: "edit",
          lodge: "edit",
          content: "edit",
          support: "edit",
        },
      },
    },
  }),
}));

// Full-wizard jsdom renders routinely exceed vitest's 5s default under load.
vi.setConfig({ testTimeout: 45_000 });

type Answer = () => Response | Promise<Response>;

function renderWizard() {
  render(
    <SiteStyleWizard
      initialTheme={{ ...DEFAULT_CLUB_THEME_VALUES, completedAt: null, contrastWarnings: [] }}
    />,
  );
}

async function refuseSave(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  renderWizard();
  fireEvent.click(screen.getByRole("button", { name: "Save and next" }));
}

async function refuseLogoUpload(answer: Answer) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  renderWizard();
  fireEvent.click(screen.getByRole("button", { name: "Logo" }));
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, {
    target: { files: [new File([new Uint8Array([1, 2, 3])], "club-logo.png", { type: "image/png" })] },
  });
}

beforeEach(() => vi.unstubAllGlobals());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("site style wizard: a refused save", () => {
  itShowsEveryRefusal({ submit: refuseSave, fallback: "Failed to save site style" });
  itWordsA403Save({ submit: refuseSave });
});

describe("site style wizard: a refused logo upload", () => {
  itShowsEveryRefusal({ submit: refuseLogoUpload, fallback: "Logo could not be uploaded." });
  itWordsA403Save({ submit: refuseLogoUpload });
});
