// @vitest-environment jsdom

/**
 * A refused site banner, site content or public content visibility write reads
 * the one way every admin screen does (#5347): a worded 403 keeps its own
 * sentence, a bare 403 shows the shared reason (never the raw word
 * "Forbidden"), a 4xx shows the route's sentence and a 5xx or unreadable reply
 * shows the panel's own message.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, vi } from "vitest";
import { itShowsEveryRefusal, itWordsA403Save } from "@/lib/__tests__/support/failed-write-cases";

vi.mock("sonner", async () => (await import("@/lib/__tests__/support/toast-to-document")).sonnerToDocument);
vi.mock("@/components/confirm-dialog", () => ({
  useConfirm: () => ({ confirm: async () => true, prompt: vi.fn(), confirmDialog: null }),
}));
vi.mock("@/hooks/use-admin-area-edit-access", () => ({
  ADMIN_VIEW_ONLY_ACTION_REASON: "View-only",
  useAdminAreaEditAccess: () => true,
}));
vi.mock("@/components/admin/page-content-panel", () => ({
  WysiwygEditor: () => <div data-testid="wysiwyg" />,
}));

import { SiteBannersPanel } from "@/components/admin/site-banners-panel";
import { SiteContentPanel } from "@/components/admin/site-content-panel";
import { PublicContentSettingsPanel } from "@/components/admin/public-content-settings-panel";

type Answer = () => Response | Promise<Response>;

const BANNER = {
  id: "b1",
  message: "Mountain closed",
  priority: "NOTIFY",
  startDate: "2026-07-01",
  endDate: "2026-07-31",
  active: true,
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-01T00:00:00.000Z",
};
const SETTINGS = {
  membershipTypes: false,
  entranceFees: false,
  hutFees: false,
  bookingPolicySummary: false,
  cancellationPolicy: false,
  annualFees: false,
  showBookNow: false,
  bookNowTarget: "BOOKING_FLOW",
  bookNowPageId: null,
  committeePhotoDisplay: "NONE",
};

/** Answers writes (anything but a GET) with `answer`; every read succeeds. */
function stubFetch(answer: Answer, reads: (url: string) => unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      init?.method && init.method !== "GET" ? answer() : Response.json(reads(String(input))),
    ),
  );
}

const bannerReads = () => ({ current: [BANNER], upcoming: [], past: [] });

async function toggleBanner(answer: Answer) {
  stubFetch(answer, bannerReads);
  render(<SiteBannersPanel />);
  fireEvent.click(await screen.findByRole("button", { name: /Deactivate/ }));
}

async function deleteBanner(answer: Answer) {
  stubFetch(answer, bannerReads);
  render(<SiteBannersPanel />);
  fireEvent.click(await screen.findByRole("button", { name: /Delete/ }));
}

async function saveBanner(answer: Answer) {
  stubFetch(answer, bannerReads);
  render(<SiteBannersPanel />);
  fireEvent.click(await screen.findByRole("button", { name: /Edit/ }));
  fireEvent.click(await screen.findByRole("button", { name: /Save/ }));
}

async function saveFooterBlurb(answer: Answer) {
  stubFetch(answer, () => ({
    documents: [
      { key: "FOOTER_BLURB", contentHtml: "blurb", updatedAt: null },
      { key: "FOOTER_QUICK_LINKS", contentHtml: "links", updatedAt: null },
      { key: "FOOTER_AFFILIATIONS", contentHtml: "affiliations", updatedAt: null },
    ],
  }));
  render(<SiteContentPanel />);
  fireEvent.click((await screen.findAllByRole("button", { name: /^Save/ }))[0]);
}

async function saveVisibility(answer: Answer) {
  stubFetch(answer, (url) => (url.includes("page-content") ? { pages: [] } : { settings: SETTINGS }));
  render(<PublicContentSettingsPanel />);
  fireEvent.click(await screen.findByRole("button", { name: "Save visibility" }));
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe.each([
  ["updating a banner", toggleBanner, "Failed to update banner"],
  ["deleting a banner", deleteBanner, "Failed to delete banner"],
  ["saving a banner", saveBanner, "Failed to save banner"],
  ["saving a footer section", saveFooterBlurb, "Failed to save Footer: club blurb"],
  ["saving public content visibility", saveVisibility, "Could not update public content visibility."],
])("%s refused", (_label, submit, fallback) => {
  itShowsEveryRefusal({ submit, fallback });
  itWordsA403Save({ submit });
});
