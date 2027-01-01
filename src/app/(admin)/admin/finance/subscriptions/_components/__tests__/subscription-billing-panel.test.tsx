// @vitest-environment jsdom

import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor, ClubFormatTestProvider } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClubTimeProvider } from "@/components/club-time-provider";
import { ENVIRONMENT_CLUB_ZONE } from "@/lib/__tests__/helpers/environment-club-zone";
import { chooseDivergentClubZone } from "@/lib/__tests__/helpers/club-time-zone";
import {
  itKeepsAWordedForbiddenLoad,
  itShowsEveryRefusal,
  itWordsA403Save,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";
import { escapeRegExp } from "@/lib/escape-regexp";

const mocks = vi.hoisted(() => ({
  canEdit: vi.fn(),
  confirm: vi.fn(),
}));

vi.mock("@/hooks/use-admin-area-edit-access", () => ({
  useAdminAreaEditAccess: mocks.canEdit,
  ADMIN_VIEW_ONLY_ACTION_REASON: "View only",
}));
vi.mock("@/components/confirm-dialog", () => ({
  useConfirm: () => ({ confirm: mocks.confirm, confirmDialog: null }),
}));

import {
  MISSING_XERO_ACCOUNT_MAPPING_CODE,
  SUBSCRIPTION_BILLED_IN_APP_ONLY_MESSAGE,
} from "@/lib/xero-invoicing-off";
import { SubscriptionBillingPanel } from "@/app/(admin)/admin/finance/subscriptions/_components/subscription-billing-panel";

/**
 * The club's day under the suite's default provider zone (`Pacific/Auckland`)
 * and the frozen clock (`2026-07-01T00:00:00.000Z`, midday NZ).
 *
 * This suite used to `vi.mock("@/lib/date-only")` to pin the panel's default
 * decision date. CT-4 (#2870) took the panel off that adapter — the default now
 * comes from the club's PERSISTED timezone through `useClubTime` — so the mock
 * was pinning a module the panel no longer reads. It is gone, and the zone the
 * provider supplies is what decides.
 *
 * NOTE THAT THIS CONSTANT PROVES NOTHING ABOUT ZONE AUTHORITY on its own:
 * `Pacific/Auckland` is also the environment's default zone under test, so the
 * migrated code and the code it replaced agree. The test below that renders
 * under `America/Denver` is the one that can tell them apart.
 */
const CLUB_TODAY = "2026-07-01";

/**
 * The two candidate club zones for the zone-authority test at the bottom of this
 * file, with the day each of them is on at the frozen instant.
 *
 * AT THIS INSTANT THERE ARE EXACTLY TWO CALENDAR DAYS ON EARTH, and that bounds
 * what this test can do: one candidate for each of them, and the choice is
 * whichever one the environment is NOT on. It also means `"UTC"` must not be
 * added as a rival — with the environment on one day and UTC on the other, no
 * candidate could contradict both and the chooser would refuse a correct tree.
 *
 * Two is a fact about THIS fixture, not about the world. The inhabited zone span
 * is 25 hours, -11 (Pacific/Midway) to +14 (Pacific/Kiritimati), so at UTC hour
 * 10 there are THREE calendar days at once. This fixture is at UTC hour 0. If
 * you move it, re-derive the count before reusing the reasoning above — see
 * `chooseDivergentClubZone` in `src/lib/__tests__/helpers/club-time-zone.ts`.
 *
 * Not needing that rival is a fact about the code, not a convenience: the only
 * zone `clubToday` consults is the one it is handed, so "the panel read the
 * machine's clock" is not a reachable mutation here. The reachable one is "the
 * panel read the environment's zone" — the adapter call this change removed — and the
 * environment is exactly the rival that excludes it.
 */
const CLUB_TODAY_CANDIDATES = [
  { zone: "America/Denver", today: "2026-06-30" }, // −6: still 30 June
  { zone: "Pacific/Kiritimati", today: "2026-07-01" }, // +14: already 1 July
];

function payload(options: {
  decisionDate?: string;
  membershipTypeName?: string | null;
  subscriptionCategoryName?: string | null;
  chargeMembershipTypeName?: string | null;
  chargeSubscriptionCategoryName?: string | null;
  exemptMembers?: Array<{ memberId: string; memberName: string; ageTier: string | null; exemptBy?: "AGE_TIER" | "MEMBERSHIP_TYPE"; membershipTypeName?: string }>;
  ungroupedCategoryMembers?: Array<{
    subscriptionCategoryId: string;
    subscriptionCategoryName: string;
    members: Array<{ memberId: string; memberName: string }>;
  }>;
} = {}) {
  const decisionDate = options.decisionDate ?? "2026-07-13";
  const membershipTypeName = options.membershipTypeName === undefined ? "Full" : options.membershipTypeName;
  return {
    preview: {
      seasonYear: 2026,
      decisionDate,
      dueDays: 30,
      totalCents: 12_000,
      confirmationToken: "a".repeat(64),
      entries: [{
        key: "entry-1",
        membershipTypeName,
        subscriptionCategoryName: options.subscriptionCategoryName ?? null,
        billingBasis: "PER_MEMBER",
        prorationRule: "NONE",
        chargedAmountCents: 12_000,
        coveredMonths: 12,
        xeroAccountCode: "203",
        xeroItemCode: "SUB",
        recipient: { name: "Member One" },
        coveredMembers: [{ id: "member-1", name: "Member One" }],
      }],
      exceptions: [{ fingerprint: "same", message: "Configure billing" }],
      exemptMembers: options.exemptMembers ?? [],
      ungroupedCategoryMembers: options.ungroupedCategoryMembers ?? [],
      alreadyInvoiced: [],
    },
    charges: [{
      id: "charge-1",
      status: "EMAIL_FAILED",
      membershipTypeName: options.chargeMembershipTypeName === undefined ? "Full" : options.chargeMembershipTypeName,
      subscriptionCategoryName: options.chargeSubscriptionCategoryName ?? null,
      chargedAmountCents: 12_000,
      recipientName: "Member One",
      xeroInvoiceNumber: "INV-1",
      lastErrorMessage: "Mail failed",
      coverage: [{ memberName: "Member One" }],
    }],
    exceptions: [{ id: "exception-1", fingerprint: "same", message: "Configure billing" }],
    settings: { invoiceDueDays: 30, familyBillingMode: "BILL_FAMILY_VIA_BILLING_MEMBER" },
  };
}

function successResponse(body = payload()) {
  return Promise.resolve({ ok: true, json: async () => body } as Response);
}

describe("subscription billing panel", () => {
  it("can confirm a credit even when there are no annual invoices to create", async () => {
    const body = payload({ decisionDate: CLUB_TODAY });
    Object.assign(body.preview, { entries: [], totalCents: 0, ageUpAdjustments: [{
      key: "credit-1", kind: "CREDIT", amountCents: 1234, memberName: "Member Two", description: "Full membership (6 months)",
    }] });
    mocks.canEdit.mockReturnValue(true);
    vi.stubGlobal("fetch", vi.fn(() => successResponse(body)));
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    fireEvent.click(await screen.findByRole("button", { name: "Confirm and queue annual batch" }));
    expect(screen.getByText(/Credit.*Member Two/)).toBeTruthy();
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: expect.stringContaining("1 age-group adjustment"),
      description: expect.stringMatching(/credit \$12\.34/i),
    }));
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.confirm.mockResolvedValue(false);
    vi.stubGlobal("fetch", vi.fn(() => successResponse()));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  // Subscription-category decoupling: an entry/charge with a null
  // membershipTypeName (a category charge) must render the category name
  // via chargeAxisDisplayName, never a blank label — the admin billing
  // queue's one direct render of this nullable pair.
  it("renders the subscription category's name, not blank, for a category-axis entry and charge", async () => {
    mocks.canEdit.mockReturnValue(true);
    vi.stubGlobal("fetch", vi.fn(() => successResponse(payload({
      membershipTypeName: null,
      subscriptionCategoryName: "Couple",
      chargeMembershipTypeName: null,
      chargeSubscriptionCategoryName: "Couple",
    }))));
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect(await screen.findAllByText(/Couple/)).not.toHaveLength(0);
  });

  it("keeps finance mutations disabled for view-only admins and deduplicates exceptions", async () => {
    mocks.canEdit.mockReturnValue(false);
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect(await screen.findByText(/Finance view access can inspect/)).toBeTruthy();
    expect(screen.getByLabelText("Invoice due days").hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Save due days" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Confirm and queue annual batch" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Retry" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getAllByText("Configure billing")).toHaveLength(1);
    expect(screen.getByText("Open exceptions").nextSibling?.textContent).toBe("1");
  });

  // #4986 (INV-INT-040): a club without Xero gets a plain notice, not a dead
  // end pointing at the hidden mappings screen, and cannot queue invoices that
  // would wait for Xero and go out late.
  function xeroPayload(enabled: boolean, awaitingXeroCount: number) {
    const body = payload();
    const mappingException = {
      fingerprint: "mapping",
      code: MISSING_XERO_ACCOUNT_MAPPING_CODE,
      message: "Set the subscription income account in Xero mappings",
    };
    return {
      ...body,
      preview: { ...body.preview, exceptions: [...body.preview.exceptions, mappingException] },
      xeroInvoicing: { enabled, awaitingXeroCount },
    };
  }

  it("with Xero off, confirms in the app only, hides the mapping exception and disables Retry (#4986, #4519)", async () => {
    mocks.canEdit.mockReturnValue(true);
    const body = xeroPayload(false, 1);
    vi.stubGlobal("fetch", vi.fn(() => successResponse({ ...body, preview: { ...body.preview, decisionDate: CLUB_TODAY } } as never)));
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect(await screen.findByText("Confirming bills in the app only")).toBeTruthy();
    expect(screen.getByText(new RegExp(escapeRegExp(SUBSCRIPTION_BILLED_IN_APP_ONLY_MESSAGE)))).toBeTruthy();
    expect(screen.getByText("1 charge is waiting for Xero")).toBeTruthy();
    expect(screen.queryByText("Set the subscription income account in Xero mappings")).toBeNull();
    expect(screen.getByText("Open exceptions").nextSibling?.textContent).toBe("1");
    expect(screen.queryByRole("button", { name: "Confirm and queue annual batch" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Confirm in the app only" }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: expect.stringContaining("in the app only"), description: expect.stringContaining(SUBSCRIPTION_BILLED_IN_APP_ONLY_MESSAGE), confirmLabel: "Confirm in the app only",
    })));
    expect(screen.getByRole("button", { name: "Retry" }).hasAttribute("disabled")).toBe(true);
  });

  it("shows an app-only charge as owed or paid with no Retry, and cash held after a close (#4519)", async () => {
    mocks.canEdit.mockReturnValue(true);
    const body = payload();
    const charge = { ...body.charges[0]!, status: "QUEUED", lastErrorCode: null, lastErrorMessage: null, xeroInvoiceNumber: null, appOnly: true, heldCents: 0 };
    const covering = (status: string) => [{ memberName: "Sam", releasedAt: null, subscription: { status } }];
    vi.stubGlobal("fetch", vi.fn(() => successResponse({ ...body, charges: [
      { ...charge, id: "owed", coverage: covering("NOT_INVOICED") }, { ...charge, id: "paid", coverage: covering("PAID") },
      { ...charge, id: "part", coverage: [...covering("PAID"), ...covering("NOT_INVOICED")] },
      { ...charge, id: "exempt", coverage: covering("NOT_REQUIRED") },
      { ...charge, id: "left", status: "VOIDED", coverage: [{ memberName: "Sam", releasedAt: "2026-07-01T00:00:00.000Z", subscription: { status: "NOT_INVOICED" } }] },
      { ...charge, id: "closed", appOnly: false, status: "NOT_REQUIRED", billingBasis: "PER_MEMBER", recipientName: "Sam Smith", heldCents: 11_500, coverage: [] },
    ] } as never)));
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect(await screen.findAllByText("In the app: owed")).toHaveLength(2);
    expect(screen.getByText("In the app: paid")).toBeTruthy();
    expect(screen.getByText("In the app: owed, some members marked paid")).toBeTruthy();
    expect(screen.getByText("In the app: let off")).toBeTruthy();
    expect(screen.getByText(/\$115\.00 held for Sam Smith/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("with Xero on, shows the mapping exception and leaves Confirm and Retry live (control, #4986)", async () => {
    mocks.canEdit.mockReturnValue(true);
    vi.stubGlobal("fetch", vi.fn(() => successResponse(xeroPayload(true, 0) as never)));
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect(await screen.findByText("Set the subscription income account in Xero mappings")).toBeTruthy();
    expect(screen.queryByText("Confirming bills in the app only")).toBeNull();
    expect(screen.queryByText(/waiting for Xero/)).toBeNull();
    expect(screen.getByRole("button", { name: "Confirm and queue annual batch" }).hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("button", { name: "Retry" }).hasAttribute("disabled")).toBe(false);
  });

  it("removes an actionable preview immediately when its date changes and keeps it cleared after refresh failure", async () => {
    mocks.canEdit.mockReturnValue(true);
    const fetchMock = vi.mocked(fetch);
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect((await screen.findByRole("button", { name: "Confirm and queue annual batch" })).hasAttribute("disabled")).toBe(false);
    fetchMock.mockRejectedValueOnce(new Error("preview unavailable"));
    fireEvent.change(screen.getByLabelText("Decision date"), { target: { value: "2026-08-01" } });
    expect(screen.queryByRole("button", { name: "Confirm and queue annual batch" })).toBeNull();
    // A request that never got an answer shows the panel's own sentence, not
    // the browser's (ALP-589).
    expect(await screen.findByText("Could not load billing preview.")).toBeTruthy();
    expect(screen.queryByText("preview unavailable")).toBeNull();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Confirm and queue annual batch" })).toBeNull());
  });

  it("ignores an older preview response after the newer date request fails", async () => {
    mocks.canEdit.mockReturnValue(true);
    let resolveOlder: ((value: Response) => void) | undefined;
    const older = new Promise<Response>((resolve) => {
      resolveOlder = resolve;
    });
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementationOnce(() => older);
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    fetchMock.mockResolvedValueOnce(Response.json({ error: "newer preview failed" }, { status: 409 }));
    fireEvent.change(screen.getByLabelText("Decision date"), { target: { value: "2026-08-01" } });
    expect(await screen.findByText("newer preview failed")).toBeTruthy();

    await act(async () => {
      resolveOlder?.({ ok: true, json: async () => payload() } as Response);
      await older;
    });
    expect(screen.getByText("newer preview failed")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Confirm and queue annual batch" })).toBeNull();
  });

  it("clears a load error after refresh succeeds and preserves mutation success through its reload", async () => {
    mocks.canEdit.mockReturnValue(true);
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockRejectedValueOnce(new Error("temporary preview failure"));
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect(await screen.findByText("Could not load billing preview.")).toBeTruthy();
    fetchMock.mockImplementationOnce(() => successResponse());
    fireEvent.click(screen.getByRole("button", { name: "Refresh preview" }));
    expect(await screen.findByRole("button", { name: "Confirm and queue annual batch" })).toBeTruthy();
    expect(screen.queryByText("Could not load billing preview.")).toBeNull();

    fetchMock
      .mockResolvedValueOnce({ ok: true, json: async () => ({ message: "Due days saved" }) } as never)
      .mockImplementationOnce(() => successResponse());
    fireEvent.click(screen.getByRole("button", { name: "Save due days" }));
    expect(await screen.findByText("Due days saved")).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm and queue annual batch" })).toBeTruthy());
    expect(screen.getByText("Due days saved")).toBeTruthy();
  });

  it("saves the selected family billing mode with the current due days", async () => {
    mocks.canEdit.mockReturnValue(true);
    const fetchMock = vi.mocked(fetch);
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    await screen.findByRole("button", { name: "Save billing mode" });
    // Switch the mode via the Select, then save.
    const trigger = screen.getByRole("combobox", { name: "Family billing mode" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("option", { name: "Bill members individually" }));
    fetchMock.mockClear();
    fetchMock.mockImplementationOnce(() => Promise.resolve({ ok: true, json: async () => ({ message: "Subscription billing settings updated." }) } as Response));
    fireEvent.click(screen.getByRole("button", { name: "Save billing mode" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "POST")).toBe(true));
    const postCall = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "POST");
    expect(JSON.parse(String((postCall![1] as RequestInit).body))).toEqual({
      action: "UPDATE_SETTINGS", invoiceDueDays: 30, familyBillingMode: "BILL_MEMBERS_INDIVIDUALLY",
    });
  });

  it("saves the billing mode with the last-saved due days, ignoring an unsaved due-days edit", async () => {
    mocks.canEdit.mockReturnValue(true);
    const fetchMock = vi.mocked(fetch);
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    await screen.findByRole("button", { name: "Save billing mode" });
    // Type a new due-days value but do NOT save it, then save the mode.
    fireEvent.change(screen.getByLabelText("Invoice due days"), { target: { value: "45" } });
    const trigger = screen.getByRole("combobox", { name: "Family billing mode" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("option", { name: "Bill members individually" }));
    fetchMock.mockClear();
    fetchMock.mockImplementationOnce(() => Promise.resolve({ ok: true, json: async () => ({ message: "Subscription billing settings updated." }) } as Response));
    fireEvent.click(screen.getByRole("button", { name: "Save billing mode" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "POST")).toBe(true));
    const postCall = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "POST");
    // The unsaved "45" is not persisted; the last-saved 30 is sent instead.
    expect(JSON.parse(String((postCall![1] as RequestInit).body))).toEqual({
      action: "UPDATE_SETTINGS", invoiceDueDays: 30, familyBillingMode: "BILL_MEMBERS_INDIVIDUALLY",
    });
  });

  // #2148 (D1): exempt members render in the collapsed informational section.
  it("shows the collapsed Exempt section with a count", async () => {
    mocks.canEdit.mockReturnValue(true);
    vi.mocked(fetch).mockImplementation(() => successResponse(payload({
      exemptMembers: [
        { memberId: "kid-1", memberName: "Kid One", ageTier: "CHILD" },
        { memberId: "kid-2", memberName: "Kid Two", ageTier: "INFANT" },
      ],
    })));
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect(await screen.findByText(/Exempt \(2\)/)).toBeTruthy();
    expect(screen.getByText("Kid One")).toBeTruthy();
    expect(screen.getByText("Kid Two")).toBeTruthy();
  });

  // #4496 review: a category member exempt by a NOT_REQUIRED membership type
  // is listed with the type as the reason, never an age tier.
  it("names the membership type, not an age tier, for a member exempt by type", async () => {
    mocks.canEdit.mockReturnValue(true);
    vi.mocked(fetch).mockImplementation(() => successResponse(payload({
      exemptMembers: [
        { memberId: "kid-1", memberName: "Kid One", ageTier: "CHILD", exemptBy: "AGE_TIER" },
        { memberId: "life-1", memberName: "Life One", ageTier: null, exemptBy: "MEMBERSHIP_TYPE", membershipTypeName: "Life Member" },
      ],
    })));
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect(await screen.findByText(/no subscription required by age tier or membership type/)).toBeTruthy();
    expect(screen.getByText("Membership type: Life Member")).toBeTruthy();
    expect(screen.getByText("CHILD")).toBeTruthy();
  });

  // Subscription-category decoupling (review finding): 2+ members billed
  // solo under the same category (not in a shared FamilyGroup) surface as a
  // visible warning, so an officer confirming the batch notices — the field
  // existed on the preview before this test with nothing rendering it.
  it("warns when members share a subscription category but are billed separately", async () => {
    mocks.canEdit.mockReturnValue(true);
    vi.mocked(fetch).mockImplementation(() => successResponse(payload({
      ungroupedCategoryMembers: [
        {
          subscriptionCategoryId: "cat-couple",
          subscriptionCategoryName: "Couple",
          members: [
            { memberId: "alice", memberName: "Alice Adult" },
            { memberId: "bob", memberName: "Bob Adult" },
          ],
        },
      ],
    })));
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect(await screen.findByText(/billed separately, not as one group/)).toBeTruthy();
    expect(screen.getByText(/Couple:/)).toBeTruthy();
    expect(screen.getByText(/Alice Adult, Bob Adult/)).toBeTruthy();
  });

  // #2148 (D2 / constraint 3): a finance-EDIT admin's Refresh reconciles via the
  // edit-gated POST action; a finance-VIEW admin's Refresh stays a read-only GET.
  it("Refresh posts REFRESH_PREVIEW for a finance-edit admin", async () => {
    mocks.canEdit.mockReturnValue(true);
    const fetchMock = vi.mocked(fetch);
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    await screen.findByRole("button", { name: "Confirm and queue annual batch" });
    fetchMock.mockClear();
    fetchMock.mockImplementation(async (_input, init) =>
      (init as RequestInit | undefined)?.method === "POST"
        ? ({ ok: true, json: async () => ({ success: true, message: "Preview refreshed.", ...payload() }) } as Response)
        : successResponse());
    fireEvent.click(screen.getByRole("button", { name: "Refresh preview" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "POST")).toBe(true));
    const postCall = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "POST");
    expect(JSON.parse(String((postCall![1] as RequestInit).body))).toEqual({
      action: "REFRESH_PREVIEW", seasonYear: 2026, decisionDate: CLUB_TODAY,
    });
  });

  it("Refresh stays a read-only GET for a finance-view admin", async () => {
    mocks.canEdit.mockReturnValue(false);
    const fetchMock = vi.mocked(fetch);
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    await screen.findByText("Open exceptions");
    fetchMock.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Refresh preview" }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(0));
    expect(fetchMock.mock.calls.every(([, init]) => (init as RequestInit | undefined)?.method !== "POST")).toBe(true);
  });

  /**
   * THE DISCRIMINATING ONE (CT-4, #2870).
   *
   * The default decision date is a BUSINESS DECISION derived from "today", and
   * `INV-CONFIG-002` says which today: the club's, from the persisted
   * `ClubTimeSettings.timeZone`. Everything else in this file renders under
   * `Pacific/Auckland`, which is also the environment's default zone under
   * test — so those assertions cannot tell the persisted zone from the
   * environment, and would pass just as happily against the code this change
   * replaced.
   *
   * A club zone the environment is NOT on can. At the frozen instant
   * `2026-07-01T00:00:00.000Z` a club six hours behind UTC is still on 30 JUNE
   * while one fourteen hours ahead has reached 1 July, so the request below
   * carries the chosen day only if the panel really asked the persisted zone.
   *
   * ## Why the zone is CHOSEN and not written down
   *
   * It used to be the literal `America/Denver`, and its premise compared two of
   * this file's own constants — `DENVER_TODAY` against `CLUB_TODAY`. Two
   * literals never disagree, so that premise could not fail, and MEASURED on
   * this branch: with `TZ=America/Denver` the environment became Denver, this
   * assertion stopped distinguishing the persisted zone from the environment,
   * and NOTHING WENT RED. That is worse than the three sibling premises that at
   * least failed loudly, because a silent pass is indistinguishable from a
   * proof. `chooseDivergentClubZone` consults the environment, which is the
   * whole difference.
   */
  it("seeds the decision date from the club's PERSISTED zone, not the environment zone", async () => {
    const chosen = chooseDivergentClubZone({
      subject: "the club's today at the frozen instant",
      answerKey: "today",
      cases: CLUB_TODAY_CANDIDATES,
      // An INDEPENDENT oracle rather than `clubToday`, so a kernel-wide defect
      // cannot satisfy both sides of the comparison at once. `en-CA` numeric is
      // `yyyy-MM-dd`, which is the shape the panel puts on the wire.
      answerFor: (zone) =>
        new Intl.DateTimeFormat("en-CA", {
          timeZone: zone,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(new Date()),
    });
    const environmentToday = new Intl.DateTimeFormat("en-CA", {
      timeZone: ENVIRONMENT_CLUB_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
    // Stated as a named assertion too, so a reader can see the expectation
    // below is not vacuous without having to trust the helper.
    expect(chosen.today).not.toBe(environmentToday);

    mocks.canEdit.mockReturnValue(true);
    const fetchMock = vi.mocked(fetch);
    render(<SubscriptionBillingPanel seasonYear={2026} />, {
      wrapper: ({ children }) => (
        <ClubFormatTestProvider>
          <ClubTimeProvider zone={chosen.zone} locale={CLUB_FORMAT_TEST.locale}>{children}</ClubTimeProvider>
        </ClubFormatTestProvider>
      ),
    });
    await screen.findByRole("button", { name: "Confirm and queue annual batch" });

    const requested = fetchMock.mock.calls
      .map(([input]) => String(input))
      .filter((url) => url.includes("decisionDate="));
    expect(requested.length).toBeGreaterThan(0);
    expect(requested.every((url) => url.includes(`decisionDate=${chosen.today}`))).toBe(true);
    expect(requested.some((url) => url.includes(`decisionDate=${environmentToday}`))).toBe(false);

    // And the operator sees the same day in the field they can change.
    expect(
      (screen.getByLabelText("Decision date") as HTMLInputElement).value,
    ).toBe(chosen.today);
  });

  // #2161 (D2): mark a PER_FAMILY entry as already invoiced (with an optional note).
  it("marks a family as already invoiced from a PER_FAMILY entry", async () => {
    mocks.canEdit.mockReturnValue(true);
    const famPayload = {
      ...payload(),
      preview: {
        ...payload().preview,
        entries: [{
          key: "fam-1", membershipTypeName: "Family", billingBasis: "PER_FAMILY", prorationRule: "NONE",
          chargedAmountCents: 20_000, coveredMonths: 12, familyGroupId: "family-1", xeroAccountCode: "203", xeroItemCode: "SUB",
          recipient: { name: "Bill Member" }, coveredMembers: [{ id: "c1", name: "Child One" }],
        }],
      },
    };
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (_input, init) => (init as RequestInit | undefined)?.method === "POST"
      ? ({ ok: true, json: async () => ({ message: "Family marked as already invoiced for this season." }) } as Response)
      : ({ ok: true, json: async () => famPayload } as Response));
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    fireEvent.click(await screen.findByRole("button", { name: "Mark family as already invoiced" }));
    fireEvent.change(screen.getByLabelText(/Note \(optional\)/), { target: { value: "INV-9" } });
    fireEvent.click(screen.getByRole("button", { name: /Confirm.*mark as already invoiced/ }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "POST")).toBe(true));
    const postCall = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "POST");
    expect(JSON.parse(String((postCall![1] as RequestInit).body))).toEqual({
      action: "MARK_FAMILY_INVOICED", seasonYear: 2026, familyGroupId: "family-1", note: "INV-9",
    });
  });

  it.each([true, false])("offers the other invoice correction only to finance editors: %s", async (canEdit) => {
    mocks.canEdit.mockReturnValue(canEdit);
    mocks.confirm.mockResolvedValue(true);
    const member = { memberId: "tom", memberName: "Tom", status: "UNPAID", xeroInvoiceNumber: "INV-1", otherInvoices: [{ id: "other", number: "INV-2" }] };
    const data = { ...payload(), preview: { ...payload().preview, alreadyInvoiced: [member] } };
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue({ ok: true, json: async () => data } as Response);
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    await screen.findByText("Tom");
    const button = screen.getByRole("button", { name: "Not a subscription for this season" });
    fireEvent.click(button);
    if (!canEdit) {
      expect(mocks.confirm).not.toHaveBeenCalled();
      return;
    }
    // A wrong press has no undo, and the family marker does not cover the member.
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({
      description: expect.stringContaining("This cannot be undone. Mark family as already invoiced can hold the family again, but not a member billed on their own: if that invoice is voided later, they are billed again."),
    }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/admin/subscription-billing", expect.objectContaining({
      method: "POST", body: JSON.stringify({ action: "EXCLUDE_OTHER_INVOICE", seasonYear: 2026, memberId: "tom", invoiceId: "other" }),
    })));
  });

  // #2161 (D2): an operator-marked family shows the indicator and an Unmark control.
  it("unmarks an operator-marked family after confirming", async () => {
    mocks.canEdit.mockReturnValue(true);
    mocks.confirm.mockResolvedValue(true);
    const famPayload = {
      ...payload(),
      preview: {
        ...payload().preview,
        entries: [],
        alreadyInvoiced: [],
        alreadyInvoicedFamilies: [{
          familyGroupId: "family-1", holderMemberId: null, holderName: null, xeroInvoiceNumber: null, status: null,
          membersCovered: 3, operatorMarked: true, markerNote: "INV-9", markedByName: "Ada Admin", markedAt: null,
        }],
      },
    };
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (_input, init) => (init as RequestInit | undefined)?.method === "POST"
      ? ({ ok: true, json: async () => ({ message: "Family marker removed; it can be billed again." }) } as Response)
      : ({ ok: true, json: async () => famPayload } as Response));
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect(await screen.findByText("Operator marked")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Unmark" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "POST")).toBe(true));
    const postCall = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "POST");
    expect(JSON.parse(String((postCall![1] as RequestInit).body))).toEqual({
      action: "UNMARK_FAMILY_INVOICED", seasonYear: 2026, familyGroupId: "family-1",
    });
  });

  // #4098: a charge in CONFLICT because its subscriptions are already PAID can
  // be closed, with a required reason; nothing else offers the action.
  function chargePayload(charge: Record<string, unknown>) {
    return {
      ...payload(),
      charges: [{
        id: "charge-paid",
        status: "CONFLICT",
        billingBasis: "PER_MEMBER",
        membershipTypeName: "Full",
        chargedAmountCents: 12_000,
        recipientName: "Cash Payer",
        xeroInvoiceId: null,
        xeroInvoiceNumber: null,
        lastErrorCode: "SUBSCRIPTION_ALREADY_PAID",
        lastErrorMessage: "Covered subscription is already PAID (Cash Payer); no Xero invoice was created.",
        coverage: [{ memberName: "Cash Payer", releasedAt: null, subscription: { status: "PAID" } }],
        ...charge,
      }],
    };
  }

  function servePayload(body: unknown, postMessage = "Charge closed as already paid. No Xero invoice will be raised for it.") {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (_input, init) => (init as RequestInit | undefined)?.method === "POST"
      ? ({ ok: true, json: async () => ({ message: postMessage }) } as Response)
      : ({ ok: true, json: async () => body } as Response));
    return fetchMock;
  }

  it("closes an already-paid conflict with a required reason (#4098)", async () => {
    mocks.canEdit.mockReturnValue(true);
    const fetchMock = servePayload(chargePayload({}));
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    fireEvent.click(await screen.findByRole("button", { name: "Close: already paid" }));
    const confirmButton = screen.getByRole("button", { name: /Confirm.*close as already paid/ });
    expect(confirmButton.hasAttribute("disabled")).toBe(true);
    fireEvent.change(screen.getByLabelText(/Reason \(required\)/), { target: { value: "  Paid in cash at the AGM  " } });
    expect(confirmButton.hasAttribute("disabled")).toBe(false);
    fireEvent.click(confirmButton);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "POST")).toBe(true));
    const postCall = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "POST");
    expect(JSON.parse(String((postCall![1] as RequestInit).body))).toEqual({
      action: "CLOSE_ALREADY_PAID", chargeId: "charge-paid", reason: "Paid in cash at the AGM",
    });
    expect(await screen.findByText("Charge closed as already paid. No Xero invoice will be raised for it.")).toBeTruthy();
  });

  it("keeps the reason editor and the typed reason after a refused close (#4098)", async () => {
    mocks.canEdit.mockReturnValue(true);
    const body = chargePayload({});
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (_input, init) => {
      const request = init as RequestInit | undefined;
      if (request?.method !== "POST") return { ok: true, json: async () => body } as Response;
      return JSON.parse(String(request.body)).action === "CLOSE_ALREADY_PAID"
        ? ({ ok: false, json: async () => ({ error: "A Xero invoice attempt for this charge is still queued or running." }) } as Response)
        : ({ ok: true, json: async () => ({ message: "Preview refreshed." }) } as Response);
    });
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    fireEvent.click(await screen.findByRole("button", { name: "Close: already paid" }));
    const reasonInput = screen.getByLabelText(/Reason \(required\)/);
    expect(document.activeElement).toBe(reasonInput);
    expect(reasonInput.getAttribute("aria-describedby")).toBe("close-reason-help-charge-paid");
    expect(reasonInput.getAttribute("aria-required")).toBe("true");
    expect(document.getElementById("close-reason-help-charge-paid")?.textContent).toMatch(/^Closing records/);
    fireEvent.change(reasonInput, { target: { value: "Paid in cash at the AGM" } });
    fireEvent.click(screen.getByRole("button", { name: /Confirm.*close as already paid/ }));
    expect(await screen.findByText("A Xero invoice attempt for this charge is still queued or running.")).toBeTruthy();
    // The failed action clears the preview, as every failed action does; once it
    // is reloaded the editor is still open with the reason as typed.
    fireEvent.click(screen.getByRole("button", { name: "Refresh preview" }));
    expect(((await screen.findByLabelText(/Reason \(required\)/)) as HTMLInputElement).value).toBe("Paid in cash at the AGM");
  });

  it("cancelling the reason editor posts nothing (#4098)", async () => {
    mocks.canEdit.mockReturnValue(true);
    const fetchMock = servePayload(chargePayload({}));
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    fireEvent.click(await screen.findByRole("button", { name: "Close: already paid" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText(/Reason \(required\)/)).toBeNull();
    expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "POST")).toBe(false);
  });

  it.each([
    ["a conflict with another code", { lastErrorCode: "PROVIDER_MISMATCH" }],
    ["a conflict whose charge has a Xero invoice", { xeroInvoiceId: "xero-invoice-1" }],
    ["an email failure", { status: "EMAIL_FAILED", lastErrorCode: "EMAIL_FAILED" }],
    ["a queued charge", { status: "QUEUED", lastErrorCode: null }],
    // Money F1 / security F1: the close would refuse, so it is not offered; the
    // conflict message names the paths that work.
    ["a partly paid family", {
      coverage: [
        { memberName: "Cash Payer", releasedAt: null, subscription: { status: "PAID" } },
        { memberName: "Still Owing", releasedAt: null, subscription: { status: "NOT_INVOICED" } },
      ],
    }],
    ["a charge with no active coverage", {
      coverage: [{ memberName: "Cash Payer", releasedAt: "2026-06-01T00:00:00.000Z", subscription: { status: "PAID" } }],
    }],
    ["an older payload without subscription statuses", { coverage: [{ memberName: "Cash Payer" }] }],
  ])("offers no close for %s (#4098)", async (_label, charge) => {
    mocks.canEdit.mockReturnValue(true);
    servePayload(chargePayload(charge));
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect(await screen.findByText("Durable charge queue")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Close: already paid" })).toBeNull();
  });

  it("offers the close when the other covered member is exempt (NOT_REQUIRED) — owner decision on #4110", async () => {
    mocks.canEdit.mockReturnValue(true);
    servePayload(chargePayload({
      coverage: [
        { memberName: "Cash Payer", releasedAt: null, subscription: { status: "PAID" } },
        { memberName: "Cub Exempt", releasedAt: null, subscription: { status: "NOT_REQUIRED" } },
      ],
    }));
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect(await screen.findByRole("button", { name: "Close: already paid" })).toBeTruthy();
  });

  it("shows a partly-reversed closed family as a warning to check, apart from the exceptions that withhold an invoice (#4110)", async () => {
    mocks.canEdit.mockReturnValue(true);
    mocks.confirm.mockResolvedValue(false);
    const base = payload({ decisionDate: CLUB_TODAY });
    servePayload({
      ...base,
      preview: {
        ...base.preview,
        exceptions: [
          { fingerprint: "same", message: "Configure billing", code: "MISSING_FEE_SCHEDULE" },
          { fingerprint: "warn", message: "Confirming invoices the full family fee to Bill Member.", code: "CLOSED_FAMILY_PARTLY_REVERSED" },
        ],
      },
    });
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect(await screen.findByText("Check before confirming — these charges will be invoiced")).toBeTruthy();
    expect(screen.getByText("Confirming invoices the full family fee to Bill Member.")).toBeTruthy();
    expect(screen.getByText("Open exceptions").nextSibling?.textContent).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "Confirm and queue annual batch" }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalled());
    expect(mocks.confirm.mock.calls[0]![0].description).toMatch(/1 exception will be recorded without invoicing\. 1 warning below: confirming invoices that charge\./);
  });

  it("points out another Xero invoice the app did not count, and still lets the officer confirm (ALP-1462)", async () => {
    mocks.canEdit.mockReturnValue(true);
    const base = payload({ decisionDate: CLUB_TODAY });
    const seen = "Member One has another invoice in Xero for this season that the app did not count as a subscription: INV-0003 for $115.00, paid.";
    servePayload({ ...base, exceptions: [], preview: { ...base.preview, exceptions: [{ fingerprint: "seen", message: seen, code: "UNCOUNTED_XERO_INVOICE" }] } });
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect((await screen.findByText(seen)).parentElement?.textContent).toContain("Check before confirming");
    expect(screen.getByText("Open exceptions").nextSibling?.textContent).toBe("0");
    expect(screen.getByRole("button", { name: "Confirm and queue annual batch" }).hasAttribute("disabled")).toBe(false);
  });

  it.each([
    [12, "12 members billed here have not been checked for other invoices in Xero. Press Repair Stale Linked Members, then refresh this preview."],
    [1, "1 member billed here has not been checked for other invoices in Xero. Press Repair Stale Linked Members, then refresh this preview."],
    [0, null],
  ])("with %i members not yet checked for other invoices, says so above the charges, and nothing at zero (ALP-1462)", async (uncheckedForOtherInvoices, line) => {
    mocks.canEdit.mockReturnValue(true);
    const base = payload({ decisionDate: CLUB_TODAY });
    servePayload({ ...base, preview: { ...base.preview, uncheckedForOtherInvoices } });
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    const confirm = await screen.findByRole("button", { name: "Confirm and queue annual batch" });
    const shown = screen.queryByText(/not been checked for other invoices/);
    expect(shown?.textContent ?? null).toBe(line);
    if (shown) expect(shown.compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([
    [["Ann Example"], "1 member billed here could not be checked for other invoices. Look at their invoices in Xero before you confirm: Ann Example."],
    [["Ann Example", "Sam Example"], "2 members billed here could not be checked for other invoices. Look at their invoices in Xero before you confirm: Ann Example, Sam Example."],
    [[], null],
  ])("names members the repair cannot check, %j, apart from those it can (ALP-1462)", async (names, line) => {
    mocks.canEdit.mockReturnValue(true);
    const base = payload({ decisionDate: CLUB_TODAY });
    servePayload({ ...base, preview: { ...base.preview, uncheckedForOtherInvoices: 0, couldNotCheckForOtherInvoices: names.map((memberName) => ({ memberId: memberName, memberName })) } });
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    await screen.findByRole("button", { name: "Confirm and queue annual batch" });
    expect(screen.queryByText(/could not be checked/)?.textContent ?? null).toBe(line);
    expect(screen.queryByText(/Repair Stale Linked Members/)).toBeNull();
  });

  it("asks the officer to decide for a closed family's member, counted and listed apart from the other exceptions (#4110 decision 4)", async () => {
    mocks.canEdit.mockReturnValue(true);
    mocks.confirm.mockResolvedValue(false);
    const base = payload({ decisionDate: CLUB_TODAY });
    const decide = "Cub Member was not required to pay when the family's Family charge was closed as already paid, and now needs a subscription. The family is not billed again. Decide how to bill Cub Member: if the family fee already covers everyone in the family, mark them Paid; otherwise invoice just the difference in Xero by hand.";
    servePayload({
      ...base,
      preview: {
        ...base.preview,
        exceptions: [
          { fingerprint: "same", message: "Configure billing", code: "MISSING_FEE_SCHEDULE" },
          { fingerprint: "decide", message: decide, code: "CLOSED_FAMILY_MEMBER_NEEDS_DECISION" },
        ],
      },
    });
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect(await screen.findByText("Needs your decision — no invoice created")).toBeTruthy();
    expect(screen.getByText(decide)).toBeTruthy();
    expect(screen.getByText("Needs your decision").nextSibling?.textContent).toBe("1");
    // Still a withheld exception: counted with the others too.
    expect(screen.getByText("Open exceptions").nextSibling?.textContent).toBe("2");
    fireEvent.click(screen.getByRole("button", { name: "Confirm and queue annual batch" }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalled());
    expect(mocks.confirm.mock.calls[0]![0].description).toMatch(/2 exceptions will be recorded without invoicing, 1 of them needing your decision\./);
  });

  it("keeps the close disabled for a view-only admin (#4098)", async () => {
    mocks.canEdit.mockReturnValue(false);
    servePayload(chargePayload({}));
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect((await screen.findByRole("button", { name: "Close: already paid" })).hasAttribute("disabled")).toBe(true);
  });

  it("labels a closed charge and offers neither Retry nor Close (#4098)", async () => {
    mocks.canEdit.mockReturnValue(true);
    servePayload(chargePayload({ status: "NOT_REQUIRED", lastErrorCode: null, lastErrorMessage: null }));
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect(await screen.findByText("Closed as already paid. No Xero invoice is raised for this charge.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Close: already paid" })).toBeNull();
  });

  it("a closed charge with a stray invoice does not claim no invoice was raised (#4098 review)", async () => {
    mocks.canEdit.mockReturnValue(true);
    servePayload(chargePayload({
      status: "NOT_REQUIRED",
      lastErrorCode: "STRAY_INVOICE_AFTER_CLOSE",
      lastErrorMessage: "This charge was closed as already paid while Xero invoice INV-9 was being raised for it.",
    }));
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect(await screen.findByText("This charge was closed as already paid while Xero invoice INV-9 was being raised for it.")).toBeTruthy();
    expect(screen.getByText("Closed as already paid.")).toBeTruthy();
    expect(screen.queryByText(/No Xero invoice is raised for this charge/)).toBeNull();
  });

  it("does not label a zero-cent NO_INVOICE charge as closed (#4098)", async () => {
    mocks.canEdit.mockReturnValue(true);
    servePayload(chargePayload({ status: "NOT_REQUIRED", billingBasis: "NO_INVOICE", lastErrorCode: null, lastErrorMessage: null }));
    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect(await screen.findByText("Durable charge queue")).toBeTruthy();
    expect(screen.queryByText(/Closed as already paid/)).toBeNull();
  });

  it("reloads the latest selection when an older-selection mutation completes", async () => {
    mocks.canEdit.mockReturnValue(true);
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockReset();
    let resolvePost: ((value: Response) => void) | undefined;
    const pendingPost = new Promise<Response>((resolve) => {
      resolvePost = resolve;
    });
    const getUrls: string[] = [];
    fetchMock.mockImplementation(async (input, init) => {
      if (init?.method === "POST") return pendingPost;
      const url = String(input);
      getUrls.push(url);
      if (url.includes("decisionDate=2026-08-01")) {
        return { ok: true, json: async () => payload({ decisionDate: "2026-08-01", membershipTypeName: "August Full" }) } as Response;
      }
      return { ok: true, json: async () => payload() } as Response;
    });

    render(<SubscriptionBillingPanel seasonYear={2026} />);
    expect(await screen.findByText(/^Full · Member One$/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save due days" }));
    fireEvent.change(screen.getByLabelText("Decision date"), { target: { value: "2026-08-01" } });
    expect(await screen.findByText(/^August Full · Member One$/)).toBeTruthy();

    await act(async () => {
      resolvePost?.({ ok: true, json: async () => ({ message: "Due days saved" }) } as Response);
      await pendingPost;
    });
    expect(await screen.findByText("Due days saved")).toBeTruthy();
    expect(await screen.findByText(/^August Full · Member One$/)).toBeTruthy();
    expect(screen.queryByText(/^Full · Member One$/)).toBeNull();
    expect(screen.getByRole("button", { name: "Confirm and queue annual batch" }).hasAttribute("disabled")).toBe(false);
    expect(getUrls.at(-1)).toContain("decisionDate=2026-08-01");
  });
});

// A refusal is not always JSON: the proxy answers a crashed route with an HTML
// error page, and a request can go unanswered (ALP-589).
describe("subscription billing panel: whatever the refusal looks like", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.canEdit.mockReturnValue(true);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  describe("loading the preview", () => {
    const loadRefused = {
      fallback: "Could not load billing preview.",
      submit: async (answer: () => Response | Promise<Response>) => {
        vi.stubGlobal("fetch", vi.fn(async () => answer()));
        render(<SubscriptionBillingPanel seasonYear={2026} />);
      },
    };
    itShowsEveryRefusal(loadRefused);
    // The route needs Finance view access (#5347).
    itWordsABareForbiddenLoad({
      submit: loadRefused.submit,
      viewForbidden:
        "Your admin role cannot view the billing preview. Finance view access is required. Refresh the page to see the latest permissions.",
    });
    itKeepsAWordedForbiddenLoad(loadRefused);
  });

  describe("a billing action", () => {
    const actionRefused = {
      fallback: "Billing action failed.",
      submit: async (answer: () => Response | Promise<Response>) => {
        vi.stubGlobal(
          "fetch",
          vi.fn(async (_input: string, init?: RequestInit) =>
            init?.method === "POST" ? answer() : Response.json(payload()),
          ),
        );
        render(<SubscriptionBillingPanel seasonYear={2026} />);
        fireEvent.click(await screen.findByRole("button", { name: "Save due days" }));
      },
    };
    itShowsEveryRefusal(actionRefused);
    itWordsA403Save(actionRefused);
  });
});
