// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditBookingPanel } from "@/components/edit-booking-panel";

// #2104, ALP-1353: the member edit panel must collect the reason the modify route
// requires when a child would have a night with no adult: when the edit preview
// says so, naming the nights, and when only the save does
// (REVIEW_JUSTIFICATION_REQUIRED).

const routerRefresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: routerRefresh, push: vi.fn() }),
}));

const BOOKING_ID = "bk-2104";

type FetchCall = { url: string; method: string; body: unknown };
let fetchCalls: FetchCall[];

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const OK_QUOTE = {
  newTotalPriceCents: 5000,
  newDiscountCents: 0,
  newPromoAdjustmentCents: 0,
  newFinalPriceCents: 5000,
  priceDiffCents: 0,
  changeFeeCents: 0,
  netChargeCents: 0,
  settlementOptions: null,
  capacityAvailable: true,
  promoStillValid: true,
  promoValidation: null,
  itemizedChanges: [],
};

/** What the preview says about the children's nights, for the edit it was asked about. */
let previewed: {
  needsReason: boolean; nights: string[]; children: Array<{ name: string; nights: string[] }>; savingApproves?: boolean; otherHalfNotice?: string | null;
} | null;
const UNCOVERED = { needsReason: true, nights: ["2026-09-02"], children: [{ name: "Kai Kid", nights: ["2026-09-02"] }] };

// modifyResponse lets each test decide what PUT /modify returns.
let modifyResponse: () => Response;

function installFetch() {
  fetchCalls = [];
  modifyResponse = () => jsonResponse({ ok: true });
  global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    let parsedBody: unknown = undefined;
    if (typeof init?.body === "string") {
      try {
        parsedBody = JSON.parse(init.body);
      } catch {
        parsedBody = init.body;
      }
    }
    fetchCalls.push({ url, method, body: parsedBody });

    if (url.includes("/api/members/family")) {
      return jsonResponse({ familyMembers: [], partnerSharingCandidates: [] });
    }
    if (url.includes("/api/age-tier-settings")) {
      return jsonResponse({ settings: [] });
    }
    if (url.includes("/modify-quote")) {
      return jsonResponse({ ...OK_QUOTE, ...(previewed ? { adultSupervision: previewed } : {}) });
    }
    if (url.endsWith(`/api/bookings/${BOOKING_ID}/modify`)) {
      return modifyResponse();
    }
    return jsonResponse({});
  }) as unknown as typeof fetch;
}

type GuestSeed = {
  id: string;
  firstName: string;
  lastName: string;
  ageTier: string;
  isMember?: boolean;
};

function makeBooking(
  guests: GuestSeed[],
  overrides: Record<string, unknown> = {},
) {
  return {
    id: BOOKING_ID,
    checkIn: "2026-09-01",
    checkOut: "2026-09-03",
    guests: guests.map((g) => ({
      id: g.id,
      firstName: g.firstName,
      lastName: g.lastName,
      ageTier: g.ageTier,
      isMember: g.isMember ?? true,
      memberId: null,
      stayStart: null,
      stayEnd: null,
      nights: null,
      priceCents: 5000,
    })),
    viewerRole: "MEMBER",
    finalPriceCents: 10000,
    totalPriceCents: 10000,
    discountCents: 0,
    promoAdjustmentCents: 0,
    promo: null,
    canEditNonMemberGuestNames: true,
    canFixNonMemberGuestNameTypos: true,
    editPolicy: {
      mode: "future" as const,
      today: "2026-08-01",
      editableFrom: null,
      checkInEditable: true,
      adminOverrideAvailable: false,
    },
    requiresAdminReview: false,
    adminReviewStatus: null,
    ...overrides,
  };
}

const JUSTIFICATION_LABEL = /Why is no adult staying with a child/i;

function reviewField() {
  return screen.queryByLabelText(JUSTIFICATION_LABEL);
}

function removeButtons() {
  return screen.getAllByRole("button", { name: "Remove" });
}

async function waitForSaveEnabled() {
  const saveButton = screen.getByRole("button", { name: "Save Changes" });
  await waitFor(() => expect(saveButton).not.toBeDisabled(), { timeout: 2500 });
  return saveButton;
}

