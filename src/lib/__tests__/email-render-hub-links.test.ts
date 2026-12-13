import { describe, expect, it, vi } from "vitest";

/**
 * The admin hubs switch (C18 #4815) moves only the admin links in the rendered
 * emails, nothing else. Each case is rendered with the switch on and off; the
 * switch-on body, with every moved page's hub path mapped back to its old path
 * through the registry, must equal the switch-off body byte for byte. So when
 * `email-render-pins.txt` changes with the switch, the links are the whole
 * change (C18 review of #5800).
 */
const hubs = vi.hoisted(() => ({ live: true }));

vi.mock("@/lib/admin-hubs/release", () => ({
  get ADMIN_HUBS_LIVE() {
    return hubs.live;
  },
}));

// As in `email-render-equivalence.test.ts`: the palette is part of the output,
// pinned to the site default so no render reaches the database.
vi.mock("@/lib/club-theme", () => ({
  getWebsiteThemeRenderState: async () => {
    const { DEFAULT_CLUB_THEME_VALUES } = await import("@/lib/club-theme-schema");
    return { values: DEFAULT_CLUB_THEME_VALUES, css: "" };
  },
}));

import { ADMIN_PAGES } from "@/lib/admin-hubs";
import { escapeRegExp } from "@/lib/escape-regexp";
import { EMAIL_RENDER_CASES } from "@/lib/__tests__/support/email-render-cases";

/** Every moved page's static hub path, longest first, read from the registry. */
const MOVED = ADMIN_PAGES.filter(
  (page) => page.moved && page.hubPath !== page.oldPath && !page.hubPath.includes("["),
)
  .map((page) => [page.hubPath, page.oldPath] as const)
  .sort((a, b) => b[0].length - a[0].length);
const OLD_PATH_OF = new Map<string, string>(MOVED);
const HUB_PATH = new RegExp(
  `(${MOVED.map(([hubPath]) => escapeRegExp(hubPath)).join("|")})(?=[/?#"'<\\s&)]|$)`,
  "g",
);

function render(live: boolean): Map<string, string> {
  hubs.live = live;
  try {
    return new Map(EMAIL_RENDER_CASES.map((testCase) => [testCase.id, testCase.render()]));
  } finally {
    hubs.live = true;
  }
}

describe("rendered emails under the admin hubs switch (C18 #4815)", () => {
  it("differ only in admin links, each a moved page's hub path in place of its old path", () => {
    const on = render(true);
    const off = render(false);
    const moved = [...on].filter(([id, body]) => body !== off.get(id)).map(([id]) => id);
    // Not vacuous: the switch really moves the admin alert links.
    expect(moved.length).toBeGreaterThanOrEqual(25);
    const differ = moved.filter(
      (id) => on.get(id)!.replace(HUB_PATH, (hubPath) => OLD_PATH_OF.get(hubPath)!) !== off.get(id),
    );
    expect(differ).toEqual([]);
  });
});
