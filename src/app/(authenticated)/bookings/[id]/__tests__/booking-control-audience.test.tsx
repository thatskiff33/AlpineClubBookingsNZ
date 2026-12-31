// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import type { ComponentProps, ReactElement } from "react";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/lib/waitlist", () => ({ WAITLIST_OFFER_HOURS: 48 }));
vi.mock("../_components/internet-banking-payment-card", () => ({ InternetBankingPaymentCard: () => null }));

import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { ADMIN_CANCEL_PREVIEW_FORBIDDEN } from "@/components/booking-control-refusals";
import { ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE } from "@/hooks/use-admin-area-edit-access";
import { bindClubFormat } from "@/lib/club-format-bound";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { render } from "@/lib/__tests__/support/club-time-render";
import { bareForbiddenReply } from "@/lib/__tests__/support/failed-write-cases";
import {
  MEMBER_BOOKING_CHANGE_FORBIDDEN,
  MEMBER_CANCEL_PREVIEW_FORBIDDEN,
  MEMBER_REQUEST_FORBIDDEN,
} from "@/lib/member-refusal-copy";
import { BookingLifecycleActions } from "../_components/booking-lifecycle-actions";
import { BookingNotesAndHistory } from "../_components/booking-notes-and-history";
import { BookingPaymentCards } from "../_components/booking-payment-cards";
import { BookingStayPreferences } from "../_components/booking-stay-preferences";
import { resolveBookingDetailViewer } from "../_lib/booking-detail-viewer";

/**
 * The booking page is where its controls learn who is reading a refusal
 * (#5347). The viewer is resolved for real, then each control is drawn by the
 * component the page uses, so neither the rule nor the hand-over can drift.
 */
const OWNER_ID = "owner-1";
const booking = {
  id: "bk-1",
  memberId: OWNER_ID,
  member: { id: OWNER_ID, firstName: "Ada", lastName: "Owner" },
  organisationId: null,
  organisation: null,
  lodge: { name: "Lodge" },
  guests: [{ memberId: "guest-1", consentStatus: "ACCEPTED", nights: [] }],
  notes: "",
  expectedArrivalTime: null,
  finalPriceCents: 0,
  payment: null,
  status: "DRAFT",
} as never;

const viewerFor = (id: string, role: string) =>
  resolveBookingDetailViewer({
    session: { user: { id, role: role === "ADMIN" ? "ADMIN" : "MEMBER", accessRoles: [{ role }] } } as never,
    booking,
  });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("who the booking page words a refusal for", () => {
  it.each([
    ["the owner", OWNER_ID, "USER", "member"],
    ["an owner who is also a Booking Officer", OWNER_ID, "ADMIN_BOOKINGS", "member"],
    ["an owner who is also a Full Admin", OWNER_ID, "ADMIN", "member"],
    ["a guest on the booking", "guest-1", "USER", "member"],
    ["a read-only admin, who is shown no control to save with", "readonly-1", "ADMIN_READONLY", "member"],
    ["a Booking Officer acting for the member", "officer-1", "ADMIN_BOOKINGS", "admin"],
    ["a Full Admin acting for the member", "admin-1", "ADMIN", "admin"],
  ])("%s", (_who, id, role, audience) => {
    expect(viewerFor(id, role).refusalAudience).toBe(audience);
  });
});

type Viewer = ReturnType<typeof viewerFor>;

type LifecycleProps = ComponentProps<typeof BookingLifecycleActions>;

/** The lifecycle card, with the one control its test is about switched on. */
const lifecycle = (
  viewer: Viewer,
  shown: Partial<LifecycleProps> & { status?: string; canCancel?: boolean; maxRefundableCents?: number },
) => {
  const { status = "DRAFT", canCancel = false, maxRefundableCents = 0, ...props } = shown;
  return (
    <BookingLifecycleActions
      booking={{ ...(booking as object), status, refundRequests: [], payment: { status: "SUCCEEDED" } } as never}
      viewer={viewer}
      access={{ canCancel } as never}
      payment={{ maxRefundableCents, appealCardRefundOwedCents: 0 } as never}
      messages={{} as never}
      canDeleteDraft={false}
      canSoftDeleteCancelled={false}
      backHref="/bookings"
      money={bindClubFormat(CLUB_FORMAT_TEST)}
      {...props}
    />
  );
};

