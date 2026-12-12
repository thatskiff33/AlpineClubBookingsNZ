/**
 * THE ADMIN AUTHORIZATION PROOF: real routes, real gates, real guards (#2975,
 * shipping with the #2984 privilege-model correction).
 *
 * ## What was already proved, and what nothing proved
 *
 * Three guards already stand between an access-role grid and an admin screen,
 * and each of them was already tested — separately:
 *
 *   - `api-route-boundaries.test.ts` proves every `/api/admin` route REACHES an
 *     admission guard (directly or through an allowlisted wrapper).
 *   - `admin-route-map-drift.test.ts` proves no admin route silently lands in
 *     the `overview` catch-all, and `admin-route-area-matrix.test.ts` pins the
 *     complete `/api/admin` route-to-area assignment against a reviewed
 *     snapshot.
 *   - `admin-permissions.test.ts` proves the matrix helpers compute what they
 *     claim to compute.
 *
 * NONE OF THAT IS THE SAME AS THE GUARD ACTUALLY ENFORCING THE RULE. Every one
 * of the sixty-odd per-route suites mocks `@/lib/session-guards`, so it asserts
 * nothing whatever about `requireAdmin`; the map tests never invoke a guard;
 * and the helper tests never see a route. Between them sat the question nobody
 * was asking: given a real admin path and a real access-role grid, does the
 * software that runs on every request admit or refuse? One endpoint answered it
 * (`admin-lodges-access-gate.test.ts`, #2925, written after a mocked suite
 * passed 17/17 against a route that still returned the 403 it existed to
 * remove). This file answers it for the whole tree.
 *
 * ## WHAT IT MEASURES, precisely — because the first cut measured the wrong thing
 *
 * A route's authorization has TWO definitions, and on most routes it is not the
 * map that wins. `requireAdmin` consults `getAdminRouteRequirement` only when the
 * handler passes no explicit `permission`, and around 170 of the ~300
 * `/api/admin` handlers pass one. The first version of this file called a bare
 * `requireAdmin()` for every route, so every sweep in it measured the map and
 * none of them measured the gate a request actually meets — and it therefore
 * asserted things about this application that were FALSE:
 *
 *   - that a finance-only grid is refused every admin API route outside finance,
 *     while `POST /api/admin/members/[id]/joining-fee/preview` is gated
 *     `finance:view` and answers it 200;
 *   - that a `support:view` grid is admitted to `/api/admin/club-time-zone`,
 *     which passes `permission: false` and admits only a Full Admin.
 *
 * A proof that asserts false things is worse than no proof. Every API sweep below
 * now reads each handler's own `permission` literal out of its source
 * (`helpers/admin-route-explicit-permissions.ts`) and hands it to the real guard,
 * so what is measured is the gate that runs.
 *
 * It measures the ADMISSION gate. A handler that narrows further after it — the
 * config-transfer wrapper's second `isFullAdmin` check, the backup-restore
 * destination gate — is stricter in production than reported here. Narrowing only
 * removes callers, so every refusal below is sound and every admission means
 * "cleared admission and reached the handler".
 *
 * ## How it is arranged, and why each part cannot be satisfied vacuously
 *
 *   1. ENUMERATION. Every `/api/admin` route is discovered from disk
 *      (`helpers/admin-route-enumeration.ts`), and every admin page comes from
 *      the hub registry at BOTH its old path and its hub path (#4799), never
 *      listed here, with floor assertions so a broken walk cannot make the
 *      sweeps pass by covering nothing. The registry's own suite ties each
 *      entry to its `page.tsx`, and since C2 of epic #4468 the page half of the
 *      map is generated from it, so a hub path must meet the same gate.
 *
 *   2. THE GATES. Every handler's explicit `permission` is read from source, and
 *      a shape the reader cannot resolve is a HARD FAILURE rather than a silent
 *      fall back to path inference. Every divergence between an explicit literal
 *      and the map is listed, reviewed and pinned below, so a new one — the
 *      #2949 shape, a route quietly re-gated in its own source — fails here.
 *
 *   3. SWEEPS. Every discovered path is put to the REAL `requireAdmin` (API) and
 *      the REAL `guardAdminLayout` (pages), for sixteen access-role grids,
 *      through the same `x-pathname` / `x-request-method` headers `src/proxy.ts`
 *      stamps on the real request. This is what proves the guard honours the
 *      permission it is given, consults the map when it is given none, that no
 *      route is open to everyone or shut to everyone, and that `view` does not
 *      buy `edit`.
 *
 *      The sweeps compute what they expect FROM the map and FROM those same
 *      literals, so they are honest about their own limit: they cannot catch a
 *      map or a literal that is wrong. That is what (2) and (4) are for, and
 *      separating them is deliberate — a single test that derived its
 *      expectation from the thing under test would look like proof and be a
 *      tautology.
 *
 *   4. ANCHORS. A small, human-reviewed table naming which area a handful of
 *      unmistakable routes belong to (`helpers/admin-route-area-anchors.ts`),
 *      asserted through the real guards: the area's holder is admitted, and every
 *      other single-area holder is refused. It is written down BECAUSE it must
 *      not be derived — it is the independent statement a seeded wrong mapping
 *      contradicts. It is drift-guarded: every path in it must exist in the
 *      enumeration, so it cannot rot into a list of routes that no longer exist.
 *
 *   5. #2984. Finance-only standing, proved the way the issue asks for it — by
 *      attempting every other admin page and API route as that user and being
 *      refused, not by reading the matrix back.
 *
 * ## Reading a failure here
 *
 * Every message names the grid, the path, the method and the expectation, so a
 * red test tells you which authorization rule broke rather than that something
 * did. If this file goes red on a change to `ROUTE_AREA_PREFIXES`, the question
 * to ask is whether the ROUTE moved area on purpose — the answer is usually no.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  memberFindUnique: vi.fn(),
  recordAuthBounce: vi.fn(),
  requestHeaders: new Headers(),
}));

vi.mock("next/headers", () => ({
  headers: async () => mocks.requestHeaders,
  // No Full Admin preview cookie (C15 #4812), read once the hubs are live.
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
// Each grid's member row is projected through the reading guard's own `select`
// (#3603). Both guards read the same fixture, and a fixture carrying a field the
// guard never selected proved nothing: `requireAdmin` passed these sweeps for
// years without selecting `canLogin`, because every row here carried it.
vi.mock("@/lib/prisma", async () => {
  const { honourSelect } = await import("@/lib/__tests__/helpers/prisma-mocks");
  return {
    prisma: { member: { findUnique: honourSelect(mocks.memberFindUnique, "Member") } },
  };
});
vi.mock("@/lib/auth-diagnostics", () => ({
  recordAuthBounce: mocks.recordAuthBounce,
}));
vi.mock("server-only", () => ({}));

import { hasAdminAccess } from "@/lib/access-roles";
import {
  ADMIN_PERMISSION_AREAS,
  canAccessConsolidatedFeesPage,
  canAccessRoomsBedsPage,
  getAdminPermissionMatrix,
  getAdminRouteRequirement,
  hasAdminAreaAccess,
  hasAdminPortalAccess,
  isAnyAdminAdmissionPath,
  isConsolidatedFeesPath,
  isRoomsBedsPath,
  type AdminAccessRequirement,
  type AdminPermissionArea,
} from "@/lib/admin-permissions";
import { guardAdminLayout } from "@/lib/admin-layout-guard";
import { requireAdmin } from "@/lib/session-guards";
import type { AccessRoleGridLevel } from "@/lib/__tests__/helpers/access-role-definition-grid";
import {
  AREA_GRIDS,
  FULL_ADMIN,
  PLAIN_MEMBER,
  SWEEP_GRIDS,
  customGrid,
  type Grid,
} from "@/lib/__tests__/helpers/admin-sweep-grids";
import { ADMIN_ROUTE_AREA_ANCHOR_ENTRIES } from "@/lib/__tests__/helpers/admin-route-area-anchors";
import {
  adminApiPaths,
  adminPagePaths,
  allAdminPaths,
} from "@/lib/__tests__/helpers/admin-route-enumeration";
import { ADMIN_MENU_DESTINATIONS, ADMIN_PAGES, adminPageRoutePath, getAdminPage } from "@/lib/admin-hubs";
import { isHubRootLanding } from "@/lib/admin-hubs/define";
import {
  adminApiRouteGates,
  handlersWithMultipleGuards,
  REVIEWED_MULTI_GUARD_HANDLERS,
  type ExplicitAdminPermission,
  type HttpMethod,
} from "@/lib/__tests__/helpers/admin-route-explicit-permissions";

// ---------------------------------------------------------------------------
// GRIDS. The sixteen live in `helpers/admin-sweep-grids.ts` (#4799), because
// the hub-route parity census must sweep exactly the same sixteen.
// ---------------------------------------------------------------------------

const AREAS: AdminPermissionArea[] = ADMIN_PERMISSION_AREAS.map(
  (area) => area.key,
);

/**
 * The same admins with login switched off (#3603): the enum Full Admin row, and
 * a club-defined role holding every area at `edit`. Their rows are untouched —
 * a login-holder handover leaves them — so only `canLogin` refuses them.
 */
