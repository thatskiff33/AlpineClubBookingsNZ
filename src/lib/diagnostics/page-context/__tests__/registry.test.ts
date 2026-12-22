/**
 * AID-4 (#2373) — registry CONTRACT tests.
 *
 * These are drift guards, not behaviour tests. Each one pins a property that,
 * if it broke, would silently widen what the Diagnostics page context can read:
 * a row gated below the admin route lattice, a duplicate key, an unbounded
 * allowlist, or a status vocabulary that no longer matches the database.
 */

import fs from "node:fs";
import path from "node:path";

import { BookingStatus, PaymentStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";

import { ADMIN_PAGES, adminPageRoutePath } from "@/lib/admin-hubs";
import {
  ADMIN_PERMISSION_AREAS,
  getAdminRouteRequirement,
} from "@/lib/admin-permissions";
import type { StuckStateSeverity } from "@/lib/stuck-state-dashboard";

import { stripComments } from "@/lib/__tests__/support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

import { DIAGNOSTICS_MEMBER_NO_BUTTON_HINT } from "../../consent-copy";
import {
  DIAGNOSTICS_PAGE_CONTEXT_ROUTES,
  DIAGNOSTICS_PAGE_ERROR_CODES,
  getDiagnosticsPageContextRoute,
} from "../registry";
import {
  DIAGNOSTICS_PAGE_CONTEXT_BOUNDS,
  DIAGNOSTICS_RECORD_KINDS,
} from "../types";

const AREA_KEYS = ADMIN_PERMISSION_AREAS.map((area) => area.key);

/** `/admin/members/[id]` -> a concrete path the route lattice can resolve. */
function concretePath(pathname: string): string {
  return pathname.replace(/\[[^\]]+\]/g, "sample-id");
}

describe("registry shape", () => {
  it("registers at least one route and no duplicate keys or pathnames", () => {
    expect(DIAGNOSTICS_PAGE_CONTEXT_ROUTES.length).toBeGreaterThan(0);
    const keys = DIAGNOSTICS_PAGE_CONTEXT_ROUTES.map((r) => r.key);
    const paths = DIAGNOSTICS_PAGE_CONTEXT_ROUTES.map((r) => r.pathname);
    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(paths).size).toBe(paths.length);
  });

  it("looks a route up by exact key only — no prefix or fallback matching", () => {
    const first = DIAGNOSTICS_PAGE_CONTEXT_ROUTES[0];
    expect(getDiagnosticsPageContextRoute(first.key)).toBe(first);
    expect(getDiagnosticsPageContextRoute(`${first.key}x`)).toBeUndefined();
    expect(
      getDiagnosticsPageContextRoute(first.key.slice(0, -1)),
    ).toBeUndefined();
    expect(getDiagnosticsPageContextRoute("")).toBeUndefined();
    expect(getDiagnosticsPageContextRoute("__proto__")).toBeUndefined();
  });

  it("gives every route a non-empty area list drawn from the real lattice", () => {
    for (const entry of DIAGNOSTICS_PAGE_CONTEXT_ROUTES) {
      expect(entry.requiredAreas.length).toBeGreaterThan(0);
      for (const area of entry.requiredAreas) {
        expect(AREA_KEYS).toContain(area);
      }
      expect(new Set(entry.requiredAreas).size).toBe(
        entry.requiredAreas.length,
      );
    }
  });

  it("declares only server-owned record kinds", () => {
    for (const entry of DIAGNOSTICS_PAGE_CONTEXT_ROUTES) {
      if (entry.recordKind !== null) {
        expect(DIAGNOSTICS_RECORD_KINDS).toContain(entry.recordKind);
      }
    }
  });

  it("keeps every route key and token inside the selector's own bounds", () => {
    for (const entry of DIAGNOSTICS_PAGE_CONTEXT_ROUTES) {
      expect(entry.key.length).toBeLessThanOrEqual(
        DIAGNOSTICS_PAGE_CONTEXT_BOUNDS.routeKeyMaxChars,
      );
      expect(entry.key).toMatch(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/);
      for (const token of [
        ...entry.tabs,
        ...entry.steps,
        ...entry.statuses,
        ...entry.errorCodes,
      ]) {
        expect(token.length).toBeLessThanOrEqual(
          DIAGNOSTICS_PAGE_CONTEXT_BOUNDS.tokenMaxChars,
        );
        expect(token).toMatch(/^[a-z0-9][a-z0-9._-]*$/);
      }
      for (const key of entry.filterKeys) {
        expect(key.length).toBeLessThanOrEqual(
          DIAGNOSTICS_PAGE_CONTEXT_BOUNDS.filterKeyMaxChars,
        );
        expect(key).toMatch(/^[A-Za-z][A-Za-z0-9_-]*$/);
      }
      expect(entry.filterKeys.length).toBeLessThanOrEqual(
        DIAGNOSTICS_PAGE_CONTEXT_BOUNDS.maxFilters,
      );
    }
  });
});

