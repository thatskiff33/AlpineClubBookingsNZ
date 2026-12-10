// @vitest-environment jsdom

/**
 * The Account Mappings section's automatic load runs once per opening (#5203).
 *
 * Before the shared latch, the effect re-fired each time `loading` settled, so
 * a failing read was requested over and over and its error flickered in and
 * out. The Setup panel's contact-group load had the same loop (ALP-591); both
 * now use `useAutoLoadOncePerOpening`.
 */

import * as React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockFetchJson = vi.fn();
vi.mock("../api", () => ({
  fetchJson: (...a: unknown[]) => mockFetchJson(...a),
  postJson: vi.fn(),
}));

// Partial mock: the module also exports the shared view-only reason string the
// admin button components read at render time.
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAdminAreaEditAccess: () => true,
}));

vi.mock("@/components/club-time-provider", () => ({
  useClubTime: () => ({ instantDateTime: () => "a date" }),
}));

// The design-system Select as a native <select>, named by its trigger's label,
// so a save can make a real change first (#5735: an unchanged form cannot save).
vi.mock("@/components/ui/select", () => {
  const SelectTrigger = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  const Select = ({
    value,
    onValueChange,
    children,
  }: {
    value?: string;
    onValueChange?: (value: string) => void;
    children?: React.ReactNode;
  }) => {
    const trigger = React.Children.toArray(children).find(
      (child): child is React.ReactElement<{ "aria-label"?: string }> =>
        React.isValidElement(child) && child.type === SelectTrigger,
    );
    return (
      <select
        aria-label={trigger?.props["aria-label"]}
        value={value}
        onChange={(event) => onValueChange?.(event.target.value)}
      >
        {children}
      </select>
    );
  };
  return {
    Select,
    SelectTrigger,
    SelectContent: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    SelectValue: () => null,
    SelectItem: ({ value, children }: { value: string; children?: React.ReactNode }) => (
      <option value={value}>{children}</option>
    ),
    SelectGroup: ({ children }: { children?: React.ReactNode }) => <optgroup>{children}</optgroup>,
    SelectLabel: ({ children }: { children?: React.ReactNode }) => <option disabled>{children}</option>,
  };
});

import { MappingsPanel } from "../mappings-panel";

const MAPPINGS_URL = "/api/admin/xero/account-mappings";

/** The reference reads the panel makes alongside the account mappings, all succeeding. */
function referenceRead(url: string) {
  if (url.startsWith("/api/admin/xero/chart-of-accounts")) return { accounts: [], cache: null };
  if (url.startsWith("/api/admin/xero/items")) return { items: [], cache: null };
  if (url.startsWith("/api/admin/xero/item-code-mappings")) return { hutFees: {}, entranceFees: {} };
  if (url.startsWith("/api/admin/membership-types")) return { membershipTypes: [] };
  if (url.startsWith("/api/admin/age-tier-settings")) return { settings: [] };
  throw new Error(`unexpected fetch ${url}`);
}

/** Every reference read succeeds except the account mappings themselves. */
function failMappingsRead() {
  mockFetchJson.mockImplementation(async (url: string) => {
    if (url.startsWith(MAPPINGS_URL)) throw new Error("Xero is unreachable");
    return referenceRead(url);
  });
}

function mappingsRequests(): number {
  return mockFetchJson.mock.calls.filter(([url]) => String(url).startsWith(MAPPINGS_URL)).length;
}

function panel(open: boolean, connected = true) {
  return <MappingsPanel connected={connected} open={open} onToggle={() => {}} clubName="Test Club" />;
}

// Let any effect re-run that a settled load would trigger get its chance.
async function settle() {
  for (let i = 0; i < 5; i += 1) await act(async () => {});
}

