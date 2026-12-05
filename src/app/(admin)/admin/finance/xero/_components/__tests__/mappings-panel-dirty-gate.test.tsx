// @vitest-environment jsdom

/**
 * The Account Mappings section's Save is dirty-gated (#5735).
 *
 * Save Changes used to be enabled the moment the officer pressed Edit, so a
 * save with nothing changed sent both routes, and each wrote an audit row
 * saying the mappings were updated. The section rule (docs/ARCHITECTURE.md,
 * "Admin/member layer") is that Save waits for a change; this panel also
 * sends only the route whose part changed.
 */

import * as React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

// The design-system Select as a native <select>, named by its trigger's label.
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

const ACCOUNTS_URL = "/api/admin/xero/account-mappings";
const ITEM_CODE_URL = "/api/admin/xero/item-code-mappings";
const CHART = [
  { code: "200", name: "Sales", type: "REVENUE", class: "REVENUE" },
  { code: "429", name: "General Expenses", type: "OVERHEADS", class: "EXPENSE" },
];
const ITEMS = [
  { code: "HUT-A", name: "Hut fee A" },
  { code: "HUT-B", name: "Hut fee B" },
];
const FULL = { id: "type-full", key: "FULL", name: "Full Member", bookingBehavior: "MEMBER_RATE", ageGroupsApply: true, isActive: true };

/** What the routes hold; each save answers with what it was sent, as the real routes do. */
let storedAccounts: Record<string, { code: string | null; itemCode: string | null }>;
let storedHutFees: Record<string, { itemCode: string }>;
let storedJoiningFees: Record<string, { itemCode: string | null }>;
/** When set, the next PUT to this URL is rejected once. */
let rejectNextPut: string | null;

function mountPanel() {
  mockFetchJson.mockImplementation(async (url: string, init?: RequestInit) => {
    const isPut = init?.method === "PUT";
    if (isPut && url === rejectNextPut) {
      rejectNextPut = null;
      throw new Error("Xero is unreachable");
    }
    if (url.startsWith(ACCOUNTS_URL)) {
      if (isPut) storedAccounts = JSON.parse(init.body as string);
      return storedAccounts;
    }
    if (url.startsWith(ITEM_CODE_URL)) {
      if (isPut) {
        const body = JSON.parse(init.body as string) as {
          hutFees: Record<string, { itemCode: string } | null>;
          entranceFees: Record<string, { itemCode: string | null }>;
        };
        const next = { ...storedHutFees };
        for (const [key, value] of Object.entries(body.hutFees)) {
          if (value === null) delete next[key];
          else next[key] = value;
        }
        storedHutFees = next;
        storedJoiningFees = body.entranceFees;
      }
      return { hutFees: storedHutFees, entranceFees: storedJoiningFees };
    }
    if (url.startsWith("/api/admin/xero/chart-of-accounts")) return { accounts: CHART, cache: null };
    if (url.startsWith("/api/admin/xero/items")) return { items: ITEMS, cache: null };
    if (url.startsWith("/api/admin/membership-types")) return { membershipTypes: [FULL] };
    if (url.startsWith("/api/admin/age-tier-settings")) return { settings: [{ tier: "ADULT", label: "Adult", sortOrder: 1 }] };
    throw new Error(`unexpected fetch ${url}`);
  });
  return render(<MappingsPanel connected open onToggle={() => {}} clubName="Test Club" />);
}

function puts(url: string): number {
  return mockFetchJson.mock.calls.filter(([u, init]) => u === url && (init as RequestInit | undefined)?.method === "PUT").length;
}

const saveButton = () => screen.getByRole("button", { name: "Save Changes" }) as HTMLButtonElement;
const hutFeeCell = (season: "Winter" | "Summer") =>
  screen.getByRole("combobox", { name: `Xero item for Full Member, ${season}, Adult` });
const joiningFee = () => screen.getByRole("combobox", { name: "Xero item for Adult joining fee" });

/** The account picker on the mapping row with this label. */
function accountPicker(label: string): HTMLSelectElement {
  const row = screen.getByText(label).closest("div.grid");
  if (!row) throw new Error(`no mapping row for ${label}`);
  return within(row as HTMLElement).getByRole("combobox");
}

async function startEditing() {
  mountPanel();
  fireEvent.click(await screen.findByRole("button", { name: "Edit Mappings" }));
}