const CONTROLS: Array<{
  name: string;
  draw: (viewer: Viewer) => ReactElement;
  act: () => void | Promise<void>;
  admin: string;
  member: string;
}> = [
  {
    name: "notes",
    draw: (viewer) => (
      <BookingNotesAndHistory
        booking={booking}
        viewer={viewer}
        club={{} as never}
        access={{ canCancel: true } as never}
        history={{ bookingHistory: [], moneyReconciliation: { visibility: "WITHHELD" } } as never}
      />
    ),
    act: () => {
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "Late" } });
      fireEvent.click(screen.getByRole("button", { name: "Save Notes" }));
    },
    admin: ADMIN_FORBIDDEN_SAVE_REASON,
    member: MEMBER_BOOKING_CHANGE_FORBIDDEN,
  },
  {
    name: "arrival time",
    draw: (viewer) => (
      <BookingStayPreferences
        booking={booking}
        viewer={viewer}
        access={{ showArrivalTime: true, editPolicy: { mode: "future" } } as never}
        memberArrivalInstructions={null}
      />
    ),
    act: () => {
      fireEvent.change(screen.getByLabelText("Expected arrival time"), { target: { value: "17:30" } });
      fireEvent.click(screen.getByRole("button", { name: "Save arrival time" }));
    },
    admin: ADMIN_FORBIDDEN_SAVE_REASON,
    member: MEMBER_BOOKING_CHANGE_FORBIDDEN,
  },
  {
    name: "draft confirm",
    draw: (viewer) => (
      <BookingPaymentCards
        booking={booking}
        waitlistPlace={{ position: null, pausedReason: null }}
        club={{} as never}
        money={bindClubFormat(CLUB_FORMAT_TEST)}
        viewer={viewer}
        access={{ isDraft: true } as never}
        party={{} as never}
        payment={{} as never}
        messages={{} as never}
      />
    ),
    act: () => fireEvent.click(screen.getByRole("button", { name: "Confirm Booking" })),
    admin: ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE,
    member: MEMBER_BOOKING_CHANGE_FORBIDDEN,
  },
  {
    name: "cancel",
    draw: (viewer) => lifecycle(viewer, { canCancel: true }),
    act: () => fireEvent.click(screen.getByRole("button", { name: /^Cancel/ })),
    admin: ADMIN_CANCEL_PREVIEW_FORBIDDEN,
    member: MEMBER_CANCEL_PREVIEW_FORBIDDEN,
  },
  {
    name: "draft delete",
    draw: (viewer) => lifecycle(viewer, { canDeleteDraft: true }),
    act: async () => {
      fireEvent.click(screen.getByRole("button", { name: "Delete Draft" }));
      fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    },
    admin: ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE,
    member: MEMBER_BOOKING_CHANGE_FORBIDDEN,
  },
  {
    name: "cancelled booking delete",
    draw: (viewer) => lifecycle(viewer, { canSoftDeleteCancelled: true }),
    act: () => {
      fireEvent.change(screen.getByLabelText("Deletion reason"), { target: { value: "Entered twice" } });
      fireEvent.click(screen.getByRole("button", { name: "Delete Cancelled Booking" }));
    },
    admin: ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE,
    member: MEMBER_BOOKING_CHANGE_FORBIDDEN,
  },
  {
    name: "refund appeal",
    draw: (viewer) => lifecycle(viewer, { status: "CANCELLED", maxRefundableCents: 5000 }),
    act: async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Request Refund Appeal" }));
      fireEvent.change(screen.getByLabelText("Reason for appeal"), { target: { value: "The road was closed." } });
      fireEvent.click(screen.getByRole("button", { name: "Submit Appeal" }));
    },
    admin: ADMIN_FULL_ADMIN_FORBIDDEN_SAVE_SENTENCE,
    member: MEMBER_REQUEST_FORBIDDEN,
  },
];

describe.each(CONTROLS)("the booking page's $name control", ({ draw, act, admin, member }) => {
  it.each([
    ["an officer", viewerFor("admin-1", "ADMIN"), admin, member],
    ["the owner", viewerFor(OWNER_ID, "USER"), member, admin],
  ])("words a bare refusal for %s", async (_who, viewer, shown, notShown) => {
    vi.stubGlobal("fetch", vi.fn(async () => bareForbiddenReply()));
    render(draw(viewer));
    await act();

    expect(await screen.findByText(shown)).toBeInTheDocument();
    expect(screen.queryByText(notShown)).not.toBeInTheDocument();
  });
});

describe("a draft an officer still has to decide (ALP-1283)", () => {
  const drawn = (finalPriceCents: number, adminReviewStatus: string) =>
    render(
      <BookingPaymentCards
        booking={{ ...(booking as object), finalPriceCents, draftExpiresAt: null, requiresAdminReview: true, adminReviewStatus } as never}
        waitlistPlace={{ position: null, pausedReason: null }}
        club={{} as never}
        money={bindClubFormat(CLUB_FORMAT_TEST)}
        viewer={viewerFor(OWNER_ID, "USER")}
        access={{ isDraft: true } as never}
        party={{} as never}
        payment={{} as never}
        messages={{} as never}
      />,
    ).container.textContent;

  it.each([["a free one", 0, "Confirm Booking"], ["a priced one", 30_000, "Complete Booking"]])(
    "offers its owner no way to finish %s until it is approved", (_name, cents, card) => {
      expect(drawn(cents, "PENDING")).toBe("");
      expect(drawn(cents, "APPROVED")).toContain(card);
    });
});
