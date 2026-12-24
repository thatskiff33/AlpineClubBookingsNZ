// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClubIdentityProvider } from "@/components/club-identity-provider";
import { clubIdentity } from "@/config/club-identity";
import { BedAllocationMoveDialog } from "@/components/admin/bed-allocation-move-dialog";
import { BedAllocationRemovalDialog } from "@/components/admin/bed-allocation-removal-dialog";
import { BedRangeAssignDialog } from "@/components/admin/bed-range-assign-dialog";
import { BookingBedAllocationPanel } from "@/components/admin/booking-bed-allocation-panel";
import {
  BOOKING_BEDS_VIEW_FORBIDDEN,
  MOVE_PREVIEW_FORBIDDEN,
  MOVE_UNCONFIRMED,
  PANEL_CONFIRM_BEDS_UNCONFIRMED,
  RANGE_UNCONFIRMED,
  REMOVAL_PREVIEW_FORBIDDEN,
} from "@/components/admin/bed-desk-refusals";
import { contendedRefusalCases, loadRefusalCases } from "@/lib/__tests__/support/refund-refusal-cases";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";

/**
 * #5347 step 12a: the bed allocation move, removal and range dialogs, and a
 * booking's bed panel, read a refused reply the shared way. A preview or a load
 * writes nothing, so its bare 403 shows a sentence about viewing; a write's
 * bare 403 shows the shared reason; a 4xx shows the route's sentence, a 5xx the
 * screen's own message, and the route's busy 503 is kept. The move's
 * STALE_PREVIEW branch still reads the code. A dropped connection, or a success
 * reply that cannot be read, says the outcome could not be confirmed.
 *
 * MUTATION PROOF. Put `body.error ?? "<fallback>"` (move) or
 * `apiErrorMessageFromResponse` (removal and panel) back and the bare-403 and
 * 5xx cases fail; put the old "Failed to ..." text back in a catch and the
 * dropped-connection case fails.
 */

const toastMocks = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMocks }));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a>,
}));
vi.mock("@/hooks/use-admin-area-edit-access", () => ({
  ADMIN_VIEW_ONLY_ACTION_REASON: "Your admin role can view this area but cannot make changes.",
  useAdminAreaEditAccess: () => true,
}));
// The range dialog and the panel render their dialogs inline, as their own tests do.
vi.mock("@/components/ui/select", () => ({
  Select: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectLabel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectValue: ({ placeholder }: { placeholder?: string }) => <span>{placeholder}</span>,
}));
vi.mock("@/components/ui/input", () => ({ Input: (props: ComponentProps<"input">) => <input {...props} /> }));
// eslint-disable-next-line jsx-a11y/label-has-associated-control -- a stand-in for the real Label
vi.mock("@/components/ui/label", () => ({ Label: (props: ComponentProps<"label">) => <label {...props} /> }));

