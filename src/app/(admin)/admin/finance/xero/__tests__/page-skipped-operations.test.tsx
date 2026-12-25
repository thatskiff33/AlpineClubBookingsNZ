// @vitest-environment jsdom

/** ALP-1119: what Retry Active Failed left unqueued is listed under its message, until the next action. */

import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetchJson: vi.fn(), postJson: vi.fn() }));

vi.mock("../_components/api", () => ({ fetchJson: mocks.fetchJson, postJson: mocks.postJson }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/xero",
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/club-identity-provider", () => ({ useClubIdentity: () => ({ name: "Test Club" }) }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access");
  return { ...actual, useAdminAreaEditAccess: () => true };
});
vi.mock("../_components/webhook-health-panel", () => ({ WebhookHealthPanel: () => null }));

// Only the operations panel is under test; the two syncs only say that one started, and the rest stay quiet.
vi.mock("../_components/panels", async () => {
  const link = (await vi.importActual("../_components/go-to-xero-button")) as typeof import("../_components/go-to-xero-button");
  const operations = (await vi.importActual("../_components/operations-panel")) as typeof import("../_components/operations-panel");
  const stub = () => null;
  const sync = (name: string) =>
    function SyncStub({ setSyncing }: { setSyncing: (sync: string | null) => void }) {
      return <button onClick={() => setSyncing(name)}>Start {name}</button>;
    };
  return {
    GoToXeroButton: link.GoToXeroButton,
    xeroLinkState: link.xeroLinkState,
    OperationsPanel: operations.OperationsPanel,
    ConnectionStatusPanel: stub,
    XeroTaxOverridePauseCard: stub,
    ContactSyncPanel: sync("contacts"),
    ErasedMemberContactsPanel: stub,
    HealthAndDiagnosticsPanels: stub,
    InboundEventsPanel: stub,
    MembershipSyncPanel: sync("memberships"),
    MissingContactsPanel: stub,
    SyncResultsPanel: stub,
    StripePostingsCard: stub,
    TaxCategoryMappingCard: stub,
    UsagePanel: stub,
  };
});

import XeroPage from "../page";

const SKIPPED_ID = "operation-whose-id-is-shown-whole";
const REASON = "A larger Xero invoice for this booking change was already sent.";

beforeEach(() => {
  mocks.fetchJson.mockReset().mockResolvedValue({ data: [], total: 0, hiddenFailedCount: 0 });
  mocks.postJson.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) =>
      String(input).startsWith("/api/admin/xero/status")
        ? { ok: true, json: async () => ({ connected: true, needsReentry: false, tenantId: "tenant-1", tokenExpiresAt: null }) }
        : { ok: false, json: async () => ({}) },
    ),
  );
});
afterEach(() => vi.unstubAllGlobals());

const press = async (name: string) => {
  await waitFor(() => expect(screen.getByRole("button", { name })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name }));
};
async function retryAll() {
  mocks.postJson.mockResolvedValueOnce({ message: "Queued 1 active failed Xero operation for background retry.", skippedOperations: [{ id: SKIPPED_ID, reason: REASON }] });
  render(<XeroPage />);
  await press("Retry Active Failed");
  return within((await screen.findByText(/^Queued 1 active failed/)).closest('[role]') as HTMLElement);
}

it("MUTATION: lists each skipped operation, by its whole id and reason, in the message", async () => {
  const message = await retryAll();
  expect(message.getByText(SKIPPED_ID)).toBeInTheDocument();
  expect(message.getByRole("listitem")).toHaveTextContent(`${SKIPPED_ID}: ${REASON}`);
});

it.each(["Refresh", "Reset stale running", "Dismiss", "Start contacts", "Start memberships"])("MUTATION: the next action (%s) clears the list", async (action) => {
  await retryAll();
  mocks.postJson.mockResolvedValueOnce({ message: "Done." });
  await press(action);
  // The list must not come back under the next action's own message.
  if (action === "Reset stale running") expect(await screen.findByText("Done.")).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByText(SKIPPED_ID)).toBeNull());
});

it("shows the message alone where nothing had failed, as the answer then holds no list", async () => {
  mocks.postJson.mockResolvedValueOnce({ message: "No active failed Xero operations could be queued for retry." });
  render(<XeroPage />);
  await press("Retry Active Failed");
  expect(await screen.findByText(/^No active failed/)).toBeInTheDocument();
  expect(screen.queryByText("Not queued:")).toBeNull();
});
