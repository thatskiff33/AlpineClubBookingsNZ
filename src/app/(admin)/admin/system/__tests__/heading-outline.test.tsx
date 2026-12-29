// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The Support & system hub's heading outlines in every state each screen
 * renders (#5216, `INV-PUB-006`): one h1 per screen and its cards level 2
 * under it; on System Health the integration cards sit a level under their
 * "Integration readiness" section. Real pages and cards; only `fetch`, the
 * session and the server reads are faked.
 */

const mocks = vi.hoisted(() => ({
  canEdit: true as boolean | undefined,
  areas: ["support", "finance"] as string[],
  aiKeyState: "not_configured" as "not_configured" | "saved" | "needs_reentry",
  stuckItems: [] as unknown[],
  deadCardRefunds: [] as unknown[],
  bankRefundVoids: [] as unknown[],
}));

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => mocks.canEdit,
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/system",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

// A Full Admin, so the key card offers its write controls.
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: { user: { id: "officer-1", role: "ADMIN" } },
    status: "authenticated",
  }),
}));
vi.mock("@/lib/ai-assistant-config", () => ({
  getAiAssistantSetupState: async () => ({ state: mocks.aiKeyState, keySetAt: null }),
}));

// Stuck States' server reads.
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "officer-1" } }) }));
vi.mock("@/lib/admin-permissions", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/admin-permissions")),
  hasAdminAreaAccess: (_user: unknown, { area }: { area: string }) => mocks.areas.includes(area),
}));
vi.mock("@/lib/stuck-state-dashboard", () => ({
  getStuckStateDashboard: async () => ({
    generatedAt: "2026-07-01T00:00:00.000Z",
    totals: {
      affectedCount: 0,
      itemCount: mocks.stuckItems.length,
      critical: 0,
      warning: 0,
      info: 0,
    },
    domains: [],
    items: mocks.stuckItems,
  }),
}));
vi.mock("@/lib/card-refund-paid-another-way", () => ({
  listDeadCardRefunds: async () => mocks.deadCardRefunds,
}));
vi.mock("@/lib/bank-refund-void-follow-up", () => ({
  listBankRefundVoidsToAnswerRows: async () => mocks.bankRefundVoids,
}));
vi.mock("@/lib/card-refund-void-scan", () => ({ listCardRefundVoidsToAnswer: async () => [] }));
vi.mock("@/lib/card-refund-paid-twice", () => ({ listCardRefundsPaidTwice: async () => [] }));
vi.mock("@/lib/card-refund-answers-waiting", () => ({ listAnsweredRefundsWaiting: async () => [] }));
vi.mock("@/lib/dashboard-refund-matches", () => ({ listDashboardRefundMatches: async () => [] }));
vi.mock("@/lib/club-time/server", async () => {
  const { bindClubTime, requireClubTimeZone } = await import("@/lib/club-time");
  const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
  const zone = requireClubTimeZone("Pacific/Auckland");
  return {
    clubTime: async () => bindClubTime(zone, CLUB_FORMAT_TEST),
    clubTimeZone: async () => zone,
  };
});

import { MODULE_KEYS } from "@/config/modules";
import type { FeatureFlags } from "@/config/schema";
import { emptyAdminPermissionMatrix } from "@/lib/admin-permissions";
import type { BackupStatus } from "../backups/backup-status";
import { AdminHealthDashboard } from "../health/_components/health-dashboard";
import { IntegrationReadinessSection } from "../health/_components/integration-readiness-section";
import AiAssistantPage from "../ai-assistant/page";
import BackupsPage from "../backups/page";
import AdminIssueReportsPage from "../issue-reports/page";
import AdminStuckStatesPage from "../stuck-states/page";

type State = "loading" | "loaded" | "failed";

/** Every read answers with `loaded`, hangs, or fails, by state. */
function serve(state: State, loaded: Record<string, unknown> = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (state === "loading") return new Promise<Response>(() => {});
      if (state === "failed") {
        return Response.json({ error: "The service is unavailable" }, { status: 500 });
      }
      const url = String(input);
      const key = Object.keys(loaded).find((prefix) => url.startsWith(prefix));
      return Response.json(key ? loaded[key] : {});
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mocks.canEdit = true;
  mocks.areas = ["support", "finance"];
  mocks.aiKeyState = "not_configured";
  mocks.stuckItems = [];
  mocks.deadCardRefunds = [];
  mocks.bankRefundVoids = [];
});

const STATES: State[] = ["loading", "loaded", "failed"];
const ACCESS = [
  ["an officer who can edit", true],
  ["a view-only officer", false],
] as const;

