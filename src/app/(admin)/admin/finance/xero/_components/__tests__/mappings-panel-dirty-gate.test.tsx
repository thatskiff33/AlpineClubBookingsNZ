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

// The real Button, except that one test lets a click through a disabled Save:
// a disabled button never calls its handler, so the handler's own guard would
// otherwise never run.
const buttonMock = vi.hoisted(() => ({ ignoreDisabled: false }));
vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/components/ui/button");
  return {
    ...actual,
    Button: ({ disabled, ...props }: React.ComponentProps<typeof actual.Button>) => (
      <actual.Button {...props} disabled={buttonMock.ignoreDisabled ? false : disabled} />
    ),
  };
});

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
      (child): child is React.ReactElement<{ "aria-label"?: string; "aria-describedby"?: string }> =>
        React.isValidElement(child) && child.type === SelectTrigger,
    );
    return (
      <select
        aria-label={trigger?.props["aria-label"]}
        aria-describedby={trigger?.props["aria-describedby"]}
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

import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { XeroRequestError } from "../api";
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
/** What Xero lists; a test changes them to stand for a change made in Xero. */
let xeroChart: typeof CHART;
let xeroItems: typeof ITEMS;
/** When set, the next PUT to this URL is rejected once, with `rejection`. */
let rejectNextPut: string | null;
let rejection: Error;
/** When set, the next forced read of the Xero accounts is rejected once, with this. */
let rejectNextRefresh: Error | null;
/** What the screen says when the account route saved and the item-code route then failed. */
const itemCodesNotSaved = (reason: string) =>
  `The account mappings and credit-note items were saved, but the hut-fee and joining-fee items were not. ${reason}`;
/** A refused reply as `fetchJson` throws it: the status, and the route's sentence as its body's `error`. */
const refused = (status: number, sentence: string, extra: Record<string, unknown> = {}) =>
  new XeroRequestError(sentence, status, { error: sentence, ...extra });
/** A plain permission refusal: the guard's bare word. */
const forbidden = () => refused(403, "Forbidden");

function mountPanel() {
  mockFetchJson.mockImplementation(async (url: string, init?: RequestInit) => {
    const isPut = init?.method === "PUT";
    if (isPut && url === rejectNextPut) {
      rejectNextPut = null;
      throw rejection;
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
    if (url.startsWith("/api/admin/xero/chart-of-accounts")) {
      if (url.endsWith("?refresh=1") && rejectNextRefresh) {
        const refusal = rejectNextRefresh;
        rejectNextRefresh = null;
        throw refusal;
      }
      return { accounts: xeroChart, cache: null };
    }
    if (url.startsWith("/api/admin/xero/items")) return { items: xeroItems, cache: null };
    if (url.startsWith("/api/admin/membership-types")) return { membershipTypes: [FULL] };
    if (url.startsWith("/api/admin/age-tier-settings")) return { settings: [{ tier: "ADULT", label: "Adult", sortOrder: 1 }] };
    throw new Error(`unexpected fetch ${url}`);
  });
  return render(<MappingsPanel connected open onToggle={() => {}} clubName="Test Club" />);
}

function puts(url: string): number {
  return mockFetchJson.mock.calls.filter(([u, init]) => u === url && (init as RequestInit | undefined)?.method === "PUT").length;
}

/** How many times the saved values at this URL were read. */
function reads(url: string): number {
  return mockFetchJson.mock.calls.filter(([u, init]) => u === url && (init as RequestInit | undefined)?.method !== "PUT").length;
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
    xeroChart = CHART;
    xeroItems = ITEMS;
    rejectNextPut = null;
    rejection = new Error("Xero is unreachable");
    rejectNextRefresh = null;
    buttonMock.ignoreDisabled = false;
  });

  it("an unchanged form cannot save, and pressing Save sends nothing", async () => {
    await startEditing();

    expect(saveButton().disabled).toBe(true);
    fireEvent.click(saveButton());
    expect(puts(ACCOUNTS_URL)).toBe(0);
    expect(puts(ITEM_CODE_URL)).toBe(0);
  });

  it("the save itself refuses an unchanged form, when a click gets past the disabled button", async () => {
    buttonMock.ignoreDisabled = true;
    await startEditing();
    expect(saveButton().disabled).toBe(false);

    fireEvent.click(saveButton());
    await act(async () => {});

    // No request, no "saved" message, and the editor is still open.
    expect(puts(ACCOUNTS_URL)).toBe(0);
    expect(puts(ITEM_CODE_URL)).toBe(0);
    expect(screen.queryByText("Account mappings saved.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit Mappings" })).toBeNull();
    expect(saveButton()).toBeTruthy();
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

  it("when the accounts save and the item codes are rejected, the message says which half saved and a retry resends only the item codes", async () => {
    await startEditing();
    fireEvent.change(accountPicker("Goodwill & Write-Offs"), { target: { value: "429" } });
    fireEvent.change(joiningFee(), { target: { value: "HUT-A" } });
    rejectNextPut = ITEM_CODE_URL;

    fireEvent.click(saveButton());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(itemCodesNotSaved("Xero is unreachable"));
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    expect(storedAccounts.goodwillWriteOffs.code).toBe("429");

    fireEvent.click(saveButton());
    await screen.findByText("Account mappings saved.");
    expect(puts(ACCOUNTS_URL)).toBe(1);
    expect(puts(ITEM_CODE_URL)).toBe(2);
  });

  it("when the accounts are rejected and item codes also changed, nothing is saved and a retry sends both", async () => {
    await startEditing();
    fireEvent.change(accountPicker("Goodwill & Write-Offs"), { target: { value: "429" } });
    fireEvent.change(joiningFee(), { target: { value: "HUT-A" } });
    rejectNextPut = ACCOUNTS_URL;

    fireEvent.click(saveButton());
    // The plain reason: no half saved, so the message claims none.
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Xero is unreachable");
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    // The item-code route was never reached, and both edits are still on the form.
    expect(puts(ACCOUNTS_URL)).toBe(1);
    expect(puts(ITEM_CODE_URL)).toBe(0);
    expect(storedAccounts.goodwillWriteOffs.code).toBeNull();
    expect(storedJoiningFees).toEqual({});
    expect(accountPicker("Goodwill & Write-Offs").value).toBe("429");
    expect((joiningFee() as HTMLSelectElement).value).toBe("HUT-A");

    fireEvent.click(saveButton());
    await screen.findByText("Account mappings saved.");
    expect(puts(ACCOUNTS_URL)).toBe(2);
    expect(puts(ITEM_CODE_URL)).toBe(1);
    expect(storedAccounts.goodwillWriteOffs.code).toBe("429");
    expect(storedJoiningFees).toEqual({ ADULT: { itemCode: "HUT-A" } });
  });

  // The shared refusal opens "This change was not saved", which would
  // contradict the half that did save, so this case has its own reason.
  it("a 403 from the item-code route after the account save says that half was saved and the rest refused for permission", async () => {
    await startEditing();
    fireEvent.change(accountPicker("Goodwill & Write-Offs"), { target: { value: "429" } });
    fireEvent.change(joiningFee(), { target: { value: "HUT-A" } });
    rejectNextPut = ITEM_CODE_URL;
    rejection = forbidden();

    fireEvent.click(saveButton());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      itemCodesNotSaved(
        "Your admin role does not have permission to save those items. Refresh the page to see the latest permissions.",
      ),
    );
    expect(alert.textContent).not.toContain("This change was not saved");
    expect(storedAccounts.goodwillWriteOffs.code).toBe("429");
    expect(storedJoiningFees).toEqual({});
    // Only the refused half is still to save: a retry sends the item codes alone.
    expect(saveButton().disabled).toBe(false);
  });

  it("a 403 from the account route shows the shared refusal, keeps the editor open and leaves Save enabled", async () => {
    await startEditing();
    fireEvent.change(accountPicker("Goodwill & Write-Offs"), { target: { value: "429" } });
    rejectNextPut = ACCOUNTS_URL;
    rejection = forbidden();

    fireEvent.click(saveButton());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(ADMIN_FORBIDDEN_SAVE_REASON);
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    expect(accountPicker("Goodwill & Write-Offs").value).toBe("429");
    expect(screen.queryByRole("button", { name: "Edit Mappings" })).toBeNull();
  });

  it("a 403 from the item-code route shows the shared refusal, keeps the editor open and leaves Save enabled", async () => {
    await startEditing();
    fireEvent.change(joiningFee(), { target: { value: "HUT-A" } });
    rejectNextPut = ITEM_CODE_URL;
    rejection = forbidden();

    fireEvent.click(saveButton());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(ADMIN_FORBIDDEN_SAVE_REASON);
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    expect((joiningFee() as HTMLSelectElement).value).toBe("HUT-A");
    expect(screen.queryByRole("button", { name: "Edit Mappings" })).toBeNull();
  });

  // The refusal is read by the shared rule from the reply's status and body
  // (`saveRefusalFromBody`), never from its wording (#5752).
  it("a worded 403 keeps its own sentence, alone and as the reason after the account save", async () => {
    await startEditing();
    fireEvent.change(accountPicker("Goodwill & Write-Offs"), { target: { value: "429" } });
    fireEvent.change(joiningFee(), { target: { value: "HUT-A" } });
    rejectNextPut = ACCOUNTS_URL;
    rejection = refused(403, "Two-factor verification required");

    fireEvent.click(saveButton());
    expect((await screen.findByRole("alert")).textContent).toBe("Two-factor verification required");
    await waitFor(() => expect(saveButton().disabled).toBe(false));

    rejectNextPut = ITEM_CODE_URL;
    fireEvent.click(saveButton());
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(itemCodesNotSaved("Two-factor verification required")),
    );
  });

  it("a refusal that only mentions 403 or forbidden is shown as written, not as a permission refusal", async () => {
    const sentence = "Account 403 is forbidden for this mapping. No account mapping was saved.";
    await startEditing();
    fireEvent.change(accountPicker("Goodwill & Write-Offs"), { target: { value: "429" } });
    rejectNextPut = ACCOUNTS_URL;
    rejection = refused(400, sentence);

    fireEvent.click(saveButton());
    expect((await screen.findByRole("alert")).textContent).toBe(sentence);
  });

  it("the account route's worded 503 keeps its sentence, at the top and on the row it names", async () => {
    const sentence = "Xero could not be asked about that account just now. No account mapping was saved. Try again shortly.";
    await startEditing();
    fireEvent.change(accountPicker("Goodwill & Write-Offs"), { target: { value: "429" } });
    rejectNextPut = ACCOUNTS_URL;
    rejection = refused(503, sentence, { key: "goodwillWriteOffs" });

    fireEvent.click(saveButton());
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
    for (const alert of screen.getAllByRole("alert")) expect(alert.textContent).toBe(sentence);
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

describe("MappingsPanel — Refresh Xero reference data (#5752, #5753)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storedAccounts = {
      goodwillWriteOffs: { code: null, itemCode: null },
      hutFeeRefundItem: { code: null, itemCode: null },
    };
    storedHutFees = { "type-full_WINTER_ADULT": { itemCode: "HUT-A" } };
    storedJoiningFees = {};
    xeroChart = CHART;
    xeroItems = ITEMS;
    rejectNextPut = null;
    rejectNextRefresh = null;
    buttonMock.ignoreDisabled = false;
  });

  /** The URLs requested for the cached Xero reference data, in order. */
  const referenceReads = () =>
    mockFetchJson.mock.calls
      .map(([url]) => String(url))
      .filter((url) => /\/(chart-of-accounts|items)(\?|$)/.test(url));
  const FRESH_READS = ["/api/admin/xero/chart-of-accounts?refresh=1", "/api/admin/xero/items?refresh=1"];
  const refreshButton = () => screen.getByRole("button", { name: /^Refresh/ }) as HTMLButtonElement;
  const creditItemPicker = () => screen.getByRole("combobox", { name: "Hut Fee Refund Item item" }) as HTMLSelectElement;
  const optionValues = (select: HTMLElement) => within(select).getAllByRole("option").map((option) => (option as HTMLOptionElement).value);

  /** Presses Refresh in the open editor and waits for Xero's fresh lists to arrive. */
  async function refreshWhileEditing() {
    const before = referenceReads().length;
    fireEvent.click(refreshButton());
    await waitFor(() => expect(referenceReads().slice(before)).toEqual(FRESH_READS));
    await waitFor(() => expect(refreshButton().disabled).toBe(false));
  }

  const ACCOUNT_NOT_LISTED = /This code is not an active account in the connected Xero organisation/;
  const ITEM_NOT_LISTED = /This code is not in the list of items read from the connected Xero organisation/;
  const CELL_ITEM_NOT_LISTED = "Not in the Xero item list. Choose another item, or refresh.";
  /** The text of the notices a picker names with `aria-describedby`, in order. */
  const describedBy = (select: HTMLElement) =>
    (select.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent ?? `missing #${id}`);
  /** The permanently mounted live region an edit-mode refresh announces through. */
  const refreshStatus = () => document.querySelector('[role="status"].sr-only') as HTMLElement;
  const NEWLY_NOT_LISTED = "Some codes chosen here are not in the refreshed Xero lists. Each is marked beside its field.";

  it("asks Xero for fresh accounts and items, which the opening load does not", async () => {
    mountPanel();
    const refresh = await screen.findByRole("button", { name: "Refresh Xero reference data" });
    expect(referenceReads()).toEqual(["/api/admin/xero/chart-of-accounts", "/api/admin/xero/items"]);

    fireEvent.click(refresh);
    await waitFor(() => expect(referenceReads().slice(2)).toEqual(FRESH_READS));
    await screen.findByRole("button", { name: "Edit Mappings" });
  });

  it("pressed with the editor closed, shows the values saved since the form was loaded", async () => {
    mountPanel();
    const refresh = await screen.findByRole("button", { name: "Refresh Xero reference data" });
    expect(screen.queryByText("429 - General Expenses")).toBeNull();

    // Saved from another tab since this form loaded.
    storedAccounts = { ...storedAccounts, goodwillWriteOffs: { code: "429", itemCode: null } };
    storedJoiningFees = { ADULT: { itemCode: "HUT-B" } };
    fireEvent.click(refresh);

    await screen.findByText("429 - General Expenses");
    // They are the saved values, not edits: the editor opens on them with nothing to save.
    fireEvent.click(screen.getByRole("button", { name: "Edit Mappings" }));
    expect(accountPicker("Goodwill & Write-Offs").value).toBe("429");
    expect((joiningFee() as HTMLSelectElement).value).toBe("HUT-B");
    expect(saveButton().disabled).toBe(true);
  });

  it("pressed while editing, keeps every unsaved edit and the open editor, and Save then sends them", async () => {
    await startEditing();
    fireEvent.change(accountPicker("Goodwill & Write-Offs"), { target: { value: "429" } });
    fireEvent.change(hutFeeCell("Winter"), { target: { value: "HUT-B" } });
    fireEvent.change(joiningFee(), { target: { value: "HUT-A" } });
    const savedReads = [reads(ACCOUNTS_URL), reads(ITEM_CODE_URL)];

    // An item added in Xero since the form was loaded.
    xeroItems = [...ITEMS, { code: "HUT-C", name: "Hut fee C" }];
    await refreshWhileEditing();

    // The lists are Xero's fresh ones; the saved mappings were not read again.
    expect(optionValues(joiningFee())).toContain("HUT-C");
    expect([reads(ACCOUNTS_URL), reads(ITEM_CODE_URL)]).toEqual(savedReads);
    expect(accountPicker("Goodwill & Write-Offs").value).toBe("429");
    expect((hutFeeCell("Winter") as HTMLSelectElement).value).toBe("HUT-B");
    expect((joiningFee() as HTMLSelectElement).value).toBe("HUT-A");
    expect(saveButton().disabled).toBe(false);

    fireEvent.click(saveButton());
    await screen.findByText("Account mappings saved.");
    expect(puts(ACCOUNTS_URL)).toBe(1);
    expect(puts(ITEM_CODE_URL)).toBe(1);
    expect(storedAccounts.goodwillWriteOffs.code).toBe("429");
    expect(storedHutFees).toEqual({ "type-full_WINTER_ADULT": { itemCode: "HUT-B" } });
    expect(storedJoiningFees).toEqual({ ADULT: { itemCode: "HUT-A" } });
  });

  // The saved copy the edits are compared with is not re-read either, so a
  // refresh cannot turn an untouched part into a change to send.
  it("pressed while editing, leaves an untouched part untouched: Save sends only the part the officer changed", async () => {
    await startEditing();
    fireEvent.change(joiningFee(), { target: { value: "HUT-A" } });

    // Another officer saves an account mapping while this editor is open.
    storedAccounts = { ...storedAccounts, goodwillWriteOffs: { code: "429", itemCode: null } };
    await refreshWhileEditing();
    expect(accountPicker("Goodwill & Write-Offs").value).toBe("__none__");

    fireEvent.click(saveButton());
    await screen.findByText("Account mappings saved.");
    expect(puts(ACCOUNTS_URL)).toBe(0);
    expect(puts(ITEM_CODE_URL)).toBe(1);
    expect(storedAccounts.goodwillWriteOffs.code).toBe("429");
    expect(storedJoiningFees).toEqual({ ADULT: { itemCode: "HUT-A" } });
  });

  it("with an unchanged form open, leaves Save off", async () => {
    await startEditing();
    await refreshWhileEditing();
    expect(saveButton().disabled).toBe(true);
  });

  it("Cancel after a refresh while editing still restores the last saved values", async () => {
    await startEditing();
    fireEvent.change(hutFeeCell("Winter"), { target: { value: "HUT-B" } });
    await refreshWhileEditing();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit Mappings" }));
    expect((hutFeeCell("Winter") as HTMLSelectElement).value).toBe("HUT-A");
    expect(saveButton().disabled).toBe(true);
  });

  it("a code the officer picked that Xero no longer lists stays picked, and its own field says so", async () => {
    await startEditing();
    fireEvent.change(accountPicker("Goodwill & Write-Offs"), { target: { value: "429" } });
    fireEvent.change(creditItemPicker(), { target: { value: "HUT-B" } });
    fireEvent.change(hutFeeCell("Summer"), { target: { value: "HUT-B" } });
    fireEvent.change(joiningFee(), { target: { value: "HUT-B" } });
    expect(screen.queryByText(ACCOUNT_NOT_LISTED)).toBeNull();
    expect(screen.queryByText(ITEM_NOT_LISTED)).toBeNull();
    expect(screen.queryByText(CELL_ITEM_NOT_LISTED)).toBeNull();

    // Account 429 is archived and item HUT-B deleted in Xero before the refresh.
    xeroChart = CHART.filter((account) => account.code !== "429");
    xeroItems = ITEMS.filter((item) => item.code !== "HUT-B");
    await refreshWhileEditing();

    // Each choice is still the field's value, with the notice in its own row or cell.
    const accountRow = accountPicker("Goodwill & Write-Offs").closest("div.grid") as HTMLElement;
    expect(accountPicker("Goodwill & Write-Offs").value).toBe("429");
    expect(within(accountRow).getByText(ACCOUNT_NOT_LISTED)).toBeTruthy();
    const creditItemRow = creditItemPicker().closest("div.grid") as HTMLElement;
    expect(creditItemPicker().value).toBe("HUT-B");
    expect(within(creditItemRow).getByText(ITEM_NOT_LISTED)).toBeTruthy();
    for (const cell of [hutFeeCell("Summer"), joiningFee()] as HTMLSelectElement[]) {
      expect(cell.value).toBe("HUT-B");
      expect(within(cell.closest("td") as HTMLElement).getByText(CELL_ITEM_NOT_LISTED)).toBeTruthy();
    }
    // Nothing else is flagged: the winter cell's HUT-A is still an item in Xero.
    expect(screen.getAllByText(ACCOUNT_NOT_LISTED)).toHaveLength(1);
    expect(screen.getAllByText(ITEM_NOT_LISTED)).toHaveLength(1);
    expect(screen.getAllByText(CELL_ITEM_NOT_LISTED)).toHaveLength(2);
    expect((hutFeeCell("Winter") as HTMLSelectElement).value).toBe("HUT-A");
    expect(saveButton().disabled).toBe(false);

    // Choosing an item Xero lists clears that field's notice.
    fireEvent.change(joiningFee(), { target: { value: "HUT-A" } });
    expect(screen.getAllByText(CELL_ITEM_NOT_LISTED)).toHaveLength(1);
  });

  it("a saved item code Xero does not list is flagged with the editor closed, and an empty item list flags nothing", async () => {
    storedHutFees = { "type-full_WINTER_ADULT": { itemCode: "HUT-OLD" } };
    mountPanel();
    const refresh = await screen.findByRole("button", { name: "Refresh Xero reference data" });
    const cell = screen.getByText("HUT-OLD").closest("td") as HTMLElement;
    expect(within(cell).getByText(CELL_ITEM_NOT_LISTED)).toBeTruthy();

    // No list (Xero not connected, or nothing read yet) is not evidence a code is gone.
    xeroItems = [];
    fireEvent.click(refresh);
    await waitFor(() => expect(referenceReads().slice(2)).toEqual(FRESH_READS));
    await screen.findByRole("button", { name: "Edit Mappings" });
    expect(screen.getByText("HUT-OLD")).toBeTruthy();
    expect(screen.queryByText(CELL_ITEM_NOT_LISTED)).toBeNull();
  });

  it("a refresh that fails while editing says why and keeps the edits and the open editor", async () => {
    await startEditing();
    fireEvent.change(joiningFee(), { target: { value: "HUT-A" } });
    rejectNextRefresh = new Error("Failed to fetch Xero accounts");

    fireEvent.click(refreshButton());
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The Xero accounts and items were not refreshed, and your unsaved changes are kept. Failed to fetch Xero accounts",
    );
    expect((joiningFee() as HTMLSelectElement).value).toBe("HUT-A");
    expect(saveButton().disabled).toBe(false);

    // A refresh that then works clears the message.
    await refreshWhileEditing();
    expect(screen.queryByRole("alert")).toBeNull();
    expect((joiningFee() as HTMLSelectElement).value).toBe("HUT-A");
  });

  it("a partial save's message survives a refresh while editing, and a retry still sends only the unsaved half", async () => {
    await startEditing();
    fireEvent.change(accountPicker("Goodwill & Write-Offs"), { target: { value: "429" } });
    fireEvent.change(joiningFee(), { target: { value: "HUT-A" } });
    rejectNextPut = ITEM_CODE_URL;
    rejection = new Error("Xero is unreachable");
    fireEvent.click(saveButton());
    expect((await screen.findByRole("alert")).textContent).toBe(itemCodesNotSaved("Xero is unreachable"));

    await refreshWhileEditing();
    expect(screen.getByRole("alert").textContent).toBe(itemCodesNotSaved("Xero is unreachable"));
    expect((joiningFee() as HTMLSelectElement).value).toBe("HUT-A");

    // A refresh that fails adds its own message and still leaves the partial save's.
    rejectNextRefresh = new Error("Failed to fetch Xero accounts");
    fireEvent.click(refreshButton());
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
    expect(screen.getAllByRole("alert")[0].textContent).toBe(itemCodesNotSaved("Xero is unreachable"));

    fireEvent.click(saveButton());
    await screen.findByText("Account mappings saved.");
    expect(puts(ACCOUNTS_URL)).toBe(1);
    expect(puts(ITEM_CODE_URL)).toBe(2);
  });

  it("each not-listed notice is tied to its picker by aria-describedby, only while it is shown", async () => {
    await startEditing();
    fireEvent.change(accountPicker("Goodwill & Write-Offs"), { target: { value: "429" } });
    fireEvent.change(creditItemPicker(), { target: { value: "HUT-B" } });
    fireEvent.change(joiningFee(), { target: { value: "HUT-B" } });
    for (const picker of [accountPicker("Goodwill & Write-Offs"), creditItemPicker(), joiningFee()]) {
      expect(picker.hasAttribute("aria-describedby")).toBe(false);
    }

    xeroChart = CHART.filter((account) => account.code !== "429");
    xeroItems = ITEMS.filter((item) => item.code !== "HUT-B");
    await refreshWhileEditing();

    expect(describedBy(accountPicker("Goodwill & Write-Offs"))).toEqual([expect.stringMatching(ACCOUNT_NOT_LISTED)]);
    expect(describedBy(creditItemPicker())).toEqual([expect.stringMatching(ITEM_NOT_LISTED)]);
    expect(describedBy(joiningFee())).toEqual([CELL_ITEM_NOT_LISTED]);
    // A picker whose code Xero still lists points at nothing.
    expect(hutFeeCell("Winter").hasAttribute("aria-describedby")).toBe(false);

    fireEvent.change(joiningFee(), { target: { value: "HUT-A" } });
    expect(joiningFee().hasAttribute("aria-describedby")).toBe(false);
  });

  it("announces a notice a refresh newly raises through a status region that was mounted before it", async () => {
    await startEditing();
    const status = refreshStatus();
    expect(status.textContent).toBe("");
    fireEvent.change(joiningFee(), { target: { value: "HUT-B" } });

    // A refresh that raises no new notice says nothing.
    await refreshWhileEditing();
    expect(refreshStatus()).toBe(status);
    expect(status.textContent).toBe("");

    xeroItems = ITEMS.filter((item) => item.code !== "HUT-B");
    await refreshWhileEditing();
    expect(refreshStatus()).toBe(status);
    expect(status.textContent).toBe(NEWLY_NOT_LISTED);

    // The same notice again is not news.
    await refreshWhileEditing();
    expect(status.textContent).toBe("");
  });
});