const LOGIN_DISABLED_GRIDS: Grid[] = [
  {
    label: "login-disabled Full Admin",
    member: { ...FULL_ADMIN.member, canLogin: false },
  },
  (() => {
    const everyArea = customGrid(
      "login-disabled all-areas custom role",
      Object.fromEntries(AREAS.map((area) => [`${area}Level`, "EDIT"])) as Partial<
        Record<`${AdminPermissionArea}Level`, AccessRoleGridLevel>
      >,
    );
    return { ...everyArea, member: { ...everyArea.member, canLogin: false } };
  })(),
];

/** The single-area VIEW grid for an area, used by the anchor table. */
function viewGridFor(area: AdminPermissionArea): Grid {
  const found = AREA_GRIDS.find(
    (entry) => entry.area === area && entry.level === "view",
  );
  if (!found) throw new Error(`no view grid for ${area}`);
  return found.grid;
}

const FINANCE_ONLY = viewGridFor("finance");

/**
 * Every admin page the page sweeps attempt: each registry page at its old path
 * and at its hub path (#4799), dynamic segments as the shared enumeration fills
 * them. A hub path has no `page.tsx` until its hub moves, but the guard decides
 * from the path alone, so the sweep proves the gate it will meet.
 */
const registryPagePaths: string[] = [
  ...new Set(
    ADMIN_PAGES.flatMap((page) => [page.oldPath, page.hubPath]).map((path) =>
      path.replace(/\[[^\]/]+\]/g, "x123"),
    ),
  ),
].sort();

/** The on-disk path the resolvers see: `[id]` filled the same way as the enumeration. */
function concretePageFile(registryPath: string): string {
  return registryPath.replace(/\[[^\]/]+\]/g, "x123");
}

/**
 * The anchors name a screen's old URL. A moved Website page's file is at its
 * hub path, and the old URL is still the route the layout guard sees.
 */
function pageForOldPath(pathname: string) {
  return ADMIN_PAGES.find((page) => page.oldPath === pathname);
}

function anchorRouteExists(pathname: string): boolean {
  if (allAdminPaths.has(pathname)) return true;
  const page = pageForOldPath(pathname);
  return page !== undefined && allAdminPaths.has(concretePageFile(adminPageRoutePath(page)));
}

function isAdminScreen(pathname: string): boolean {
  if (adminPagePaths.includes(pathname)) return true;
  const page = pageForOldPath(pathname);
  return page !== undefined && adminPagePaths.includes(concretePageFile(adminPageRoutePath(page)));
}

// ---------------------------------------------------------------------------
// 2. THE GATE EACH REQUEST ACTUALLY MEETS.
// ---------------------------------------------------------------------------

/**
 * What `requireAdmin` will resolve for this request: the handler's own explicit
 * `permission` where it passes one, otherwise the route map's requirement.
 *
 * A method the route does not export still gets the map's answer. That pairing
 * is hypothetical — Next answers 405 before any guard runs — and it is kept on
 * purpose: it is the gate a handler ADDED for that method would inherit, and
 * proving the inherited gate is right is the cheapest moment to do it.
 */
type EffectiveGate =
  | { kind: "requirement"; requirement: AdminAccessRequirement }
  | { kind: "full-admin" }
  | { kind: "any-admin" };

function mapRequirement(pathname: string, method: string): AdminAccessRequirement {
  return (
    getAdminRouteRequirement(pathname, method) ?? {
      area: "overview",
      level: "view",
    }
  );
}

function explicitPermissionFor(
  pathname: string,
  method: string,
): ExplicitAdminPermission | null {
  const gate = adminApiRouteGates.get(pathname)?.gates[method as HttpMethod];
  if (!gate || gate.kind !== "explicit") return null;
  return gate.permission;
}

function apiGate(pathname: string, method: string): EffectiveGate {
  const explicit = explicitPermissionFor(pathname, method);
  if (explicit) return explicit;
  return { kind: "requirement", requirement: mapRequirement(pathname, method) };
}

/** Whether this grid satisfies a gate, computed independently of the guard. */
function satisfies(grid: Grid, gate: EffectiveGate): boolean {
  if (gate.kind === "full-admin") return hasAdminAccess(grid.member);
  if (gate.kind === "any-admin") return hasAdminPortalAccess(grid.member);
  return hasAdminAreaAccess(grid.member, gate.requirement);
}

/**
 * Whether the layout guard should admit this grid to this page: the map's area,
 * plus the three adjudicated special cases — the fee console's
 * bookings-OR-finance rule (#1933), Rooms & Beds' lodge-OR-bookings rule (#2937)
 * and ADR-002 §1 admission. Written out here on purpose rather than calling
 * `canOpenAdminPath`: deriving the expectation from the function under test
 * would be a tautology. It calls each rule's own published predicate because a
 * SECOND SPELLING of the fee rule is how the two copies of it drifted apart in
 * the first place.
 *
 * A hub root (C13 #4810) opens when a page of that hub would open on its own
 * area. A named any-admin page, and a finance page filed under another hub,
 * do not open that hub (#2984). The fee console's OR and Rooms & Beds' OR
 * stay on those pages and do not open the hub.
 */
function pageAdmitsExpected(grid: Grid, pathname: string): boolean {
  const landing = ADMIN_PAGES.find(
    (page) => isHubRootLanding(page) && page.hubPath === pathname,
  );
  if (landing) {
    return ADMIN_MENU_DESTINATIONS.some((destination) => {
      if (destination.page.hub !== landing.hub) return false;
      if (isAnyAdminAdmissionPath(destination.href)) return false;
      const requirement = mapRequirement(destination.href, "GET");
      if (requirement.area === "finance" && destination.page.hub !== "finance") return false;
      return hasAdminAreaAccess(grid.member, requirement);
    });
  }
  if (isAnyAdminAdmissionPath(pathname)) {
    return hasAdminPortalAccess(grid.member);
  }
  if (isConsolidatedFeesPath(pathname)) {
    return canAccessConsolidatedFeesPage(getAdminPermissionMatrix(grid.member));
  }
  if (isRoomsBedsPath(pathname)) {
    return canAccessRoomsBedsPage(getAdminPermissionMatrix(grid.member));
  }
  return hasAdminAreaAccess(grid.member, mapRequirement(pathname, "GET"));
}

