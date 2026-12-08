/**
 * Screenshots of the hub menu and the Finance landing as they look when the
 * hubs switch is on. The switch stays off in the committed code, so this
 * renders the same view components the pages use.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";

const requireFromTailwind = createRequire(
  new URL("./node_modules/@tailwindcss/postcss/package.json", import.meta.url),
);
const postcss = requireFromTailwind("postcss") as typeof import("postcss");
const tailwind = requireFromTailwind("@tailwindcss/postcss");
import { chromium } from "playwright";
import { MODULE_KEYS } from "@/config/modules";
import type { FeatureFlags } from "@/config/schema";
import { requireCalendarDate } from "@/lib/club-time";
import { hubMenuModel, pageQueueBadges, visibleDestinations } from "@/lib/admin-hub-menu";
import { FINANCE_WORKSPACE_PATH, emptyAdminPermissionMatrix } from "@/lib/admin-permissions";
import { ZERO_ADMIN_PENDING_COUNTS } from "@/lib/admin-work-queues";
import { HubMenuLinkList } from "@/components/admin-sidebar-controls";
import { HubLandingView } from "@/components/admin/hub-landing-view";

const allOn = Object.fromEntries(MODULE_KEYS.map((key) => [key, true])) as FeatureFlags;
const day = requireCalendarDate("2026-07-01");
const matrix = {
  ...emptyAdminPermissionMatrix(),
  overview: "edit" as const,
  bookings: "edit" as const,
  finance: "view" as const,
};
const pending = {
  ...ZERO_ADMIN_PENDING_COUNTS,
  bookingReviews: 3,
  unpaidFinishedStays: 2,
  refundAppeals: 1,
};

const menu = hubMenuModel(
  ["dashboard", "bookings", "rules", "finance", "members", "lodge-ops", "website", "messages", "system", "settings"],
  allOn,
  matrix,
  true,
  day,
  pending,
  "ok",
);

const financeLinks = visibleDestinations(allOn, matrix, true).filter(
  (destination) => destination.page.hub === "finance",
);
const badges = pageQueueBadges(day, pending, allOn, matrix);

const sidebar = renderToStaticMarkup(
  createElement(
    "aside",
    {
      className:
        "flex h-screen w-60 shrink-0 flex-col border-r bg-background text-foreground",
    },
    createElement(
      "div",
      { className: "flex h-16 shrink-0 items-center gap-2 border-b px-4 font-bold" },
      "Admin",
    ),
    createElement(
      "div",
      { className: "flex-1 overflow-y-auto p-3" },
      createElement(HubMenuLinkList, {
        rows: menu.rows,
        pathname: "/admin/booking-desk",
        homeCountsFailed: false,
        homeCountsPartial: false,
        onRetry: () => undefined,
      }),
    ),
  ),
);

const landing = renderToStaticMarkup(
  createElement(
    "main",
    { className: "min-h-screen bg-background text-foreground" },
    createElement(HubLandingView, {
      label: "Finance",
      financeNote: `The Finance link in the top bar opens the separate finance workspace (${FINANCE_WORKSPACE_PATH}).`,
      links: financeLinks.map((destination) => ({
        id: destination.page.id,
        href: destination.href,
        label: destination.page.label,
        badge: badges.get(destination.page.id) ?? null,
      })),
    }),
  ),
);

const sourceCss = readFileSync("src/app/globals.css", "utf8");
const compiled = await postcss([tailwind()]).process(sourceCss, {
  from: "src/app/globals.css",
});
writeFileSync("/tmp/scratch/shot.css", compiled.css);

const pageHtml = (body: string) => `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <style>${compiled.css}</style>
</head>
<body class="bg-background text-foreground">${body}</body>
</html>`;

writeFileSync("/tmp/scratch/menu.html", pageHtml(sidebar));
writeFileSync("/tmp/scratch/finance.html", pageHtml(landing));

const browser = await chromium.launch({
  channel: "chromium",
  args: [
    "--no-sandbox",
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    "--enable-gpu-rasterization",
    "--ignore-gpu-blocklist",
  ],
});
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();
await page.goto("file:///tmp/scratch/menu.html");
await page.screenshot({ path: "/tmp/scratch/hub-menu-desktop.png" });
await page.setViewportSize({ width: 390, height: 800 });
await page.screenshot({ path: "/tmp/scratch/hub-menu-narrow.png" });
await page.setViewportSize({ width: 1280, height: 900 });
await page.goto("file:///tmp/scratch/finance.html");
await page.screenshot({ path: "/tmp/scratch/finance-landing-desktop.png", fullPage: true });
await page.setViewportSize({ width: 390, height: 900 });
await page.screenshot({ path: "/tmp/scratch/finance-landing-narrow.png", fullPage: true });
await browser.close();
console.log("shots written", menu.rows.map((row) => [row.label, row.badge?.count]));
