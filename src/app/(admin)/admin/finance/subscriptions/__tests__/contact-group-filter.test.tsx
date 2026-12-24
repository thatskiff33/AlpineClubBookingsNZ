// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@/lib/__tests__/support/club-season-render";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { XERO_CONTACT_GROUPS_VIEW_FORBIDDEN } from "@/hooks/xero-read-refusal";
import SubscriptionsPage from "@/app/(admin)/admin/finance/subscriptions/page";

/*
  The Xero contact group filter shows only when there are groups, so a refused
  load looked exactly like a club with none (#5347). The refusal now stands where
  the filter would, and the rest of the board is unaffected. The real loader runs
  here, so its own wording is what is checked.
*/

// One instance each: the list query depends on both, so a fresh one per render
// refires it forever.
const navigation = vi.hoisted(() => ({
  router: { replace: () => {}, push: () => {}, refresh: () => {} },
  searchParams: new URLSearchParams(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => navigation.router,
  useSearchParams: () => navigation.searchParams,
  usePathname: () => "/admin/finance/subscriptions",
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
  useAdminAreaViewAccess: () => true,
}));
const xero = vi.hoisted(() => ({ connected: true as boolean | null }));
vi.mock("@/hooks/use-xero-status", () => ({ useXeroStatus: () => xero }));
vi.mock("@/hooks/use-xero-org-short-code", () => ({
  useXeroOrgShortCode: () => ({ shortCode: null }),
}));
vi.mock("@/app/(admin)/admin/finance/subscriptions/_components/subscription-billing-panel", () => ({
  SubscriptionBillingPanel: () => null,
}));

const SUBSCRIPTION = {
  id: "sub-1",
  memberId: "member-1",
  seasonYear: 2026,
  status: "UNPAID",
  xeroInvoiceId: null,
  xeroInvoiceNumber: null,
  paidAt: null,
  manuallyMarkedPaidAt: null,
  manualPaymentNote: null,
  xeroContactGroupsLoaded: true,
  xeroContactGroups: [],
  member: {
    firstName: "Aroha",
    lastName: "Ngata",
    email: "a@example.test",
    ageTier: "ADULT",
    canLogin: true,
    hasCompletedAccountSetup: true,
    pendingInviteExpiresAt: null,
    xeroContactId: null,
  },
};

const FALLBACK = "Failed to load Xero contact groups";
const UNAVAILABLE = "The Xero contact group filter is not available.";

/** Every other read answers; only the contact groups get `answer`. */
async function loadGroups(answer: () => Response | Promise<Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      String(url).startsWith("/api/admin/xero/contact-groups")
        ? answer()
        : Response.json({
            data: [SUBSCRIPTION],
            total: 1,
            summary: { total: 1, paid: 0, unpaid: 1, overdue: 0, notInvoiced: 0, notRequired: 0 },
          }),
    ),
  );
  render(<SubscriptionsPage />);
}
const shown = async (answer: () => Response | Promise<Response>) => {
  await loadGroups(answer);
  return (await screen.findByRole("alert")).textContent;
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  xero.connected = true;
});

describe("Subscriptions: a contact group filter that did not load", () => {
  it.each([
    ["a worded 403", () => Response.json({ error: "Your account is deactivated" }, { status: 403 }), "Your account is deactivated"],
    ["a bare 403", () => Response.json({ error: "Forbidden" }, { status: 403 }), XERO_CONTACT_GROUPS_VIEW_FORBIDDEN],
    ["a 429 Xero worded", () => Response.json({ error: "Xero is busy. Wait a minute." }, { status: 429 }), "Xero is busy. Wait a minute."],
    ["a 500", () => Response.json({ error: "private database detail" }, { status: 500 }), FALLBACK],
    ["a 200 that is not JSON", () => new Response("<html></html>", { status: 200 }), FALLBACK],
    ["a dropped connection", () => Promise.reject(new TypeError("Failed to fetch")), FALLBACK],
  ])("says why beside the filters for %s", async (_name, answer, expected) => {
    expect(await shown(answer)).toBe(`${UNAVAILABLE} ${expected}`);
  });

  it("leaves the board and its other filters working", async () => {
    await shown(() => Response.json({ error: "Forbidden" }, { status: 403 }));

    expect(await screen.findByText(/Aroha/)).toBeInTheDocument();
    expect(screen.getByLabelText("Season Year")).toBeEnabled();
  });

  // The groups come from the database, so a disconnected Xero is no reason for the read to fail.
  it.each([["not connected", false], ["yet to say", null]])("still says why while Xero is %s", async (_name, connected) => {
    xero.connected = connected;
    expect(await shown(() => Response.json({ error: "private database detail" }, { status: 500 }))).toBe(`${UNAVAILABLE} ${FALLBACK}`);
  });

  it("says why for a 404 that is not the module gate's", async () => {
    expect(await shown(() => new Response("<html></html>", { status: 404 }))).toBe(`${UNAVAILABLE} ${FALLBACK}`);
  });

  // The module gate's reply, whose shape `xero-read-refusals.test.ts` checks against the gate itself.
  it.each([["true", true], ["false", false], ["unknown", null]])("shows no message for the reply the gate sends with the Xero module off (connected %s)", async (_name, connected) => {
    xero.connected = connected;
    const answer = vi.fn(() => Response.json({ error: "Not found" }, { status: 404 }));
    await loadGroups(answer);
    await screen.findByText(/Aroha/);
    await waitFor(() => expect(answer).toHaveBeenCalled());
    expect(screen.queryByText(new RegExp(UNAVAILABLE))).not.toBeInTheDocument();
  });

  it("shows no message for a club whose groups loaded, whether or not it has any", async () => {
    await loadGroups(() => Response.json({ groups: [] }));
    await screen.findByText(/Aroha/);
    expect(screen.queryByText(new RegExp(UNAVAILABLE))).not.toBeInTheDocument();

    cleanup();
    await loadGroups(() => Response.json({ groups: [{ id: "g1", name: "Members", contactCount: 3 }] }));
    await waitFor(() => expect(screen.getByLabelText("Xero Contact Group")).toBeInTheDocument());
    expect(screen.queryByText(new RegExp(UNAVAILABLE))).not.toBeInTheDocument();
  });
});