/** A short human label for a gate, for failure messages. */
function describeGate(gate: EffectiveGate): string {
  if (gate.kind === "full-admin") return "Full Admin only";
  if (gate.kind === "any-admin") return "any admitted admin";
  return `${gate.requirement.area}:${gate.requirement.level}`;
}

// ---------------------------------------------------------------------------
// DRIVING THE REAL GUARDS.
// ---------------------------------------------------------------------------

function signIn(grid: Grid) {
  mocks.auth.mockResolvedValue({
    user: {
      id: grid.member.id,
      name: grid.label,
      email: "admin@example.com",
      role: grid.member.role,
      // The session as it was minted: roles and login as they stood at sign-in.
      // The guards must decide from the member row they re-read, which is what
      // the login-disabled sweeps below exercise (#3603).
      canLogin: true,
      accessRoles: grid.member.accessRoles
        .map((row) => row.role)
        .filter((role): role is string => role !== null),
    },
  });
  mocks.memberFindUnique.mockResolvedValue(grid.member);
}

function setRequest(pathname: string, method: string) {
  mocks.requestHeaders = new Headers({
    "x-pathname": pathname,
    "x-request-method": method,
  });
}

/**
 * Did the REAL `requireAdmin` admit this grid on this request — called exactly
 * as the handler calls it, with the handler's own `permission` where it has one?
 */
async function apiAdmits(
  grid: Grid,
  pathname: string,
  method: string,
): Promise<{ ok: boolean; status: number | null }> {
  signIn(grid);
  setRequest(pathname, method);
  const explicit = explicitPermissionFor(pathname, method);
  const result = await requireAdmin(
    explicit === null
      ? {}
      : {
          permission:
            explicit.kind === "requirement"
              ? explicit.requirement
              : explicit.kind === "full-admin"
                ? false
                : "any-admin",
        },
  );
  return { ok: result.ok, status: result.ok ? null : result.response.status };
}

/** Did the REAL `guardAdminLayout` admit this grid on this page? */
async function pageAdmits(
  grid: Grid,
  pathname: string,
): Promise<{ ok: boolean; destination: string | null }> {
  signIn(grid);
  setRequest(pathname, "GET");
  const result = await guardAdminLayout();
  return {
    ok: result.outcome === "admitted",
    destination: result.outcome === "redirect" ? result.destination : null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.recordAuthBounce.mockResolvedValue(null);
});

// ---------------------------------------------------------------------------

