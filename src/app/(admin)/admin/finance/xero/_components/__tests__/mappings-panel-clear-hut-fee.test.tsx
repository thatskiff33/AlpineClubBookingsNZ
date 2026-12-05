// @vitest-environment jsdom

/**
 * Clearing a hut-fee item code on the Xero setup screen deletes it (#5707).
 *
 * The route deletes a stored hut-fee cell only when the save names it with an
 * explicit `null`; a cell the body leaves out is kept. "Not set" drops the cell
 * from the form, so the save used to leave it out, and the stored code came
 * back on reload. The save now names each cleared cell, and "Clear all" names
 * every saved one.
 *
 * The item-code route here is a small stand-in with the real route's body
 * meaning (null deletes, absent is kept), so a reload shows what was stored;
 * the real route and table are proved in
 * `src/lib/__tests__/xero-hut-fee-item-code-clear.realdb.test.ts`.
 */

import * as React from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockFetchJson = vi.fn();
vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchJson: (...a: unknown[]) => mockFetchJson(...a),
  postJson: vi.fn(),
}));

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAdminAreaEditAccess: () => true,
}));

vi.mock("@/components/club-time-provider", () => ({
  useClubTime: () => ({ instantDateTime: () => "a date" }),
}));

// The design-system Select as a native <select>, named by its trigger's label
// so each grid cell can be found by role and name.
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
import type { HutFeeSaveBody } from "../types";

const ITEM_CODE_URL = "/api/admin/xero/item-code-mappings";
const FULL = { id: "type-full", key: "FULL", name: "Full Member", bookingBehavior: "MEMBER_RATE", ageGroupsApply: true, isActive: true };
const ITEMS = [
  { code: "HUT-A", name: "Hut fee A" },
  { code: "HUT-B", name: "Hut fee B" },
];
const WINTER_ADULT = "type-full_WINTER_ADULT";
const SUMMER_ADULT = "type-full_SUMMER_ADULT";


/** The stored hut-fee cells, changed by each save as the real route changes them. */
let stored: Record<string, { itemCode: string }>;

function itemCodePuts(): HutFeeSaveBody[] {
  return mockFetchJson.mock.calls
    .filter(([url, init]) => url === ITEM_CODE_URL && (init as RequestInit | undefined)?.method === "PUT")
    .map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { hutFees: HutFeeSaveBody }).hutFees);
}

function mountPanel() {
  mockFetchJson.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/admin/xero/account-mappings")) return init?.method === "PUT" ? JSON.parse(init.body as string) : {};
    if (url.startsWith("/api/admin/xero/chart-of-accounts")) return { accounts: [], cache: null };
    if (url.startsWith("/api/admin/xero/items")) return { items: ITEMS, cache: null };
    if (url.startsWith(ITEM_CODE_URL)) {
      if (init?.method === "PUT") {
        const { hutFees } = JSON.parse(init.body as string) as { hutFees: HutFeeSaveBody };
        const next = { ...stored };
        for (const [key, value] of Object.entries(hutFees)) {
          if (value === null) delete next[key];
          else next[key] = value;
        }
        stored = next;
      }
      return { hutFees: stored, entranceFees: {} };
    }
    if (url.startsWith("/api/admin/membership-types")) return { membershipTypes: [FULL] };
    if (url.startsWith("/api/admin/age-tier-settings")) return { settings: [{ tier: "ADULT", label: "Adult", sortOrder: 1 }] };
    throw new Error(`unexpected fetch ${url}`);
  });
  return render(<MappingsPanel connected open onToggle={() => {}} clubName="Test Club" />);
}

const cell = (label: string) => screen.getByRole("combobox", { name: `Xero item for Full Member, ${label}, Adult` });

/** The grid's read-only text for the two cells, winter first. */
function shownCells(): string[] {
  // The hut-fee grid is the first table; the joining-fee table follows it.
  const [table] = screen.getAllByRole("table");
  return within(table)
    .getAllByRole("row")
    .slice(1)
    .map((row) => within(row).getAllByRole("cell").at(-1)?.textContent ?? "");
}

async function saveAndReload() {
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  await screen.findByText("Account mappings saved.");
  fireEvent.click(screen.getByRole("button", { name: "Refresh Xero reference data" }));
  await act(async () => {});
  await screen.findByRole("button", { name: "Edit Mappings" });
}

describe("MappingsPanel — clearing a hut-fee item code (#5707)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stored = { [WINTER_ADULT]: { itemCode: "HUT-A" }, [SUMMER_ADULT]: { itemCode: "HUT-B" } };
  });

  it("a cell set to Not set is sent as cleared, and is unset after a reload; the other cell is kept", async () => {
    mountPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Mappings" }));

    fireEvent.change(cell("Winter"), { target: { value: "__none__" } });
    await saveAndReload();

    expect(itemCodePuts()).toEqual([{ [WINTER_ADULT]: null, [SUMMER_ADULT]: { itemCode: "HUT-B" } }]);
    expect(stored).toEqual({ [SUMMER_ADULT]: { itemCode: "HUT-B" } });
    await waitFor(() => expect(shownCells()).toEqual(["Not set", "HUT-B"]));
  });

  it("Clear all sends every saved cell as cleared, and nothing is set after a reload", async () => {
    mountPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Mappings" }));

    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    await saveAndReload();

    expect(itemCodePuts()).toEqual([{ [WINTER_ADULT]: null, [SUMMER_ADULT]: null }]);
    expect(stored).toEqual({});
    await waitFor(() => expect(shownCells()).toEqual(["Not set", "Not set"]));
  });

  it("Clear all also clears a saved cell the grid has no column for", async () => {
    // A Child cell saved before the club stopped using that age tier.
    const hidden = "type-full_WINTER_CHILD";
    stored = { ...stored, [hidden]: { itemCode: "HUT-B" } };
    mountPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Mappings" }));
    const notice = "Saving will also remove 1 stored item code this grid has no column for.";
    expect(screen.queryByText(notice)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    // The officer cannot see that cell, so the form says the save removes it.
    expect(screen.getByText(notice)).toBeTruthy();
    await saveAndReload();

    expect(screen.queryByText(notice)).toBeNull();
    expect(itemCodePuts()).toEqual([{ [WINTER_ADULT]: null, [SUMMER_ADULT]: null, [hidden]: null }]);
    expect(stored).toEqual({});
  });

  it("Copy first item to all keeps a saved cell the grid has no column for", async () => {
    // A Child cell saved before the club stopped using that age tier.
    const hidden = "type-full_WINTER_CHILD";
    stored = { ...stored, [hidden]: { itemCode: "HUT-B" } };
    mountPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Mappings" }));

    fireEvent.click(screen.getByRole("button", { name: "Copy first item to all" }));
    await saveAndReload();

    expect(itemCodePuts()).toEqual([
      { [WINTER_ADULT]: { itemCode: "HUT-A" }, [SUMMER_ADULT]: { itemCode: "HUT-A" }, [hidden]: { itemCode: "HUT-B" } },
    ]);
    expect(stored[hidden]).toEqual({ itemCode: "HUT-B" });
  });

  it("a save with no cell cleared names no cell as cleared", async () => {
    mountPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Mappings" }));

    fireEvent.change(cell("Summer"), { target: { value: "HUT-A" } });
    await saveAndReload();

    expect(itemCodePuts()).toEqual([{ [WINTER_ADULT]: { itemCode: "HUT-A" }, [SUMMER_ADULT]: { itemCode: "HUT-A" } }]);
    await waitFor(() => expect(shownCells()).toEqual(["HUT-A", "HUT-A"]));
  });
});