describe("/admin/system/ai-assistant heading outline (#5216)", () => {
  const AI_CARDS = [
    "Anthropic API key",
    "Monthly spend cap",
    "Currency for AI spend",
    "Usage this month",
  ];

  it.each(STATES)("%s", async (state) => {
    serve(state, {
      "/api/admin/ai-assistant/settings": { monthlyBudgetCents: 2_000 },
      "/api/admin/ai-assistant/usage": {
        budget: { limitCents: 2_000, warningThresholds: [0.8] },
        month: {
          month: "2026-07",
          requestCount: 0,
          failedCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheWriteTokens: 0,
          cacheReadTokens: 0,
          costCents: 0,
          usagePercent: 0,
          budgetStatus: "ok",
        },
        recentFailures: [],
        bySurface: [],
      },
    });
    render(await AiAssistantPage());
    if (state === "loaded") await screen.findByText("2026-07", { exact: false });
    // #5347: a 5xx shows each card's own message, not the server's sentence.
    else if (state === "failed") await screen.findAllByText(/Could not load (the spend cap|AI usage)\./);
    expect(headingNamesAt(2)).toEqual(AI_CARDS);
    expectSoundOutline("AI help assistant");
  });

  it.each(["saved", "needs_reentry"] as const)("with the key %s", async (keyState) => {
    mocks.aiKeyState = keyState;
    serve("loading");
    render(await AiAssistantPage());
    expect(headingNamesAt(2)).toEqual(AI_CARDS);
    expectSoundOutline("AI help assistant");
  });
});

describe("/admin/system/backups heading outline (#5216)", () => {
  const STATUS: BackupStatus = {
    enabled: false,
    bucket: null,
    region: "ap-southeast-2",
    retentionDays: 30,
    accessKeyIdSet: false,
    secretAccessKeySet: false,
    restoreValidationUrlSet: false,
    localEnabled: false,
    localPath: null,
    localPathFromEnv: false,
    anyDestinationEnabled: false,
    localBackups: [],
    localDiskSpace: null,
    localError: null,
    durable: true,
    needsReentry: false,
    running: false,
    activeRun: null,
    recentRuns: [],
    legacyEnvVars: [],
    legacyEnvUnmigrated: false,
    cronSchedule: "0 3 * * *",
    canManageDestination: true,
  };

  it.each(ACCESS)("loaded, for %s", async (_who, canEdit) => {
    mocks.canEdit = canEdit;
    serve("loaded", { "/api/admin/backups/status": STATUS });
    render(<BackupsPage />);
    await screen.findByText("Recent runs");
    expect(headingNamesAt(2)).toEqual(["Status", "AWS S3 Backup", "Local backup", "Recent runs"]);
    expectSoundOutline("Database Backups");
  });

  it.each(["loading", "failed"] as const)("%s", async (state) => {
    serve(state);
    render(<BackupsPage />);
    if (state === "failed") await screen.findByRole("alert");
    expect(headingNamesAt(2)).toEqual([]);
    expectSoundOutline("Database Backups");
  });
});

describe("/admin/system/issue-reports heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state, {
      "/api/admin/issue-reports": { reports: [], total: 0, page: 1, totalPages: 1 },
    });
    render(<AdminIssueReportsPage />);
    if (state !== "loading") await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(headingNamesAt(2)).toEqual(["Reports"]);
    expectSoundOutline("Issue Reports");
  });
});

describe("/admin/system/stuck-states heading outline (#5216)", () => {
  it("nothing stuck, for a Support viewer without Finance", async () => {
    mocks.areas = ["support"];
    render(await AdminStuckStatesPage());
    expect(headingNamesAt(2)).toEqual(["Operator Queue"]);
    expectSoundOutline("Stuck States");
  });

  it("a Finance viewer with refunds to answer", async () => {
    mocks.deadCardRefunds = [
      {
        operationId: "op-1",
        bookingId: "b-1",
        bookingReference: "BK-0001",
        raisedAt: "2026-06-20T00:00:00.000Z",
        owedCents: 15_000,
        wholeAmountOnly: false,
        xeroRefundNote: "now",
        stripeMayHaveRefunded: false,
      },
    ];
    render(await AdminStuckStatesPage());
    expect(headingNamesAt(2)).toEqual(["Card refunds Stripe gave up on", "Operator Queue"]);
    expectSoundOutline("Stuck States");
  });
});

describe("/admin/system/health heading outline (#5216)", () => {
  // The server page hands the dashboard this section; the live checks below it
  // are pinned in admin-health-page.test.tsx.
  const ALL_ON = Object.fromEntries(MODULE_KEYS.map((key) => [key, true])) as FeatureFlags;
  const readiness = (
    <IntegrationReadinessSection
      features={ALL_ON}
      permissionMatrix={{ ...emptyAdminPermissionMatrix(), finance: "edit", support: "edit" }}
    />
  );

  it.each([
    ["loading", () => new Promise<Response>(() => {})],
    ["failed", () => Response.json({ error: "down" }, { status: 500 })],
    ["answered with no payload", () => Response.json(null)],
  ] as const)("%s", async (state, answer) => {
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    render(<AdminHealthDashboard readiness={readiness} />);
    if (state !== "loading") {
      // Past the loading skeleton, into the state under test.
      await vi.waitFor(() => expect(document.querySelector(".animate-pulse")).toBeNull());
    }
    expect(headingNamesAt(2)).toEqual(["Integration readiness"]);
    // Each integration's card is a level under the section that holds it.
    expect(headingNamesAt(3).length).toBeGreaterThan(0);
    expectSoundOutline("System Health");
  });
});