describe("MappingsPanel — auto-load runs once per opening (#5203)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    failMappingsRead();
  });

  it("a failed load is requested once and stays shown until the admin retries", async () => {
    render(panel(true));

    await screen.findByText("Xero is unreachable");
    await settle();
    expect(mappingsRequests()).toBe(1);
    expect(screen.getByText("Xero is unreachable")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Refresh Xero reference data" }));
    await waitFor(() => expect(mappingsRequests()).toBe(2));
    await screen.findByText("Xero is unreachable");
    await settle();
    // The pressed retry's failure is requested once and shown once.
    expect(mappingsRequests()).toBe(2);
    expect(screen.getAllByText("Xero is unreachable")).toHaveLength(1);
  });

  it("closing and reopening the section loads again after a failed load", async () => {
    const { rerender } = render(panel(true));
    await screen.findByText("Xero is unreachable");
    await settle();
    expect(mappingsRequests()).toBe(1);

    rerender(panel(false));
    await settle();
    expect(mappingsRequests()).toBe(1);
    rerender(panel(true));
    await settle();
    expect(mappingsRequests()).toBe(2);
  });

  it("leaving the step and coming back loads again after a failed load", async () => {
    // The setup wizard renders only the active step, so leaving the Account
    // mapping step unmounts this panel and returning mounts it afresh with
    // `open` unchanged. A fresh mount must get its own automatic load.
    const first = render(panel(true));
    await screen.findByText("Xero is unreachable");
    await settle();
    expect(mappingsRequests()).toBe(1);

    first.unmount();
    await settle();
    expect(mappingsRequests()).toBe(1);

    render(panel(true));
    await screen.findByText("Xero is unreachable");
    await settle();
    expect(mappingsRequests()).toBe(2);
  });

  it("a failed load stays shown when the admin opens editing and cancels it", async () => {
    // Edit Mappings is enabled with nothing loaded. Cancel restores the saved
    // copy, which is still empty; it must not also wipe the load error, because
    // nothing re-asserts it now that the load no longer loops.
    render(panel(true));
    await screen.findByText("Xero is unreachable");
    await settle();

    fireEvent.click(screen.getByRole("button", { name: "Edit Mappings" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await settle();

    expect(screen.getByText("Xero is unreachable")).toBeTruthy();
    expect(mappingsRequests()).toBe(1);
  });

  it("Refresh retries a failed load when the admin has opened editing on nothing", async () => {
    // A refresh pressed while editing keeps the unsaved edits by not reading
    // the saved mappings again (#5753). With nothing loaded there are no edits
    // to keep, and Refresh is the only retry on screen.
    render(panel(true));
    await screen.findByText("Xero is unreachable");
    await settle();

    fireEvent.click(screen.getByRole("button", { name: "Edit Mappings" }));
    mockFetchJson.mockImplementation(async (url: string) =>
      url.startsWith(MAPPINGS_URL) ? { goodwillWriteOffs: { code: "429", itemCode: null } } : referenceRead(url),
    );
    fireEvent.click(screen.getByRole("button", { name: "Refresh Xero reference data" }));

    // The saved mappings are read and shown, and the editor that had nothing in it is closed.
    await screen.findByText("429");
    expect(mappingsRequests()).toBe(2);
    expect(screen.queryByText("Xero is unreachable")).toBeNull();
    expect(screen.getByRole("button", { name: "Edit Mappings" })).toBeTruthy();
  });

  it("disconnecting and reconnecting Xero loads again after a failed load", async () => {
    const { rerender } = render(panel(true));
    await screen.findByText("Xero is unreachable");
    await settle();
    expect(mappingsRequests()).toBe(1);

    rerender(panel(true, false));
    await settle();
    expect(mappingsRequests()).toBe(1);
    rerender(panel(true, true));
    await settle();
    expect(mappingsRequests()).toBe(2);
  });

  it("reopening while a load is still in flight waits for it instead of starting a second request", async () => {
    // The first mappings read hangs until the test rejects it; any later one
    // fails at once. This pins the latch's `busy` guard: without it the reopen
    // would fire a second, concurrent request.
    let rejectFirstRead: (error: Error) => void = () => {};
    const firstRead = new Promise<never>((_resolve, reject) => {
      rejectFirstRead = reject;
    });
    let mappingsReads = 0;
    mockFetchJson.mockImplementation(async (url: string) => {
      if (url.startsWith(MAPPINGS_URL)) {
        mappingsReads += 1;
        if (mappingsReads === 1) return firstRead;
        throw new Error("Xero is unreachable");
      }
      return referenceRead(url);
    });

    const { rerender } = render(panel(true));
    await waitFor(() => expect(mappingsRequests()).toBe(1));

    rerender(panel(false));
    rerender(panel(true));
    await settle();
    expect(mappingsRequests()).toBe(1);

    await act(async () => {
      rejectFirstRead(new Error("Xero is unreachable"));
    });
    await screen.findByText("Xero is unreachable");
    await settle();
    // Once the first read settles the reopened section loads once, not in a loop.
    expect(mappingsRequests()).toBe(2);
  });
});

describe("MappingsPanel — a deleted membership type's item-code cell is never sent back (#5628)", () => {
  const ITEM_CODES_URL = "/api/admin/xero/item-code-mappings";
  const LIVE_CELL = "type-full_WINTER_ADULT";
  // A cell of a type the grid does not show: deleted, or merged into another.
  const GONE_CELL = "type-gone_WINTER_ADULT";
  const storedCells = {
    [LIVE_CELL]: { itemCode: "HUT-FULL" },
    [GONE_CELL]: { itemCode: "HUT-GONE" },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchJson.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url.startsWith(MAPPINGS_URL)) return {};
      // Both the load and the save's answer carry the gone type's cell.
      if (url.startsWith(ITEM_CODES_URL)) return { hutFees: storedCells, entranceFees: {} };
      if (url.startsWith("/api/admin/xero/items")) return { items: [{ code: "JOIN-A", name: "Joining fee" }], cache: null };
      if (url.startsWith("/api/admin/membership-types") && init?.method === undefined) {
        return {
          membershipTypes: [
            { id: "type-full", key: "FULL", name: "Full", isActive: true, bookingBehavior: "MEMBER_RATE", ageGroupsApply: true },
          ],
        };
      }
      return referenceRead(url);
    });
  });

  /** The hut-fee cells of every item-code save the panel sent. */
  function savedHutFeeBodies(): Array<Record<string, unknown>> {
    return mockFetchJson.mock.calls
      .filter(([url, init]) => String(url).startsWith(ITEM_CODES_URL) && init?.method === "PUT")
      .map(([, init]) => JSON.parse(String(init.body)).hutFees);
  }

  async function saveOnce(expectedSaves: number) {
    fireEvent.click(await screen.findByRole("button", { name: "Edit Mappings" }));
    // A real change, so the save is allowed (#5735). Each save's answer carries
    // no joining-fee code, so the next save can set it again.
    fireEvent.change(screen.getByRole("combobox", { name: "Xero item for Adult joining fee" }), {
      target: { value: "JOIN-A" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(savedHutFeeBodies()).toHaveLength(expectedSaves));
    await settle();
  }

  it("leaves the cell out of the first save after loading and out of the next save after a save's answer", async () => {
    render(panel(true));
    await settle();

    await saveOnce(1);
    await saveOnce(2);

    for (const body of savedHutFeeBodies()) {
      expect(body).toEqual({ [LIVE_CELL]: { itemCode: "HUT-FULL" } });
    }
  });
});