describe("the admin route tree this proof runs over", () => {
  it("discovers enough admin pages and API routes to be worth sweeping", () => {
    // A floor, not a target. Without it a walk pointed at the wrong directory
    // makes every sweep below pass by asserting nothing.
    expect(adminPagePaths.length).toBeGreaterThan(80);
    expect(adminApiPaths.length).toBeGreaterThan(200);
    // Every page on disk is a registry path. A landing's file is its only
    // path (its old path and hub path are the same root). Every other page
    // still has a distinct hub twin, so the registry stays about twice those
    // pages, plus one path per landing.
    const landingRoots = new Set(
      ADMIN_PAGES.filter((page) => isHubRootLanding(page)).map((page) => page.hubPath),
    );
    const pagesWithATwin = adminPagePaths.filter((pathname) => !landingRoots.has(pathname));
    expect(adminPagePaths.filter((pathname) => !registryPagePaths.includes(pathname))).toEqual([]);
    expect(registryPagePaths.length).toBeGreaterThan(
      2 * pagesWithATwin.length + landingRoots.size - 5,
    );
  });

  it("resolves every discovered path through the real route map", () => {
    const unresolved = [...allAdminPaths, ...registryPagePaths].filter(
      (pathname) => getAdminRouteRequirement(pathname, "GET") === null,
    );
    expect(unresolved).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2. THE EXPLICIT PERMISSIONS, REVIEWED.
//
// A route that passes its own `permission` literal has a SECOND definition of
// its authorization, and it is the one that runs. Where that literal disagrees
// with the path map, the disagreement is the whole of the route's real gate —
// so every one of them is listed here with the reason it is intended, and a new
// one fails this file.
//
// THIS IS THE CONTROL THAT CATCHES THE #2949 SHAPE. On that fork pull request
// three routes were moved from `{ area: "finance", level: "edit" }` to
// `{ area: "overview", level: "view" }` in the ROUTE SOURCE — a real privilege
// downgrade on money-moving routes — and 83 tests still passed. A downgrade like
// that either creates a divergence that is not on this list, or changes one that
// is; both are red.
// ---------------------------------------------------------------------------

type Divergence = { pathname: string; method: string; gate: string; why: string };

const REVIEWED_PERMISSION_DIVERGENCES: Divergence[] = [
  {
    pathname: "/api/admin/ai-diagnostics/ask",
    method: "POST",
    gate: "any admitted admin",
    why: "ADR-002 §1 admission, owner-ratified on #2370: any one of the seven areas may ask, and the answer returns no evidence the caller's own areas do not gate at invocation.",
  },
  {
    pathname: "/api/admin/bed-allocation/allocations/move",
    method: "POST",
    gate: "bookings:view",
    why: "a POST that only PREVIEWS a move (#2595) and writes nothing; the apply half is on the plural allocations route at bookings:edit.",
  },
  {
    pathname: "/api/admin/bed-allocation/allocations/removal",
    method: "POST",
    gate: "bookings:view",
    why: "the removal PREVIEW; the PUT beside it does the removal and takes bookings:edit.",
  },
  {
    pathname: "/api/admin/booking-messages/preview",
    method: "POST",
    gate: "support:view",
    why: "renders a message preview and persists nothing; POST only because the draft is too large for a query string.",
  },
  {
    pathname: "/api/admin/bookings/eligible-family",
    method: "GET",
    gate: "bookings:edit",
    why: "STRICTER than the map. The list exists to be picked from while editing a booking's party, so it is gated at the level of the edit it serves.",
  },
  {
    pathname: "/api/admin/bookings/x123/additional-payment/withdraw",
    method: "POST",
    gate: "finance:edit",
    why: "STRICTER than the map (#3528, INV-ADDPAY-040): withdrawing an additional-payment request cancels a card request and retires a held Xero document - money instruments, which are the payments board's authority (the same gate that completes the review task that raised the request) - while the path runs through the booking the request sits on. The booking officer's re-send sibling beside it stays at bookings:edit because it moves no money.",
  },
  {
    pathname: "/api/admin/bookings/x123/eligible-family",
    method: "GET",
    gate: "bookings:edit",
    why: "STRICTER than the map, same reason as its collection sibling above.",
  },
  {
    pathname: "/api/admin/bookings/non-member-contact",
    method: "GET",
    gate: "bookings:edit",
    why: "STRICTER than the map: it discloses a non-member's contact details, which only an officer editing the booking needs.",
  },
  {
    pathname: "/api/admin/club-format",
    method: "GET",
    gate: "any admitted admin",
    why: "WIDER than the map, owner decision on #3596 (23 Sep 2026): any admin may VIEW the club's currency and locale, so an officer investigating why an amount or a date is written the way it is can see the setting that decides it. The payload is safe whole for every admin - the two values every rendered amount already shows, their provenance, and the display name of whoever last changed them - so nothing narrows.",
  },
  {
    pathname: "/api/admin/club-format",
    method: "PUT",
    gate: "Full Admin only",
    why: "STRICTER than the map (#3563, INV-CONFIG-006). The installation's currency and locale decide how every amount of money in the product is denominated and written, so CHANGING them is Full Admin and not a support level - the same ground /api/admin/club-time-zone below is on. #3596 widened the read beside it and left this unchanged.",
  },
  {
    pathname: "/api/admin/club-tax",
    method: "PUT",
    gate: "Full Admin only",
    why: "STRICTER than the map's finance:edit (#4632, INV-CONFIG-007). Scheduling a change to the club's GST registration, rate or Xero tax code changes the tax on every new Xero document and journal leg from that date, so it is Full Admin, the #3596 precedent for how a club's money is recorded. The read stays finance:view.",
  },
  {
    pathname: "/api/admin/club-tax",
    method: "DELETE",
    gate: "Full Admin only",
    why: "STRICTER than the map, same reason as the PUT above: cancelling a scheduled change is the same decision undone.",
  },
  {
    pathname: "/api/admin/stripe-fee-tax",
    method: "PUT",
    gate: "Full Admin only",
    why: "STRICTER than the map's finance:edit (#4520, follow-up to #5777, INV-CONFIG-001). Choosing whether the GST Stripe charges on its fee stays in the fee or posts as input GST changes every fee the journal records after the choice, so it is Full Admin, the #3596 precedent for how a club's money is recorded. The read stays finance:view.",
  },
  {
    pathname: "/api/admin/xero/tax-categories",
    method: "PUT",
    gate: "Full Admin only",
    why: "STRICTER than the map's finance:edit (#5209, INV-CONFIG-008). Mapping a tax category to a Xero tax rate decides the tax code on every line Xero receives in that category, the same decision as the club's GST treatment beside it on /api/admin/club-tax, so it is Full Admin. The read stays finance:view.",
  },
  {
    pathname: "/api/admin/xero/tax-categories",
    method: "DELETE",
    gate: "Full Admin only",
    why: "STRICTER than the map, same reason as the PUT above: clearing a mapping stops that category's lines from sending.",
  },
  {
    pathname: "/api/admin/xero/refund-notes/retire-not-found",
    method: "GET",
    gate: "finance:edit",
    why: "STRICTER than the map (#5233, INV-PAY-172). The read asks Xero live for the connected organisation's name and tenant, which only the Retire dialog shows, to the Finance editor about to confirm it before retiring a refund-note link; the POST beside it does the retirement at finance:edit with a fresh sign-in.",
  },
  {
    pathname: "/api/admin/club-time-zone",
    method: "GET",
    gate: "Full Admin only",
    why: "STRICTER than the map. The installation's timezone moves every civil date in the product (INV-CONFIG-002), so both verbs are Full Admin and not a support level.",
  },
  {
    pathname: "/api/admin/club-time-zone",
    method: "PUT",
    gate: "Full Admin only",
    why: "STRICTER than the map, same reason as the GET above.",
  },
  {
    pathname: "/api/admin/email-templates/preview",
    method: "POST",
    gate: "support:view",
    why: "renders a template preview and persists nothing; POST only because the draft is too large for a query string.",
  },
  {
    pathname: "/api/admin/environment-safety",
    method: "GET",
    gate: "Full Admin only",
    why: "STRICTER than the map: the production-safety interlock is a Full Admin control on both verbs.",
  },
  {
    pathname: "/api/admin/environment-safety",
    method: "PATCH",
    gate: "Full Admin only",
    why: "STRICTER than the map, same reason as the GET above.",
  },
  {
    pathname: "/api/admin/lodges",
    method: "GET",
    gate: "any admitted admin",
    why: "WIDER than the map, owner decision 17 Aug 2026 (#2925): the lodge vocabulary every admin screen needs to say WHICH lodge it means. A caller without lodge:view receives id, name, slug and active and nothing else, and the narrowing is what makes the relaxation safe — see docs/multi-lodge/lodge-scoping-contract.md.",
  },
  {
    pathname: "/api/admin/members/x123/joining-fee/preview",
    method: "POST",
    gate: "finance:view",
    why: "WIDER than the map for a finance holder and NARROWER for a membership one. It computes a fee from fee configuration, so it is gated on the area that owns fees rather than on the member record the path runs through; it persists nothing.",
  },
  {
    pathname: "/api/admin/menu-role",
    method: "GET",
    gate: "any admitted admin",
    why: "The menu preference is not an area (C14 #4811). Any admitted officer may reach the route; a non-POST verb then answers 405. The path falls through to the overview catch-all, which is not the gate. While hubs are off every verb answers 404 before this check.",
  },
  {
    pathname: "/api/admin/menu-role",
    method: "POST",
    gate: "any admitted admin",
    why: "The menu preference is not an area (C14 #4811). Any admitted officer may set or clear their own role menu; the path falls through to the overview catch-all, which is not the gate. While hubs are off the handler answers 404 before this check.",
  },
  {
    pathname: "/api/admin/menu-role",
    method: "PUT",
    gate: "any admitted admin",
    why: "The menu preference is not an area (C14 #4811). Any admitted officer may reach the route; a non-POST verb then answers 405. The path falls through to the overview catch-all, which is not the gate. While hubs are off every verb answers 404 before this check.",
  },
  {
    pathname: "/api/admin/menu-role",
    method: "PATCH",
    gate: "any admitted admin",
    why: "The menu preference is not an area (C14 #4811). Any admitted officer may reach the route; a non-POST verb then answers 405. The path falls through to the overview catch-all, which is not the gate. While hubs are off every verb answers 404 before this check.",
  },
  {
    pathname: "/api/admin/menu-role",
    method: "DELETE",
    gate: "any admitted admin",
    why: "The menu preference is not an area (C14 #4811). Any admitted officer may reach the route; a non-POST verb then answers 405. The path falls through to the overview catch-all, which is not the gate. While hubs are off every verb answers 404 before this check.",
  },
  {
    pathname: "/api/admin/menu-role",
    method: "HEAD",
    gate: "any admitted admin",
    why: "The menu preference is not an area (C14 #4811). Any admitted officer may reach the route; a non-POST verb then answers 405. The path falls through to the overview catch-all, which is not the gate. While hubs are off every verb answers 404 before this check.",
  },
  {
    pathname: "/api/admin/menu-role",
    method: "OPTIONS",
    gate: "any admitted admin",
    why: "The menu preference is not an area (C14 #4811). Any admitted officer may reach the route; a non-POST verb then answers 405. The path falls through to the overview catch-all, which is not the gate. While hubs are off every verb answers 404 before this check.",
  },
  {
    pathname: "/api/admin/preview-role",
    method: "GET",
    gate: "Full Admin only",
    why: "STRICTER than the map (C15 #4812). Preview is a Full Admin control. The path falls through to the overview catch-all, which is not the gate. While hubs are off every verb answers 404 before this check. A finance-only officer is not admitted.",
  },
  {
    pathname: "/api/admin/preview-role",
    method: "POST",
    gate: "Full Admin only",
    why: "STRICTER than the map (C15 #4812). Starting a view-only preview is Full Admin. The path falls through to the overview catch-all, which is not the gate. While hubs are off the handler answers 404 before this check.",
  },
  {
    pathname: "/api/admin/preview-role",
    method: "PUT",
    gate: "Full Admin only",
    why: "STRICTER than the map (C15 #4812). Only POST and DELETE are this route; any other verb is Full Admin and then 405. The overview catch-all is not the gate.",
  },
  {
    pathname: "/api/admin/preview-role",
    method: "PATCH",
    gate: "Full Admin only",
    why: "STRICTER than the map (C15 #4812). Only POST and DELETE are this route; any other verb is Full Admin and then 405. The overview catch-all is not the gate.",
  },
  {
    pathname: "/api/admin/preview-role",
    method: "DELETE",
    gate: "Full Admin only",
    why: "STRICTER than the map (C15 #4812). Ending a view-only preview is Full Admin. The path falls through to the overview catch-all, which is not the gate. While hubs are off the handler answers 404 before this check.",
  },
  {
    pathname: "/api/admin/preview-role",
    method: "HEAD",
    gate: "Full Admin only",
    why: "STRICTER than the map (C15 #4812). Only POST and DELETE are this route; any other verb is Full Admin and then 405. The overview catch-all is not the gate.",
  },
  {
    pathname: "/api/admin/preview-role",
    method: "OPTIONS",
    gate: "Full Admin only",
    why: "STRICTER than the map (C15 #4812). Only POST and DELETE are this route; any other verb is Full Admin and then 405. The overview catch-all is not the gate.",
  },
  {
    pathname: "/api/admin/xero/member-grouping",
    method: "POST",
    gate: "finance:view",
    why: "the dry-run needs only finance:view (#1934 review) and the path default would have made every POST under /api/admin/xero finance:edit, leaving that exception unreachable. Every non-dry-run action re-checks finance:edit inside the handler.",
  },
];

function divergencesOnDisk(): Divergence[] {
  const found: Divergence[] = [];
  for (const [pathname, route] of adminApiRouteGates) {
    for (const method of route.methods) {
      const gate = route.gates[method];
      if (!gate || gate.kind !== "explicit") continue;
      const mapped = mapRequirement(pathname, method);
      const permission = gate.permission;
      if (
        permission.kind === "requirement" &&
        permission.requirement.area === mapped.area &&
        permission.requirement.level === mapped.level
      ) {
        continue;
      }
      found.push({
        pathname,
        method,
        gate: describeGate(permission),
        why: "",
      });
    }
  }
  return found;
}

describe("the explicit permission each handler passes is reviewed (#2975)", () => {
  it("reads every /api/admin handler's gate, with nothing left unresolved", () => {
    // A shape the reader cannot resolve must never degrade to path inference:
    // that is the blindness this whole section exists to remove, and it would
    // reappear silently. Teach the reader the shape, or change the route.
    const unparsed: string[] = [];
    let explicit = 0;
    let inferred = 0;
    for (const [pathname, route] of adminApiRouteGates) {
      for (const method of route.methods) {
        const gate = route.gates[method];
        if (!gate) continue;
        if (gate.kind === "unparsed") {
          unparsed.push(`${method} ${pathname}: ${gate.detail}`);
        } else if (gate.kind === "explicit") explicit += 1;
        else inferred += 1;
      }
    }
    expect(unparsed).toEqual([]);
    // Non-vacuous in both directions: the reader really found explicit literals,
    // and really found path-inferred handlers, so neither branch is dead.
    expect(explicit).toBeGreaterThan(250);
    expect(inferred).toBeGreaterThan(50);
  });

  it("pins every divergence between a handler's own gate and the route map", () => {
    const onDisk = divergencesOnDisk();
    const reviewed = REVIEWED_PERMISSION_DIVERGENCES;

    const key = (entry: Divergence) =>
      `${entry.method} ${entry.pathname} -> ${entry.gate}`;
    const reviewedKeys = new Set(reviewed.map(key));
    const onDiskKeys = new Set(onDisk.map(key));

    // A route whose own literal disagrees with the map and is NOT on the list is
    // either a mistake or a decision nobody wrote down. Add it with its reason.
    expect(onDisk.map(key).filter((k) => !reviewedKeys.has(k))).toEqual([]);
    // And a listed divergence that no longer exists is a stale entry: the route
    // was re-gated or removed, and the reason above no longer describes it.
    expect(reviewed.map(key).filter((k) => !onDiskKeys.has(k))).toEqual([]);

    for (const entry of reviewed) {
      expect(entry.why.length, `${key(entry)} has no reason`).toBeGreaterThan(40);
    }
  });
});

// ---------------------------------------------------------------------------
// SIDE-EFFECTING GETs.
//
// `EDIT_ON_GET_PREFIXES` forces `edit` on the two Xero OAuth browser handlers,
// so the "a view grid never gets through a write" sweep below covers them. It is
// not the complete list of `/api/admin` GETs that change server state, and the
// sweep would otherwise imply that it is.
//
// PRE-EXISTING AND DELIBERATELY UNTOUCHED HERE. Raising a GET to `edit` — or
// adding it to `EDIT_ON_GET_PREFIXES` — changes who can load the screen that
// calls it, which is a product decision outside #2975's scope. What this issue
// owes is that the gap is NAMED rather than implied away.
//
// WHAT COUNTS, since "changes server state" would otherwise sweep in more than
// is useful: a GET that writes DOMAIN state — a row somebody can later act on,
// or an account somebody can log in with. Audit rows written BY a read are
// excluded on purpose. `members/export` and `promo-codes/[id]/redemptions` both
// write an audit entry on GET; that is the read recording itself, which is the
// behaviour we want rather than a side effect to be gated away, and listing
// them here would bury the one entry that matters in noise.
// ---------------------------------------------------------------------------
const SIDE_EFFECTING_GETS: Array<{
  pathname: string;
  gatedAtEdit: boolean;
  what: string;
}> = [
  {
    pathname: "/api/admin/xero/connect",
    gatedAtEdit: true,
    what: "starts the Xero OAuth flow, which mutates connection state; EDIT_ON_GET_PREFIXES forces finance:edit.",
  },
  {
    pathname: "/api/admin/xero/callback",
    gatedAtEdit: true,
    what: "exchanges the OAuth code and stores tokens; EDIT_ON_GET_PREFIXES forces finance:edit.",
  },
  {
    pathname: "/api/admin/email-bounce-mailbox/sign-in/callback",
    gatedAtEdit: true,
    what: "finishes a Google or Microsoft bounce mailbox sign-in (#5518) and stores its client secret and refresh token; EDIT_ON_GET_PREFIXES forces support:edit.",
  },
];

// ---------------------------------------------------------------------------
// A page path spelled another way (C4 #4801). Next serves a moved page's old URL
// in any letter case (escaped spellings are refused too, as a precaution); the
// route map reads such a spelling as the `/admin` catch-all. The proxy answers
// it with a 404 (`admin-page-exact-path-proxy.test.ts`); the layout guard
// refuses it too.
// ---------------------------------------------------------------------------

describe("a page path spelled another way is refused by the layout guard", () => {
  /** Every static segment below `/admin` capitalised, dynamic ones filled. */
  const capitalised = (registryPath: string) =>
    registryPath
      .replace(/\[[^\]/]+\]/g, "x123")
      .split("/")
      .map((segment, index) =>
        index < 2 || segment === "x123" ? segment : segment.charAt(0).toUpperCase() + segment.slice(1),
      )
      .join("/");

  it("PREMISE: the route map reads a respelled moved page as the overview catch-all", () => {
    expect(getAdminRouteRequirement("/admin/Site-Style", "GET")?.area).toBe("overview");
    expect(getAdminRouteRequirement("/admin/site%2Dstyle", "GET")?.area).toBe("overview");
  });

  it("refuses every page, at its old and hub path respelled, even to a Full Admin and an overview viewer", async () => {
    const admitted: string[] = [];
    for (const page of ADMIN_PAGES) {
      for (const url of [capitalised(page.oldPath), capitalised(page.hubPath)]) {
        for (const grid of [FULL_ADMIN, viewGridFor("overview")]) {
          if ((await pageAdmits(grid, `${url}?tab=x`)).ok) admitted.push(`${grid.label} ${url}`);
        }
      }
    }
    for (const url of ["/admin/site%2Dstyle", "/ADMIN/SITE-STYLE", "/admin/Website/site-style"]) {
      if ((await pageAdmits(FULL_ADMIN, url)).ok) admitted.push(url);
    }
    expect(admitted).toEqual([]);
    // The same Full Admin is admitted at the exact spelling, old and hub.
    for (const pathname of [getAdminPage("site-style").oldPath, getAdminPage("site-style").hubPath]) {
      expect((await pageAdmits(FULL_ADMIN, pathname)).ok, pathname).toBe(true);
    }
  }, 120_000);
});

describe("side-effecting GETs are named rather than implied away (#2975)", () => {
  it("lists only routes that exist, and says which are gated at edit", () => {
    for (const entry of SIDE_EFFECTING_GETS) {
      expect(allAdminPaths.has(entry.pathname), `${entry.pathname} is gone`).toBe(
        true,
      );
      expect(entry.what.length).toBeGreaterThan(40);
      expect(
        mapRequirement(entry.pathname, "GET").level === "edit",
        `${entry.pathname}: gatedAtEdit says ${entry.gatedAtEdit}, the map disagrees`,
      ).toBe(entry.gatedAtEdit);
    }
    // Every remaining entry is gated at edit. There is deliberately no
    // ungated one left: `/api/admin/lodge` used to be it, provisioning a
    // kiosk account on a `lodge:view` page load, and #2984's follow-through
    // closed that by requiring Full Admin for the CREATE while leaving the
    // READ at `lodge:view`. Its own note said the entry should go rather than
    // quietly stand once somebody closed it, so it went.
    //
    // Keep this at zero. A new ungated side-effecting GET is a decision, not
    // an oversight, and it should have to change this line to land.
    expect(SIDE_EFFECTING_GETS.filter((entry) => !entry.gatedAtEdit)).toHaveLength(
      0,
    );
  });
});

/**
 * The reader takes the FIRST `requireAdmin` in a handler body. That is correct
 * when a later call narrows and WRONG if a later call widens, and no parse can
 * tell those apart — so every handler with more than one guard is pinned here
 * and has to be argued for, rather than being taken on trust because nobody
 * looked. Same shape as SIDE_EFFECTING_GETS and REVIEWED_PERMISSION_DIVERGENCES
 * above: the limit is stated AND drift-guarded, not just documented.
 */
describe("multi-guard handlers are reviewed rather than assumed to narrow (#2975)", () => {
  it("pins every handler that calls requireAdmin more than once", () => {
    expect(handlersWithMultipleGuards()).toEqual([
      ...REVIEWED_MULTI_GUARD_HANDLERS,
    ]);
  });
});

describe("the real requireAdmin enforces each route's real gate on every /api/admin route", () => {
  it.each(["GET", "POST"])(
    "admits exactly the grids that gate admits (%s)",
    async (method) => {
      const violations: string[] = [];
      for (const pathname of adminApiPaths) {
        const gate = apiGate(pathname, method);
        for (const grid of SWEEP_GRIDS) {
          const expected = satisfies(grid, gate);
          const actual = await apiAdmits(grid, pathname, method);
          if (actual.ok !== expected) {
            violations.push(
              `${method} ${pathname} needs ${describeGate(gate)} — ` +
                `"${grid.label}" should have been ${expected ? "ADMITTED" : "REFUSED"} ` +
                `but requireAdmin ${actual.ok ? "admitted" : `refused (${actual.status})`}`,
            );
          }
        }
      }
      expect(violations).toEqual([]);
    },
    120_000,
  );

  it("refuses a plain member every single admin API route", async () => {
    const wrong: string[] = [];
    for (const pathname of adminApiPaths) {
      for (const method of ["GET", "POST"]) {
        const result = await apiAdmits(PLAIN_MEMBER, pathname, method);
        if (result.ok) wrong.push(`admitted: ${method} ${pathname}`);
        else if (result.status !== 403) {
          wrong.push(
            `${method} ${pathname} refused with ${result.status}, expected 403`,
          );
        }
      }
    }
    expect(wrong).toEqual([]);
  }, 120_000);

  it("refuses a deactivated Full Admin every single admin API route", async () => {
    // The account check sits ahead of the permission check, so this sweep is
    // also what proves the preamble's ORDER survives on every route.
    const deactivated: Grid = {
      label: "deactivated Full Admin",
      member: { ...FULL_ADMIN.member, active: false },
    };
    const wrong: string[] = [];
    for (const pathname of adminApiPaths) {
      const result = await apiAdmits(deactivated, pathname, "GET");
      if (result.ok) wrong.push(`admitted: GET ${pathname}`);
    }
    expect(wrong).toEqual([]);
  }, 120_000);

  // #3603: a member whose login is switched off holds no admin access, whatever
  // rows it still stores. Two grids, so both the enum Full Admin row and a
  // club-defined role that reaches every area are covered. The control is
  // "Full Admin behaviour is unchanged" below: the same Full Admin row with
  // login enabled is admitted to every route.
  it.each(LOGIN_DISABLED_GRIDS)(
    "refuses a $label every single admin API route, read and write",
    async (grid) => {
      const wrong: string[] = [];
      for (const pathname of adminApiPaths) {
        for (const method of ["GET", "POST"]) {
          const result = await apiAdmits(grid, pathname, method);
          if (result.ok) wrong.push(`admitted: ${method} ${pathname}`);
          else if (result.status !== 403) {
            wrong.push(
              `${method} ${pathname} refused with ${result.status}, expected 403`,
            );
          }
        }
      }
      expect(wrong).toEqual([]);
      expect(adminApiPaths.length).toBeGreaterThan(200);
    },
    120_000,
  );

  it("never lets a view-level grid through a write on its own area", async () => {
    const violations: string[] = [];
    let writes = 0;
    for (const pathname of adminApiPaths) {
      const gate = apiGate(pathname, "POST");
      if (gate.kind !== "requirement" || gate.requirement.level !== "edit") {
        continue;
      }
      writes += 1;
      const grid = viewGridFor(gate.requirement.area);
      const result = await apiAdmits(grid, pathname, "POST");
      if (result.ok) {
        violations.push(
          `POST ${pathname} needs ${gate.requirement.area}:edit but "${grid.label}" was admitted`,
        );
      }
    }
    expect(violations).toEqual([]);
    // Non-vacuous: writes exist, and they were all checked.
    expect(writes).toBeGreaterThan(200);
  }, 120_000);
});

describe("the real guardAdminLayout enforces the real route map on every admin page", () => {
  it("admits exactly the grids the map admits", async () => {
    const violations: string[] = [];
    for (const pathname of registryPagePaths) {
      for (const grid of SWEEP_GRIDS) {
        const expected = pageAdmitsExpected(grid, pathname);
        const actual = await pageAdmits(grid, pathname);
        if (actual.ok !== expected) {
          violations.push(
            `${pathname} — "${grid.label}" should have been ` +
              `${expected ? "ADMITTED" : "REFUSED"} but the layout guard ` +
              `${actual.ok ? "admitted" : `redirected to ${actual.destination}`}`,
          );
        }
      }
    }
    expect(violations).toEqual([]);
  }, 120_000);

  // #3603, the page half: the layout guard already selects `canLogin` through
  // the onboarding gate select, and this keeps it that way.
  it.each(LOGIN_DISABLED_GRIDS)(
    "redirects a $label away from every single admin page",
    async (grid) => {
      const admitted: string[] = [];
      for (const pathname of registryPagePaths) {
        const result = await pageAdmits(grid, pathname);
        if (result.ok) admitted.push(pathname);
      }
      expect(admitted).toEqual([]);
      expect(registryPagePaths.length).toBeGreaterThan(160);
    },
    120_000,
  );

  it("sends a refused administrator somewhere they may actually go", async () => {
    // A refusal that redirects to a page the same grid is also refused is a
    // redirect loop in a browser, and portal standing without `overview`
    // (#2984) is exactly the shape that produces one.
    const violations: string[] = [];
    for (const pathname of registryPagePaths) {
      for (const { grid } of AREA_GRIDS) {
        const result = await pageAdmits(grid, pathname);
        if (result.ok || result.destination === null) continue;
        if (!result.destination.startsWith("/admin")) continue;
        const onward = await pageAdmits(grid, result.destination);
        if (!onward.ok) {
          violations.push(
            `"${grid.label}" refused ${pathname} and was sent to ` +
              `${result.destination}, which refuses them too`,
          );
        }
      }
    }
    expect(violations).toEqual([]);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// ADR-002 §1 — admission, not an area.
// ---------------------------------------------------------------------------

describe("#3596 admission: the Currency & locale page admits any admitted admin", () => {
  it("opens the page for every single-area grid, and for nobody else", async () => {
    const { oldPath, hubPath } = getAdminPage("club-format");
    expect(oldPath).not.toBe(hubPath);
    for (const pathname of [oldPath, hubPath]) {
      for (const area of AREAS) {
        const grid = viewGridFor(area);
        expect(
          (await pageAdmits(grid, pathname)).ok,
          `${area}:view only must be able to open the Currency & locale page at ${pathname}`,
        ).toBe(true);
      }
      expect((await pageAdmits(PLAIN_MEMBER, pathname)).ok, pathname).toBe(false);
    }
  });
});

describe("ADR-002 §1 admission: the Diagnostics surfaces admit any admitted admin", () => {
  it("opens the workspace shell for every single-area grid, and for nobody else", async () => {
    const { oldPath, hubPath } = getAdminPage("ai-diagnostics");
    expect(oldPath).not.toBe(hubPath);
    for (const pathname of [oldPath, hubPath]) {
      for (const area of AREAS) {
        const grid = viewGridFor(area);
        expect(
          (await pageAdmits(grid, pathname)).ok,
          `${area}:view only must be able to open the Diagnostics shell at ${pathname}`,
        ).toBe(true);
      }
      expect((await pageAdmits(PLAIN_MEMBER, pathname)).ok, pathname).toBe(false);
    }
  });

  it("admits every single-area grid to the ask route through the real guard", async () => {
    for (const area of AREAS) {
      const grid = viewGridFor(area);
      expect(
        (await apiAdmits(grid, "/api/admin/ai-diagnostics/ask", "POST")).ok,
        `${area}:view only must be admitted to ask a Diagnostics question`,
      ).toBe(true);
    }
    expect(
      (await apiAdmits(PLAIN_MEMBER, "/api/admin/ai-diagnostics/ask", "POST")).ok,
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. ANCHORS — the independent statement a seeded wrong mapping contradicts.
//    The table itself lives in `helpers/admin-route-area-anchors.ts` so the
//    frozen route-to-area snapshot can be asserted against the same reviewed
//    pairs instead of restating them.
// ---------------------------------------------------------------------------

describe("the reviewed route-to-area anchors, enforced through the real guards", () => {
  const anchorEntries = ADMIN_ROUTE_AREA_ANCHOR_ENTRIES;

  it("names only routes that exist, so the table cannot rot", () => {
    const missing = anchorEntries
      .filter(({ pathname }) => !anchorRouteExists(pathname))
      .map(({ pathname }) => pathname);
    expect(missing).toEqual([]);
    expect(anchorEntries.length).toBeGreaterThan(25);
  });

  it("admits the area's own holder and refuses every other area's", async () => {
    const violations: string[] = [];
    for (const { area, pathname } of anchorEntries) {
      const isPage = isAdminScreen(pathname);
      for (const other of AREAS) {
        const grid = viewGridFor(other);
        const result = isPage
          ? await pageAdmits(grid, pathname)
          : await apiAdmits(grid, pathname, "GET");
        const shouldPass = other === area;
        if (result.ok !== shouldPass) {
          violations.push(
            `${pathname} is a ${area} route: "${other}:view only" should have been ` +
              `${shouldPass ? "ADMITTED" : "REFUSED"} and was ` +
              `${result.ok ? "admitted" : "refused"}`,
          );
        }
      }
    }
    expect(violations).toEqual([]);
  }, 120_000);

  it("admits a Full Admin to every anchor", async () => {
    const refused: string[] = [];
    for (const { pathname } of anchorEntries) {
      const isPage = isAdminScreen(pathname);
      const result = isPage
        ? await pageAdmits(FULL_ADMIN, pathname)
        : await apiAdmits(FULL_ADMIN, pathname, "GET");
      if (!result.ok) refused.push(pathname);
    }
    expect(refused).toEqual([]);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// 5. #2984 — finance-only standing, proved by attempt.
// ---------------------------------------------------------------------------

/**
 * The routes a finance-only grid reaches that are NOT finance routes, each
 * because its own gate says so rather than because a check was missed.
 *
 * This list is what makes "refused everything else" a true statement instead of
 * an approximate one. Every entry is reviewed above in
 * `REVIEWED_PERMISSION_DIVERGENCES`; they are named again here because the
 * assertion below has to allow exactly them and nothing more.
 */
const FINANCE_ONLY_NON_FINANCE_ADMISSIONS = [
  // Owner decision #2925: the lodge vocabulary, narrowed to id/name/slug/active
  // for a caller without `lodge:view` — which is what a finance-only grid is.
  "GET /api/admin/lodges",
  // ADR-002 §1 admission: any one area may ask a Diagnostics question, and the
  // answer returns no evidence the caller's own areas do not gate at invocation.
  "POST /api/admin/ai-diagnostics/ask",
  // Owner decision #3596: any admin may VIEW the club's currency and locale.
  // The READ only - the `PUT` beside it is Full Admin, and this grid is refused
  // it, which is what keeps it off this list.
  "GET /api/admin/club-format",
  // Gated `finance:view` in its own source, while its PATH sits under
  // `/api/admin/members` and so counts as `membership` in the partition above.
  // It computes a joining fee from fee configuration and persists nothing, so
  // the area that owns fees is the right gate — but a treasurer really can read
  // a named member's resolved joining fee, and the previous version of this
  // sweep asserted the opposite while the route answered 200.
  "POST /api/admin/members/x123/joining-fee/preview",
  // The menu preference is not an area (C14 #4811). Any admitted officer,
  // including one whose only area is finance, may set or clear their own role
  // menu. The cookie changes the sidebar and nothing they can open.
  "GET /api/admin/menu-role",
  "POST /api/admin/menu-role",
  "PUT /api/admin/menu-role",
  "PATCH /api/admin/menu-role",
  "DELETE /api/admin/menu-role",
  // NOT here, deliberately: `POST /api/admin/bookings/x123/additional-payment/
  // withdraw` (#3528) is gated finance:EDIT under a bookings path, so this
  // view-only grid is refused it, exactly as the sweep expects; the divergence
  // is recorded in REVIEWED_PERMISSION_DIVERGENCES above.
];

function financePathsOf(paths: string[]) {
  return paths.filter(
    (pathname) =>
      mapRequirement(pathname, "GET").area === "finance" ||
      isConsolidatedFeesPath(pathname),
  );
}

describe("#2984: finance-only standing grants Finance and nothing else", () => {
  it("has portal standing, which no plain member has", () => {
    expect(hasAdminPortalAccess(FINANCE_ONLY.member)).toBe(true);
    expect(hasAdminPortalAccess(PLAIN_MEMBER.member)).toBe(false);
    // Every other single-area grid too — the correction is per area, not a
    // finance carve-out.
    for (const area of AREAS) {
      expect(
        hasAdminPortalAccess(viewGridFor(area).member),
        `${area}:view only must have portal standing`,
      ).toBe(true);
    }
  });

  it("enters every finance admin page", async () => {
    const financePages = financePathsOf(registryPagePaths);
    expect(financePages.length).toBeGreaterThan(8);
    const refused: string[] = [];
    for (const pathname of financePages) {
      const result = await pageAdmits(FINANCE_ONLY, pathname);
      if (!result.ok) refused.push(pathname);
    }
    expect(refused).toEqual([]);
  }, 120_000);

  it("is refused EVERY admin page outside finance, by attempt", async () => {
    const financePages = new Set(financePathsOf(registryPagePaths));
    const others = registryPagePaths.filter(
      (pathname) => !financePages.has(pathname),
    );
    expect(others.length).toBeGreaterThan(70);
    const admitted: string[] = [];
    for (const pathname of others) {
      const result = await pageAdmits(FINANCE_ONLY, pathname);
      // The Diagnostics shell (ADR-002 §1) and the club-format page (#3596) are
      // admission rather than an area, pinned in `ANY_ADMIN_ADMISSION_PATHS`;
      // everything else must refuse.
      if (result.ok && !isAnyAdminAdmissionPath(pathname)) admitted.push(pathname);
    }
    // `/admin/finance` is the Finance section the #2984 text already names:
    // every other page in that hub is area finance. A root outside that hub
    // stays closed, including one a named exception or a finance settings
    // page would otherwise have pulled open.
    expect(admitted.sort()).toEqual(["/admin/finance"]);
  }, 120_000);

  it("is refused EVERY admin API route outside finance, read and write, by attempt", async () => {
    const financeApis = new Set(financePathsOf(adminApiPaths));
    const others = adminApiPaths.filter(
      (pathname) => !financeApis.has(pathname),
    );
    expect(others.length).toBeGreaterThan(200);
    const admitted: string[] = [];
    for (const pathname of others) {
      for (const method of ["GET", "POST", "PATCH", "PUT", "DELETE"]) {
        const result = await apiAdmits(FINANCE_ONLY, pathname, method);
        if (result.ok) admitted.push(`${method} ${pathname}`);
      }
    }
    // Exactly the reviewed admissions, and no others. Asserting equality
    // rather than a subset is the point: a route that starts admitting this grid
    // for a reason nobody wrote down fails here.
    expect(admitted.sort()).toEqual([...FINANCE_ONLY_NON_FINANCE_ADMISSIONS].sort());
  }, 180_000);

  it("reads finance but writes nothing, because the grid is view-only", async () => {
    const financeApis = financePathsOf(adminApiPaths);
    expect(financeApis.length).toBeGreaterThan(15);
    const violations: string[] = [];
    for (const pathname of financeApis) {
      for (const method of ["GET", "POST"]) {
        const gate = apiGate(pathname, method);
        const expected = satisfies(FINANCE_ONLY, gate);
        const result = await apiAdmits(FINANCE_ONLY, pathname, method);
        if (result.ok !== expected) {
          violations.push(
            `${method} ${pathname} needs ${describeGate(gate)}: finance:view only was ` +
              `${result.ok ? "admitted" : "refused"}`,
          );
        }
      }
    }
    expect(violations).toEqual([]);
    // Non-vacuous: the sweep really refused this grid on finance writes, rather
    // than agreeing with an expectation that never said no.
    const refusedWrites = financeApis.filter(
      (pathname) => !satisfies(FINANCE_ONLY, apiGate(pathname, "POST")),
    );
    expect(refusedWrites.length).toBeGreaterThan(10);
  }, 120_000);

  it("reaches the consolidated fee console, which admits on bookings OR finance (#1933)", async () => {
    // The console's file is under the Rules hub (C6 #4803). Its old and hub
    // URLs are both proved: the guard sees the served URL, which is the hub
    // URL while the hubs are live and the old URL after a rollback.
    const { oldPath, hubPath } = getAdminPage("fees");
    expect(oldPath).not.toBe(hubPath);
    expect(anchorRouteExists(oldPath)).toBe(true);
    for (const pathname of [oldPath, hubPath]) {
      expect((await pageAdmits(FINANCE_ONLY, pathname)).ok, pathname).toBe(true);
      expect((await pageAdmits(viewGridFor("bookings"), pathname)).ok, pathname).toBe(true);
      expect((await pageAdmits(viewGridFor("membership"), pathname)).ok, pathname).toBe(false);
    }
  });

  it("reaches Rooms & Beds, which admits on lodge OR bookings (#2937)", async () => {
    // Everything this page renders is bookings-gated, and since #2937 it is the
    // only home of the allocation preferences the Bed Allocation board sends an
    // officer to. A bookings grid that the map's `lodge` prefix would refuse is
    // exactly the officer who was standing on that board.
    // C11 (#4808): the file is at its hub path; the old URL is still served,
    // and both answer alike.
    const { oldPath, hubPath } = getAdminPage("rooms-beds");
    expect(oldPath).not.toBe(hubPath);
    expect(anchorRouteExists(oldPath)).toBe(true);
    for (const pathname of [oldPath, hubPath]) {
      expect((await pageAdmits(viewGridFor("bookings"), pathname)).ok, pathname).toBe(true);
      expect((await pageAdmits(viewGridFor("lodge"), pathname)).ok, pathname).toBe(true);
      // It is an OR, not an opening: neither area means no page.
      expect((await pageAdmits(viewGridFor("membership"), pathname)).ok, pathname).toBe(false);
      expect((await pageAdmits(FINANCE_ONLY, pathname)).ok, pathname).toBe(false);
    }
  });
});

describe("Full Admin behaviour is unchanged", () => {
  it("is admitted to every admin page and every admin API route, read and write", async () => {
    const refused: string[] = [];
    for (const pathname of registryPagePaths) {
      if (!(await pageAdmits(FULL_ADMIN, pathname)).ok) {
        refused.push(`page ${pathname}`);
      }
    }
    for (const pathname of adminApiPaths) {
      for (const method of ["GET", "POST", "DELETE"]) {
        if (!(await apiAdmits(FULL_ADMIN, pathname, method)).ok) {
          refused.push(`${method} ${pathname}`);
        }
      }
    }
    expect(refused).toEqual([]);
  }, 180_000);
});