describe("no route is gated below the admin route lattice", () => {
  // The property that matters: page context can never be a side channel around
  // the permission the admin UI itself enforces for the same page.
  it.each(DIAGNOSTICS_PAGE_CONTEXT_ROUTES.map((r) => [r.key, r] as const))(
    "%s requires the lattice's own area for its pathname",
    (_key, entry) => {
      const requirement = getAdminRouteRequirement(
        concretePath(entry.pathname),
        "GET",
      );
      expect(requirement).not.toBeNull();
      expect(requirement?.level).toBe("view");
      expect(entry.requiredAreas).toContain(requirement?.area);
    },
  );

  // A `steps` token names a SUB-PAGE of `pathname` here (the guided-setup wizard
  // links out to one route per step), and the guard above only ever resolves the
  // parent path. `/admin/setup/finance` is gated on `finance` while its parent is
  // gated on `support`, so without this a support-only row could allowlist a step
  // naming a page the lattice redirects that admin away from — and the first
  // step-scoped fact anyone adds would leak across the gate.
  it("covers each step's own sub-path requirement too", () => {
    const stepped = DIAGNOSTICS_PAGE_CONTEXT_ROUTES.filter(
      (entry) => entry.steps.length > 0,
    );
    expect(stepped.length).toBeGreaterThan(0);
    for (const entry of stepped) {
      for (const step of entry.steps) {
        const requirement = getAdminRouteRequirement(
          `${concretePath(entry.pathname)}/${step}`,
          "GET",
        );
        // An in-page step resolves to the parent's own requirement via prefix
        // matching, so a null here would mean the path is unregistered entirely.
        expect(requirement).not.toBeNull();
        expect(entry.requiredAreas).toContain(requirement?.area);
      }
    }
  });
});

describe("status vocabularies track the database", () => {
  const tokenize = (value: string) => value.toLowerCase().replace(/_/g, "-");

  it("uses exactly the BookingStatus enum wherever booking statuses appear", () => {
    const expected = Object.values(BookingStatus).map(tokenize).sort();
    const bookingRoutes = DIAGNOSTICS_PAGE_CONTEXT_ROUTES.filter(
      (entry) => entry.recordKind === "booking" && entry.statuses.length > 0,
    );
    expect(bookingRoutes.length).toBeGreaterThan(0);
    for (const entry of bookingRoutes) {
      expect([...entry.statuses].sort()).toEqual(expected);
    }
  });

  it("uses exactly the PaymentStatus enum wherever payment statuses appear", () => {
    const expected = Object.values(PaymentStatus).map(tokenize).sort();
    const paymentRoutes = DIAGNOSTICS_PAGE_CONTEXT_ROUTES.filter(
      (entry) => entry.recordKind === "payment" && entry.statuses.length > 0,
    );
    expect(paymentRoutes.length).toBeGreaterThan(0);
    for (const entry of paymentRoutes) {
      expect([...entry.statuses].sort()).toEqual(expected);
    }
  });
});

describe("the stuck-state severity vocabulary tracks its union", () => {
  // `StuckStateSeverity` is a hand-written TS union, so there is no runtime enum
  // to compare against the way BookingStatus/PaymentStatus are compared above.
  // `satisfies` in the registry pins the forward direction (no token that is not a
  // severity); this pins the reverse (no severity missing from the tokens). The
  // Record literal is what makes it work: adding a fourth severity fails to
  // typecheck here until it is listed, and then fails the assertion until it is
  // added to the registry.
  const EVERY_SEVERITY: Record<StuckStateSeverity, true> = {
    critical: true,
    warning: true,
    info: true,
  };

  it("allowlists exactly the severities the dashboard can produce", () => {
    // Looked up by key rather than filtered by shape: severities belong to this
    // one dashboard, and a shape filter would silently start policing a future
    // route that happens to carry some other status vocabulary.
    const dashboard = getDiagnosticsPageContextRoute("admin.stuck-states");
    expect(dashboard).toBeDefined();
    expect([...(dashboard?.statuses ?? [])].sort()).toEqual(
      Object.keys(EVERY_SEVERITY).sort(),
    );
  });
});

