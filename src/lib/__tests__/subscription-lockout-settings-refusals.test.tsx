// @vitest-environment jsdom

/**
 * A refused read or save of the subscription lockout settings reads the one way
 * every admin screen does (#5347): a worded 403 keeps its own sentence, a bare
 * 403 shows the screen's view-forbidden sentence on the read and the shared
 * reason on a save (never the raw word "Forbidden"), a 4xx shows the server's
 * sentence, and a 5xx shows the screen's own sentence.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import {
  emptyAdminPermissionMatrix,
  type AdminPermissionMatrix,
} from "@/lib/admin-permissions";
import { bareForbiddenReply } from "@/lib/__tests__/support/failed-write-cases";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import { SubscriptionLockoutSettingsPanel } from "@/components/admin/subscription-lockout-settings-panel";

type Answer = () => Response | Promise<Response>;

const WORDED = "Confirm it's you before continuing.";
const VIEW_FORBIDDEN =
  "Your admin role cannot view the subscription lockout settings. Membership view access is required. Refresh the page to see the latest permissions.";

const matrix: AdminPermissionMatrix = {
  ...emptyAdminPermissionMatrix(),
  support: "view",
  membership: "edit",
  finance: "edit",
  bookings: "edit",
};

const LOCKOUT = {
  settings: {
    mode: "NO_BLOCK",
    financialYearEndMonthOverride: null,
    textFallbackEnabled: false,
    useFeeScheduleItemCodes: false,
  },
  feeScheduleItemCodes: [],
  overlappingCodes: [],
};

/** Every read succeeds; `refuses` picks the one request `answer` stands in for. */
function stubFetch(refuses: (url: string, method: string) => boolean, answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (refuses(url, method)) return answer();
      if (url.includes("membership-lockout-settings")) return Response.json(LOCKOUT);
      if (url.includes("xero/account-mappings")) {
        return Response.json({ subscriptionIncome: { code: null, itemCode: null } });
      }
      if (url.includes("xero/chart-of-accounts")) return Response.json({ accounts: [] });
      if (url.includes("xero/items")) return Response.json({ items: [] });
      if (url.includes("xero/organisation")) return Response.json({ financialYearEndMonth: 3 });
      return Response.json({ settings: [] });
    }),
  );
}

async function save(refuses: (url: string, method: string) => boolean, answer: Answer) {
  stubFetch(refuses, answer);
  render(<SubscriptionLockoutSettingsPanel permissionMatrix={matrix} />);
  fireEvent.click(await screen.findByRole("button", { name: /Save settings/ }));
}

const saveLockout = (answer: Answer) =>
  save((url, method) => method === "PUT" && url.includes("membership-lockout-settings"), answer);
const saveDetection = (answer: Answer) =>
  save((url, method) => method === "PUT" && url.includes("xero/account-mappings"), answer);

async function load(answer: Answer) {
  stubFetch((url, method) => method === "GET" && url.includes("membership-lockout-settings"), answer);
  render(<SubscriptionLockoutSettingsPanel permissionMatrix={matrix} />);
}

beforeEach(() => vi.mocked(toast.error).mockClear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("lockout settings: a refused read", () => {
  it("keeps a worded 403's own sentence", async () => {
    await load(() => Response.json({ error: WORDED }, { status: 403 }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(WORDED));
    expect(toast.error).not.toHaveBeenCalledWith(VIEW_FORBIDDEN);
  });

  it("shows the view-forbidden sentence for a bare 403, never the raw word", async () => {
    await load(bareForbiddenReply);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(VIEW_FORBIDDEN));
    expect(toast.error).not.toHaveBeenCalledWith("Forbidden");
  });
});

describe.each([
  ["a refused lockout save", saveLockout, "Failed to save settings"],
  ["a refused detection-codes save", saveDetection, "Failed to save detection codes"],
])("lockout settings: %s", (_label, refuse, fallback) => {
  it("keeps a worded 403's own sentence", async () => {
    await refuse(() => Response.json({ error: WORDED }, { status: 403 }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(WORDED));
    expect(toast.error).not.toHaveBeenCalledWith(ADMIN_FORBIDDEN_SAVE_REASON);
  });

  it("shows the shared reason for a bare 403, never the raw word", async () => {
    await refuse(bareForbiddenReply);

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(ADMIN_FORBIDDEN_SAVE_REASON));
    expect(toast.error).not.toHaveBeenCalledWith("Forbidden");
  });

  it("shows the server's sentence for a 4xx", async () => {
    await refuse(() => Response.json({ error: "That value is not allowed." }, { status: 422 }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("That value is not allowed."));
  });

  it("shows the screen's own sentence for a 500, never the server's text", async () => {
    await refuse(() => Response.json({ error: "private database detail" }, { status: 500 }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(fallback));
    expect(toast.error).not.toHaveBeenCalledWith("private database detail");
  });
});