describe("MappingsPanel — Save Changes waits for a change (#5735)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storedAccounts = {
      goodwillWriteOffs: { code: null, itemCode: null },
      hutFeeRefundItem: { code: null, itemCode: null },
    };
    storedHutFees = { "type-full_WINTER_ADULT": { itemCode: "HUT-A" }, "type-full_SUMMER_ADULT": { itemCode: "HUT-B" } };
    storedJoiningFees = {};
    rejectNextPut = null;
  });

  it("an unchanged form cannot save, and pressing Save sends nothing", async () => {
    await startEditing();

    expect(saveButton().disabled).toBe(true);
    fireEvent.click(saveButton());
    expect(puts(ACCOUNTS_URL)).toBe(0);
    expect(puts(ITEM_CODE_URL)).toBe(0);
  });

  it.each([
    ["an account code", () => fireEvent.change(accountPicker("Goodwill & Write-Offs"), { target: { value: "429" } })],
    ["a credit-note item code", () =>
      fireEvent.change(screen.getAllByRole("combobox").find((select) => select.getAttribute("aria-label")?.endsWith(" item"))!, {
        target: { value: "HUT-A" },
      })],
    ["a joining-fee item code", () => fireEvent.change(joiningFee(), { target: { value: "HUT-A" } })],
    ["Clear all", () => fireEvent.click(screen.getByRole("button", { name: "Clear all" }))],
    ["Copy first item to all", () => fireEvent.click(screen.getByRole("button", { name: "Copy first item to all" }))],
    ["one cleared hut-fee cell", () => fireEvent.change(hutFeeCell("Winter"), { target: { value: "__none__" } })],
  ])("%s enables Save", async (_change, makeChange) => {
    await startEditing();
    makeChange();
    expect(saveButton().disabled).toBe(false);
  });

  it("setting a value back to what was saved disables Save again", async () => {
    await startEditing();

    fireEvent.change(hutFeeCell("Summer"), { target: { value: "HUT-A" } });
    expect(saveButton().disabled).toBe(false);
    fireEvent.change(hutFeeCell("Summer"), { target: { value: "HUT-B" } });
    expect(saveButton().disabled).toBe(true);

    fireEvent.change(joiningFee(), { target: { value: "HUT-A" } });
    expect(saveButton().disabled).toBe(false);
    // "Not set" on a joining fee that was never stored is the same as unset.
    fireEvent.change(joiningFee(), { target: { value: "__none__" } });
    expect(saveButton().disabled).toBe(true);
  });

  it("an account-only change sends only the account mappings", async () => {
    await startEditing();

    fireEvent.change(accountPicker("Goodwill & Write-Offs"), { target: { value: "429" } });
    fireEvent.click(saveButton());
    await screen.findByText("Account mappings saved.");

    expect(puts(ACCOUNTS_URL)).toBe(1);
    expect(puts(ITEM_CODE_URL)).toBe(0);
    expect(storedAccounts.goodwillWriteOffs.code).toBe("429");
  });

  it("a cleared hut-fee cell sends only the item codes", async () => {
    await startEditing();

    fireEvent.change(hutFeeCell("Winter"), { target: { value: "__none__" } });
    fireEvent.click(saveButton());
    await screen.findByText("Account mappings saved.");

    expect(puts(ACCOUNTS_URL)).toBe(0);
    expect(puts(ITEM_CODE_URL)).toBe(1);
    expect(storedHutFees).toEqual({ "type-full_SUMMER_ADULT": { itemCode: "HUT-B" } });
  });

  it("after a rejected save the form is still dirty, and a retry sends again", async () => {
    await startEditing();
    fireEvent.change(joiningFee(), { target: { value: "HUT-A" } });
    rejectNextPut = ITEM_CODE_URL;

    fireEvent.click(saveButton());
    await screen.findByText("Xero is unreachable");
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    expect(puts(ITEM_CODE_URL)).toBe(1);

    fireEvent.click(saveButton());
    await screen.findByText("Account mappings saved.");
    expect(puts(ITEM_CODE_URL)).toBe(2);
    expect(storedJoiningFees).toEqual({ ADULT: { itemCode: "HUT-A" } });
  });

  it("when one part saves and the other is rejected, a retry resends only the rejected part", async () => {
    await startEditing();
    fireEvent.change(accountPicker("Goodwill & Write-Offs"), { target: { value: "429" } });
    fireEvent.change(joiningFee(), { target: { value: "HUT-A" } });
    rejectNextPut = ITEM_CODE_URL;

    fireEvent.click(saveButton());
    await screen.findByText("Xero is unreachable");
    await waitFor(() => expect(saveButton().disabled).toBe(false));

    fireEvent.click(saveButton());
    await screen.findByText("Account mappings saved.");
    expect(puts(ACCOUNTS_URL)).toBe(1);
    expect(puts(ITEM_CODE_URL)).toBe(2);
  });

  it("Cancel returns the form to unchanged, so editing again cannot save", async () => {
    await startEditing();
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    expect(saveButton().disabled).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit Mappings" }));
    expect(saveButton().disabled).toBe(true);
  });
});