describe("cross-area coverage", () => {
  it("keeps at least one genuinely cross-area (AND) route registered", () => {
    // Bed allocation reads bookings AND the lodge's own bed structure. If this
    // ever drops to zero the AND path stops being exercised by anything real.
    const crossArea = DIAGNOSTICS_PAGE_CONTEXT_ROUTES.filter(
      (entry) => entry.requiredAreas.length > 1,
    );
    expect(crossArea.length).toBeGreaterThan(0);
  });
});

describe("error codes", () => {
  it("shares one closed, transport-level vocabulary", () => {
    expect(new Set(DIAGNOSTICS_PAGE_ERROR_CODES).size).toBe(
      DIAGNOSTICS_PAGE_ERROR_CODES.length,
    );
    for (const entry of DIAGNOSTICS_PAGE_CONTEXT_ROUTES) {
      for (const code of entry.errorCodes) {
        expect(DIAGNOSTICS_PAGE_ERROR_CODES).toContain(code);
      }
    }
  });
});

describe("every registry pathname is a page an operator can stand on (#2812)", () => {
  /**
   * The general form of #2812's bug: `admin.booking-approvals` named a pathname
   * whose page.tsx was a fifteen-line redirect() shim, so the row could never
   * match a live page — Diagnostics silently had no context on the approvals
   * queue, the one place "why will this booking not confirm?" is most asked.
   * The docs said the row was reachable; the coverage matrix said the route was
   * a redirect; both were in-tree at once.
   *
   * So: each row's canonical pathname must map to a real page.tsx under the
   * (admin) group, and that page must RENDER — a page whose source never
   * returns JSX but does call redirect() is a shim, and a registry row naming
   * one is dead on arrival. Pages that redirect CONDITIONALLY (a guard bounce
   * before `return (`) pass, because they render for the admitted case.
   */
  it("maps every row to a rendering page.tsx, never a redirect-only shim", () => {
    const appAdminRoot = path.join(process.cwd(), "src/app/(admin)");
    for (const row of DIAGNOSTICS_PAGE_CONTEXT_ROUTES) {
      // The row's pathname stays the old URL. A moved page's file is at its
      // hub path (C5 #4802); the old URL is still what the row matches.
      const registered = ADMIN_PAGES.find((page) => page.oldPath === row.pathname);
      const routePath = registered ? adminPageRoutePath(registered) : row.pathname;
      const pagePath = path.join(
        appAdminRoot,
        ...routePath.split("/").filter(Boolean),
        "page.tsx",
      );
      expect(
        fs.existsSync(pagePath),
        `${row.key} names ${row.pathname}, but ${pagePath} does not exist — the row can never match a live page`,
      ).toBe(true);

      // FAIL-CLOSED: every registered page must visibly render JSX. The first
      // cut keyed on `redirect(` instead — "shim = calls redirect and never
      // returns JSX" — and both review lenses broke it the same way: a shim
      // using `permanentRedirect(` (capital R, never matched), `notFound()`, or
      // a bare `return null` sailed through, and a helper function's `return (`
      // anywhere in the file satisfied the JSX half. Comments are stripped and
      // the requirement is a return whose expression OPENS AS JSX, which every
      // current registry page satisfies; a legitimate page that renders through
      // a helper call would fail here loudly and be adjudicated on purpose,
      // which is the posture every census in this repo takes.
      const source = stripComments(fs.readFileSync(pagePath, "utf8"));
      const rendersJsx = /return\s*\(?\s*</.test(source);
      expect(
        rendersJsx,
        `${row.key} names ${row.pathname}, whose page.tsx never returns JSX — a redirect/notFound shim or null-only page no operator is ever on (#2812's bug, generalised)`,
      ).toBe(true);
    }
  });
});

describe("a row's record button is declared where a page renders one (ALP-945)", { timeout: CENSUS_TIMEOUT_MS }, () => {
  /**
   * The answer's provenance line sends an operator to the "Ask diagnostics about"
   * button only on a page whose row says it has one (`recordButton`). A record kind
   * does not say that — the members list declares one and renders no button — so the
   * line used to point at a control that was not on the screen.
   *
   * A census, because the button is rendered by pages and panels this registry never
   * imports: every source file that renders `DiagnosticsRecordButton` is listed here
   * beside the row it belongs to, and the rows that claim a button are exactly those.
   * Adding the button to another list fails the first assertion until its row is
   * named, and the second until that row declares it.
   */
  const RECORD_BUTTON_SOURCES: Record<string, string> = {
    "src/app/(admin)/admin/booking-desk/bookings/page.tsx": "admin.bookings",
    "src/app/(admin)/admin/booking-desk/waitlist/page.tsx": "admin.waitlist",
    "src/app/(admin)/admin/finance/payments/page.tsx": "admin.payments",
    "src/app/(admin)/admin/finance/refund-requests/_appeal-header-actions.tsx":
      "admin.refund-requests",
    "src/components/admin/booking-requests/booking-approvals-panel.tsx":
      "admin.booking-requests",
  };

  function sourcesRendering(tag: string): string[] {
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "__tests__" || entry.name === "node_modules") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith(".tsx")) {
          const source = stripComments(fs.readFileSync(full, "utf8"));
          if (source.includes(tag)) {
            found.push(path.relative(process.cwd(), full).split(path.sep).join("/"));
          }
        }
      }
    };
    walk(path.join(process.cwd(), "src"));
    return found.sort();
  }

  it("lists every source that renders the button, beside its row", () => {
    expect(sourcesRendering("<DiagnosticsRecordButton")).toEqual(
      Object.keys(RECORD_BUTTON_SOURCES).sort(),
    );
  });

  it("declares the button on exactly those rows, and only where a row takes a record", () => {
    const declared = DIAGNOSTICS_PAGE_CONTEXT_ROUTES.filter(
      (row) => row.recordButton,
    );
    expect(declared.map((row) => row.key).sort()).toEqual(
      [...new Set(Object.values(RECORD_BUTTON_SOURCES))].sort(),
    );
    for (const row of declared) {
      expect(row.recordKind, row.key).not.toBeNull();
      // A record the address names needs no button, and its page has none.
      expect(row.pathname, row.key).not.toMatch(/\[[^\]]+\]/);
    }
  });

  it("leaves the member as the one record kind with no button on any list", () => {
    // The sentences that send an operator to the record button end with
    // `DIAGNOSTICS_MEMBER_NO_BUTTON_HINT`: "a member has no button: ask from that
    // member's own page". This is that claim, read from the rows. Give the members
    // list a button, or add a kind that has none, and the hint has to change with it.
    const kinds = new Set(
      DIAGNOSTICS_PAGE_CONTEXT_ROUTES.flatMap((row) =>
        row.recordKind ? [row.recordKind] : [],
      ),
    );
    const withButton = new Set(
      DIAGNOSTICS_PAGE_CONTEXT_ROUTES.filter((row) => row.recordButton).map(
        (row) => row.recordKind,
      ),
    );
    expect([...kinds].filter((kind) => !withButton.has(kind))).toEqual(["member"]);
    // And the member does have the page the hint sends the operator to.
    expect(
      DIAGNOSTICS_PAGE_CONTEXT_ROUTES.some(
        (row) => row.recordKind === "member" && /\[[^\]]+\]/.test(row.pathname),
      ),
    ).toBe(true);
    expect(DIAGNOSTICS_MEMBER_NO_BUTTON_HINT).toContain("member");
  });
});