beforeEach(() => {
  HTMLElement.prototype.hasPointerCapture = vi.fn(() => false);
  HTMLElement.prototype.setPointerCapture = vi.fn();
  HTMLElement.prototype.releasePointerCapture = vi.fn();
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

type Answer = () => Response | Promise<Response>;
/** Answers each call in turn from `answers`, then repeats the last. */
function stubFetch(...answers: Answer[]) {
  let call = 0;
  const fetchMock = vi.fn(async () => answers[Math.min(call++, answers.length - 1)]());
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
const dropped: Answer = () => Promise.reject(new TypeError("Failed to fetch"));
const json = (body: unknown, status = 200): Answer => () => Response.json(body, { status });
const unreadableOk: Answer = () => new Response("<html>not json</html>", { status: 200 });

// ---------------------------------------------------------------- move

const anchor = { allocationId: "alloc-1", guestName: "Ada Guest", stayDate: "2026-08-01", destinationBedId: "bed-2", destinationLabel: "Room Two / Bed B" };
const movePreview = (overrides: Record<string, unknown> = {}) => ({
  digestVersion: "v1",
  digest: "v1:move-preview",
  scope: "ALLOCATION_NIGHT",
  anchor: { allocationId: anchor.allocationId, guestName: anchor.guestName, stayDate: anchor.stayDate },
  destination: { bedId: anchor.destinationBedId, label: anchor.destinationLabel, available: true },
  resolvedRowCount: 1,
  changedRowCount: 1,
  unchangedRowCount: 0,
  approvedToDraftCount: 0,
  changed: [{ allocationId: "alloc-1", stayDate: anchor.stayDate, source: "AUTO", approved: false, sourceRoomName: "Room One", sourceBedName: "Bed A" }],
  unchanged: [],
  promotions: [],
  conflicts: [],
  ...overrides,
});
function renderMove() {
  render(
    <BedAllocationMoveDialog
      open
      onOpenChange={vi.fn()}
      anchor={anchor}
      canEdit
      onApplied={vi.fn()}
      announcePolite={vi.fn()}
      announceAssertive={vi.fn()}
    />,
  );
}
const APPLY_FALLBACK = "The move could not be completed. Reload the board and check the allocations before trying again.";
async function applyMove() {
  await screen.findByText(/1 changing, 0 unchanged, 1 total/);
  fireEvent.click(screen.getByRole("button", { name: "Confirm move" }));
}

describe("previewing a bed move", () => {
  it.each(loadRefusalCases("Failed to preview allocation move", MOVE_PREVIEW_FORBIDDEN))("%s", async (_n, answer, expected) => {
    stubFetch(answer);
    renderMove();
    expect(await screen.findByText(expected)).toBeInTheDocument();
    expect(screen.queryByText(/Forbidden/)).not.toBeInTheDocument();
  });
  it("names the permission the preview route needs: Bookings view", () => {
    expect(MOVE_PREVIEW_FORBIDDEN).toMatch(/Bookings view access is required/);
  });
});

describe("applying a bed move", () => {
  it.each(contendedRefusalCases(APPLY_FALLBACK))("%s", async (_n, answer, expected) => {
    stubFetch(json(movePreview()), answer);
    renderMove();
    await applyMove();
    expect(await screen.findByText(expected)).toBeInTheDocument();
  });
  it("a stale preview still shows the refreshed details, read from the code and not the sentence", async () => {
    stubFetch(
      json(movePreview()),
      json(
        { error: "The move target is no longer available. Review the refreshed preview.", code: "STALE_PREVIEW", refreshedPreview: movePreview() },
        409,
      ),
    );
    renderMove();
    await applyMove();
    expect(await screen.findByText("Review refreshed details")).toBeInTheDocument();
    expect(screen.getByText("The move target is no longer available. Review the refreshed preview.")).toBeInTheDocument();
  });
  it("a 403 that carries the stale code is a refusal, never the refresh question", async () => {
    stubFetch(json(movePreview()), json({ error: "Forbidden", code: "STALE_PREVIEW", refreshedPreview: movePreview() }, 403));
    renderMove();
    await applyMove();
    expect(await screen.findByText(ADMIN_FORBIDDEN_SAVE_REASON)).toBeInTheDocument();
    expect(screen.queryByText("Review refreshed details")).not.toBeInTheDocument();
  });
  it.each([
    ["a dropped connection", dropped],
    ["a success reply that cannot be read", unreadableOk],
  ])("%s says the move could not be confirmed", async (_n, answer) => {
    stubFetch(json(movePreview()), answer);
    renderMove();
    await applyMove();
    expect(await screen.findByText(MOVE_UNCONFIRMED)).toBeInTheDocument();
    expect(screen.queryByText(/Failed to fetch|No allocation changed/)).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------- removal

const removalAnchor = {
  allocations: [{ allocationId: "alloc-a1", bookingId: "booking-a", bookingGuestId: "guest-a", lodgeId: "lodge-a", stayDate: "2026-08-01" }],
  lodgeId: "lodge-a",
  lodgeName: "Lodge Alpha",
  window: { from: "2026-08-01", to: "2026-08-03" },
  guestName: "Ada Guest",
  initialScope: "ALLOCATION" as const,
  initialCategories: ["AUTO_DRAFT" as const],
};
const removalPreview = () => ({
  digestVersion: "v1",
  digest: "v1:alloc-a1",
  scope: { type: "ALLOCATION", ...removalAnchor.allocations[0] },
  context: {
    lodgeId: "lodge-a",
    lodgeName: "Lodge Alpha",
    from: "2026-08-01",
    to: "2026-08-01",
    bookingId: "booking-a",
    bookingGuestId: "guest-a",
    guestName: "Ada Guest",
    anchorNight: "2026-08-01",
  },
  categories: { AUTO_DRAFT: 1, MANUAL_DRAFT: 0, APPROVED: 0 },
  matchedRowCount: 1,
  affectedBookingCount: 1,
  affectedNights: ["2026-08-01"],
  promotions: [],
  reopenedBookings: [],
});
const renderRemoval = () =>
  render(<BedAllocationRemovalDialog open onOpenChange={vi.fn()} anchor={removalAnchor} canEdit onApplied={vi.fn()} />);
const alertText = (expected: string) =>
  waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(expected));

describe("previewing a bed allocation removal", () => {
  it.each(loadRefusalCases("Removal preview failed", REMOVAL_PREVIEW_FORBIDDEN))("%s", async (_n, answer, expected) => {
    stubFetch(answer);
    renderRemoval();
    fireEvent.click(screen.getByRole("button", { name: "Preview removal" }));
    await alertText(expected);
    expect(screen.getByRole("alert")).not.toHaveTextContent("Forbidden");
  });
});

describe("applying a bed allocation removal", () => {
  it.each(contendedRefusalCases("Removal failed"))("%s", async (_n, answer, expected) => {
    stubFetch(json(removalPreview()), answer);
    renderRemoval();
    fireEvent.click(screen.getByRole("button", { name: "Preview removal" }));
    await screen.findByText(/matching allocation/);
    fireEvent.click(screen.getByRole("button", { name: "Remove reviewed allocations" }));
    await alertText(expected);
    expect(screen.getByRole("alert")).not.toHaveTextContent("Forbidden");
  });
});

// ---------------------------------------------------------------- range

const rangeTarget = {
  bookingGuestId: "guest-1",
  bookingId: "booking-1",
  guestName: "Range Guest",
  memberName: "Range Member",
  bedId: "bed-1",
  fromDate: "2026-06-01",
  toDate: "2026-06-06",
};
const renderRange = () =>
  render(
    <ClubIdentityProvider value={clubIdentity}>
      <BedRangeAssignDialog
        open
        onOpenChange={vi.fn()}
        target={rangeTarget}
        bedOptionGroups={[{ roomId: "room-1", roomName: "Room One", beds: [{ id: "bed-1", bedName: "Bed One" }] }]}
        canEdit
        onAssigned={vi.fn()}
      />
    </ClubIdentityProvider>,
  );
const assignRange = () => fireEvent.click(screen.getByRole("button", { name: /^Assign 5 nights$/ }));

describe("assigning a bed range", () => {
  it.each(contendedRefusalCases("Failed to assign the range"))("%s", async (_n, answer, expected) => {
    stubFetch(answer);
    renderRange();
    assignRange();
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith(expected));
  });
  it("a refused range still shows the report of what blocked it", async () => {
    stubFetch(
      json(
        {
          error: "Nothing was written: some nights in that range are blocked.",
          result: {
            applied: false,
            partialByConsent: false,
            bookingId: "booking-1",
            bookingGuestId: "guest-1",
            guestName: "Range Guest",
            bedId: "bed-1",
            bedName: "Bed One",
            roomName: "Room One",
            fromDate: "2026-06-01",
            toDate: "2026-06-06",
            requestedNights: 5,
            freeNights: ["2026-06-01"],
            writtenNights: [],
            refusals: [{ stayDate: "2026-06-02", category: "BED_TAKEN", detail: "Taken" }],
          },
        },
        409,
      ),
    );
    renderRange();
    assignRange();
    expect(await screen.findByRole("button", { name: /^Assign the 1 free night/ })).toBeInTheDocument();
    expect(toastMocks.error).not.toHaveBeenCalled();
  });
  it.each([
    ["a dropped connection", dropped],
    ["a success reply that cannot be read", unreadableOk],
    ["a success reply with no result", json({ ok: true })],
  ])("%s says the range could not be confirmed", async (_n, answer) => {
    stubFetch(answer);
    renderRange();
    assignRange();
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith(RANGE_UNCONFIRMED));
  });
});

// ---------------------------------------------------------------- panel

const panelPayload = () => ({
  range: { fromDate: "2026-06-01", toDate: "2026-06-04" },
  rooms: [{ id: "room-1", name: "Room One", sortOrder: 1, active: true, beds: [{ id: "bed-1", name: "Bed One", sortOrder: 1, active: true }] }],
  bookings: [
    {
      id: "booking-1",
      status: "CONFIRMED",
      memberName: "Ada Member",
      wholeLodgeHold: false,
      overlapsExclusiveHold: false,
      guests: [{ id: "guest-1", stayStart: "2026-06-01", stayEnd: "2026-06-04" }],
    },
  ],
  allocations: [
    {
      id: "alloc-1",
      bookingId: "booking-1",
      bookingGuestId: "guest-1",
      guestName: "Ada Guest",
      guestAgeTier: "ADULT",
      roomName: "Room One",
      bedId: "bed-1",
      bedName: "Bed One",
      stayDate: "2026-06-01",
      source: "MANUAL",
      approvedAt: null,
      approvedByName: null,
    },
  ],
  unallocatedGuestNights: [],
  exclusiveHolds: [],
});
const renderPanel = () =>
  render(
    <ClubIdentityProvider value={clubIdentity}>
      <BookingBedAllocationPanel
        bookingId="booking-1"
        lodgeId="lodge-1"
        lodgeName="Test Lodge"
        memberName="Ada Member"
        checkIn="2026-06-01"
        checkOut="2026-06-04"
        wholeLodgeHold={false}
        bookingStatus="CONFIRMED"
        isDeleted={false}
        canHoldBeds
        guests={[{ id: "guest-1", name: "Ada Guest" }]}
      />
    </ClubIdentityProvider>,
  );
const confirmBeds = async () => fireEvent.click(await screen.findByRole("button", { name: "Confirm draft beds" }));

describe("a booking's bed panel", () => {
  it.each(loadRefusalCases("Failed to load bed allocation", BOOKING_BEDS_VIEW_FORBIDDEN))("loading: %s", async (_n, answer, expected) => {
    stubFetch(answer);
    renderPanel();
    expect(await screen.findByText(expected)).toBeInTheDocument();
  });
  it("names the permission the board read needs: Bookings view", () => {
    expect(BOOKING_BEDS_VIEW_FORBIDDEN).toMatch(/Bookings view access is required/);
  });
  it.each(contendedRefusalCases("Failed to confirm beds"))("confirming: %s", async (_n, answer, expected) => {
    stubFetch(json(panelPayload()), answer);
    renderPanel();
    await confirmBeds();
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith(expected));
  });
  it.each([
    ["a dropped connection", dropped],
    ["a success reply that cannot be read", unreadableOk],
  ])("confirming: %s says the beds could not be confirmed", async (_n, answer) => {
    stubFetch(json(panelPayload()), answer);
    renderPanel();
    await confirmBeds();
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith(PANEL_CONFIRM_BEDS_UNCONFIRMED));
  });
});