function modifyPutCalls() {
  return fetchCalls.filter(
    (c) => c.method === "PUT" && c.url.endsWith(`/api/bookings/${BOOKING_ID}/modify`),
  );
}

beforeEach(() => {
  previewed = UNCOVERED;
  installFetch();
  routerRefresh.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("EditBookingPanel — no-adult review justification (#2104)", () => {
  it("asks for the reason once the preview names a child's uncovered night, and lists it", async () => {
    render(
      <EditBookingPanel
        booking={makeBooking([
          { id: "g1", firstName: "Ada", lastName: "Adult", ageTier: "ADULT" },
          { id: "g2", firstName: "Kai", lastName: "Kid", ageTier: "CHILD" },
        ])}
        onDone={vi.fn()}
      />,
    );

    expect(reviewField()).toBeNull();
    fireEvent.click(removeButtons()[0]);
    await waitFor(() => expect(reviewField()).not.toBeNull());
    expect(screen.getByText(/Kai Kid: .*2 Sep/)).toBeInTheDocument();
    // The box is read out with the nights it is about, and with its error once there is one.
    const nights = screen.getByText(/Kai Kid: .*2 Sep/).closest("ul")!.id;
    expect(reviewField()).toHaveAttribute("aria-describedby", nights);
    fireEvent.click(await waitForSaveEnabled());
    await waitFor(() => expect(reviewField()).toHaveAttribute("aria-describedby", `${nights} edit-review-justification-error`));
  });

  it("blocks the save with an inline error and no PUT when the reason is empty", async () => {
    render(
      <EditBookingPanel
        booking={makeBooking([
          { id: "g1", firstName: "Ada", lastName: "Adult", ageTier: "ADULT" },
          { id: "g2", firstName: "Kai", lastName: "Kid", ageTier: "CHILD" },
        ])}
        onDone={vi.fn()}
      />,
    );

    fireEvent.click(removeButtons()[0]);
    const saveButton = await waitForSaveEnabled();
    await waitFor(() => expect(reviewField()).not.toBeNull());

    fireEvent.click(saveButton);

    await waitFor(() =>
      expect(
        screen.getByText(/Please add a reason so an admin can review/i),
      ).toBeTruthy(),
    );
    expect(modifyPutCalls()).toHaveLength(0);
  });

  it("sends memberReviewJustification in the PUT body when a reason is supplied", async () => {
    const onDone = vi.fn();
    render(
      <EditBookingPanel
        booking={makeBooking([
          { id: "g1", firstName: "Ada", lastName: "Adult", ageTier: "ADULT" },
          { id: "g2", firstName: "Kai", lastName: "Kid", ageTier: "CHILD" },
        ])}
        onDone={onDone}
      />,
    );

    fireEvent.click(removeButtons()[0]);
    const saveButton = await waitForSaveEnabled();

    fireEvent.change(await screen.findByLabelText(JUSTIFICATION_LABEL), {
      target: { value: "Grandparent is collecting them each night." },
    });
    fireEvent.click(saveButton);

    await waitFor(() => expect(modifyPutCalls()).toHaveLength(1));
    const body = modifyPutCalls()[0].body as Record<string, unknown>;
    expect(body.memberReviewJustification).toBe(
      "Grandparent is collecting them each night.",
    );
    await waitFor(() => expect(onDone).toHaveBeenCalled());
  });

  it("reveals the field reactively when the server returns REVIEW_JUSTIFICATION_REQUIRED", async () => {
    // The preview found nothing, so the field starts hidden: only the save's
    // answer reveals it.
    previewed = null;
    modifyResponse = () =>
      jsonResponse(
        {
          error:
            "With this change a child would stay a night with no adult who has agreed to come. Give a reason so an officer can look at it, then try again.",
          code: "REVIEW_JUSTIFICATION_REQUIRED",
        },
        400,
      );

    render(
      <EditBookingPanel
        booking={makeBooking([
          { id: "g1", firstName: "Ada", lastName: "Adult", ageTier: "ADULT" },
          { id: "g2", firstName: "Bea", lastName: "Adult", ageTier: "ADULT" },
        ])}
        onDone={vi.fn()}
      />,
    );

    expect(reviewField()).toBeNull();
    fireEvent.click(removeButtons()[0]);
    const saveButton = await waitForSaveEnabled();

    expect(reviewField()).toBeNull();
    fireEvent.click(saveButton);

    await waitFor(() => expect(reviewField()).not.toBeNull());
    expect(
      screen.getByText(/Give a reason so an officer can look|Please add a reason/i),
    ).toBeTruthy();
  });

  it("asks an officer for nothing, but shows them the nights their save approves", async () => {
    render(
      <EditBookingPanel
        booking={makeBooking(
          [
            { id: "g1", firstName: "Ada", lastName: "Adult", ageTier: "ADULT" },
            { id: "g2", firstName: "Kai", lastName: "Kid", ageTier: "CHILD" },
          ],
          { viewerRole: "ADMIN" },
        )}
        canAdminOverride
        onDone={vi.fn()}
      />,
    );

    fireEvent.click(removeButtons()[0]);
    expect(await screen.findByText(/Saving records that you approved these nights/)).toBeInTheDocument();
    expect(screen.getByText(/Kai Kid: .*2 Sep/)).toBeInTheDocument();
    expect(reviewField()).toBeNull();
  });

  const party = (overrides: Record<string, unknown> = {}) => makeBooking([
    { id: "g1", firstName: "Ada", lastName: "Adult", ageTier: "ADULT" },
    { id: "g2", firstName: "Kai", lastName: "Kid", ageTier: "CHILD" },
  ], overrides);

  it("asks an officer who is taking themselves off, whose save approves nothing", async () => {
    previewed = { ...UNCOVERED, savingApproves: false };
    render(<EditBookingPanel booking={party({ viewerRole: "ADMIN" })} canAdminOverride onDone={vi.fn()} />);
    fireEvent.click(removeButtons()[0]);
    await waitFor(() => expect(reviewField()).not.toBeNull());
    expect(screen.queryByText(/Saving records that you approved these nights/)).toBeNull();
  });

  it("shows an officer the nights on a corrected name too, which can settle a review nobody was asked for", async () => {
    render(<EditBookingPanel booking={makeBooking([{ id: "g2", firstName: "Kai", lastName: "Kid", ageTier: "CHILD", isMember: false }], { viewerRole: "ADMIN" })} canAdminOverride onDone={vi.fn()} />);
    fireEvent.change(screen.getByDisplayValue("Kai"), { target: { value: "Kaia" } });
    expect(await screen.findByText(/Saving records that you approved these nights/, undefined, { timeout: 2500 })).toBeInTheDocument();
    expect(screen.getByText(/Kai Kid: .*2 Sep/)).toBeInTheDocument();
  });

  it("says what a change does to the other half of a split booking, and says it again only if the save's answer differs", async () => {
    const notice = "This change leaves a child on the other part of this booking with no adult on 2 Sept 2026.";
    previewed = { needsReason: false, nights: [], children: [], otherHalfNotice: notice };
    modifyResponse = () => jsonResponse({ otherHalfNotice: notice });
    const onDone = vi.fn();
    const { unmount } = render(<EditBookingPanel booking={party()} onDone={onDone} />);
    fireEvent.click(removeButtons()[0]);
    expect(await screen.findByText(notice)).toBeInTheDocument();
    fireEvent.click(await waitForSaveEnabled());
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    unmount();

    previewed = null;
    render(<EditBookingPanel booking={party()} onDone={onDone} />);
    fireEvent.click(removeButtons()[0]);
    fireEvent.click(await waitForSaveEnabled());
    expect(await screen.findByText(notice)).toBeInTheDocument();
    expect(screen.getByText("Your change is saved")).toBeInTheDocument();
    expect(onDone).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(onDone).toHaveBeenCalledTimes(2);
  });

  it("does not re-prompt when the preview says the open review already covers it", async () => {
    previewed = { ...UNCOVERED, needsReason: false };
    render(
      <EditBookingPanel
        booking={makeBooking(
          [
            { id: "g1", firstName: "Ada", lastName: "Adult", ageTier: "ADULT" },
            { id: "g2", firstName: "Kai", lastName: "Kid", ageTier: "CHILD" },
          ],
          { requiresAdminReview: true, adminReviewStatus: "PENDING" },
        )}
        onDone={vi.fn()}
      />,
    );

    fireEvent.click(removeButtons()[0]);
    await waitForSaveEnabled();
    expect(reviewField()).toBeNull();
  });
});