describe("the finance lists Diagnostics knows (ALP-947)", () => {
  /**
   * The Refunds & Credits queue, the Subscriptions page and the Xero Sync page used
   * to be unregistered, so the panel could not say which screen a finance officer was
   * on. Each row is pinned with the reason it has the shape it has: a refund appeal
   * names one booking and gets the button; the other two stay page-only because their
   * rows are not one of the three record kinds.
   */
  const FINANCE_LISTS = [
    {
      key: "admin.refund-requests",
      pathname: "/admin/refund-requests",
      recordKind: "booking",
      recordButton: true,
    },
    {
      key: "admin.subscriptions",
      pathname: "/admin/subscriptions",
      recordKind: null,
      recordButton: false,
    },
    {
      key: "admin.xero",
      pathname: "/admin/xero",
      recordKind: null,
      recordButton: false,
    },
  ] as const;

  it.each(FINANCE_LISTS)(
    "registers $key at $pathname, gated on finance alone",
    ({ key, pathname, recordKind, recordButton }) => {
      const row = getDiagnosticsPageContextRoute(key);
      expect(row?.pathname).toBe(pathname);
      expect(row?.requiredAreas).toEqual(["finance"]);
      expect(row?.recordKind).toBe(recordKind);
      expect(row?.recordButton).toBe(recordButton);
    },
  );

  it("gives the refund queue no booking-status vocabulary, because its ?status= is a review filter", () => {
    // PENDING / APPROVED / REJECTED / ALL are review states. A non-empty status list
    // on a booking row must equal the whole BookingStatus enum, so advertising these
    // would be a different (wrong) vocabulary.
    const row = getDiagnosticsPageContextRoute("admin.refund-requests");
    expect(row?.statuses).toEqual([]);
    expect(row?.filterKeys).toEqual([]);
  });
});
