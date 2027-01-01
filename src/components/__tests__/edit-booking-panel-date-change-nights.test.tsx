// @vitest-environment jsdom
/**
 * ALP-1311: with "Multiple date ranges" on, the booking editor sends each
 * guest's nights, and the server takes the booking's dates from those nights.
 * So a change of Check-in or Check-out has to reach the nights, or the typed
 * dates are dropped and the booking keeps, prices and holds beds on nights the
 * person took out.
 *
 * Frozen clock discipline: September 2026 lodge nights, after the 2026-07-01
 * freeze; the edit policy's own `today` is fixed.
 */
import "@testing-library/jest-dom/vitest";
import { act } from "react";
import { render, screen, fireEvent, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditBookingPanel } from "@/components/edit-booking-panel";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

const BOOKING_ID = "bk-1311";

type StayBody = {
  checkIn?: string;
  checkOut?: string;
  guestStayRanges?: Array<{ guestId: string; nights: string[] }>;
  addGuests?: Array<{ nights?: string[] }>;
};

const quoteBodies: StayBody[] = [];
const saveBodies: StayBody[] = [];

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function installFetch(delay?: Promise<void>) {
  quoteBodies.length = 0;
  saveBodies.length = 0;
  global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as StayBody) : {};
    if (url.includes("/api/members/family")) return jsonResponse({ familyMembers: [], partnerSharingCandidates: [] });
    if (url.includes("/api/age-tier-settings")) return jsonResponse({ settings: [] });
    if (url.includes("/api/promo-codes/guest-codes")) return jsonResponse({ multiPromoCodes: false, guests: [] });
    if (url.includes("/modify-quote")) {
      quoteBodies.push(body);
      await delay;
      return jsonResponse({
        newTotalPriceCents: 25000,
        newDiscountCents: 0,
        newPromoAdjustmentCents: 0,
        newFinalPriceCents: 25000,
        priceDiffCents: 0,
        changeFeeCents: 0,
        netChargeCents: 0,
        settlementOptions: null,
        capacityAvailable: true,
        promoStillValid: true,
        promoCoverage: null,
        promoChangeNotApplied: null,
        promoValidation: null,
        itemizedChanges: [],
      });
    }
    if (url.endsWith(`/api/bookings/${BOOKING_ID}/modify`)) {
      saveBodies.push(body);
      return jsonResponse({ booking: { id: BOOKING_ID } });
    }
    return jsonResponse({});
  }) as unknown as typeof fetch;
}

function guest(id: string, firstName: string, nights: string[]) {
  return {
    id,
    firstName,
    lastName: "Hughes",
    ageTier: "ADULT",
    isMember: true,
    memberId: `member-${id}`,
    stayStart: "2026-09-01",
    stayEnd: "2026-09-04",
    nights,
    priceCents: 5000 * nights.length,
  };
}

/** Ann's gap on the 2nd switches the grid on by itself (#713); Cal stays every night. */
const ann = guest("ann", "Ann", ["2026-09-01", "2026-09-03"]);
const cal = guest("cal", "Cal", ["2026-09-01", "2026-09-02", "2026-09-03"]);

function renderPanel(guests: Array<ReturnType<typeof guest>>, mode: "future" | "in-progress" | "override" = "future") {
  render(
    <EditBookingPanel
      booking={{
        id: BOOKING_ID,
        checkIn: "2026-09-01",
        checkOut: "2026-09-04",
        guests,
        viewerRole: mode === "override" ? "ADMIN" : "MEMBER",
        finalPriceCents: 25000,
        totalPriceCents: 25000,
        discountCents: 0,
        promoAdjustmentCents: 0,
        promo: null,
        canEditNonMemberGuestNames: true,
        canFixNonMemberGuestNameTypos: true,
        editPolicy: {
          mode: mode === "override" ? "future" : mode,
          today: mode === "in-progress" ? "2026-09-02" : "2026-08-01",
          editableFrom: mode === "in-progress" ? "2026-09-03" : null,
          checkInEditable: mode !== "in-progress",
          adminOverrideAvailable: mode === "override",
        },
        requiresAdminReview: false,
        adminReviewStatus: null,
      }}
      canAdminOverride={mode === "override"}
      onDone={vi.fn()}
    />,
  );
}

function typeDates(dates: { checkIn?: string; checkOut?: string }) {
  if (dates.checkIn !== undefined) {
    fireEvent.change(screen.getByLabelText("Check-in"), { target: { value: dates.checkIn } });
  }
  if (dates.checkOut !== undefined) {
    fireEvent.change(screen.getByLabelText("Check-out"), { target: { value: dates.checkOut } });
  }
}

/** The nights the grid shows switched on for one guest. */
function nightButtonsOn(name: string) {
  return screen.queryAllByRole("button", { name: new RegExp(`^Remove .* for ${name} Hughes$`) });
}

function nightsShownOn(name: string) {
  return nightButtonsOn(name).map((button) => button.getAttribute("aria-label"));
}

async function saveAndReadBodies() {
  await waitFor(() => expect(quoteBodies.length).toBeGreaterThan(0), { timeout: 2500 });
  const save = screen.getByRole("button", { name: "Save Changes" });
  await waitFor(() => expect(save).toBeEnabled());
  fireEvent.click(save);
  await waitFor(() => expect(saveBodies).toHaveLength(1));
  return { quote: quoteBodies.at(-1)!, save: saveBodies[0]! };
}

function stays(body: StayBody) {
  return Object.fromEntries((body.guestStayRanges ?? []).map((entry) => [entry.guestId, entry.nights]));
}

beforeEach(() => {
  installFetch();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("EditBookingPanel — new dates reach each guest's nights (ALP-1311)", () => {
  it("quotes and saves a later stay on the typed dates, with no old night", async () => {
    renderPanel([ann, cal]);
    typeDates({ checkIn: "2026-09-10", checkOut: "2026-09-12" });

    const bodies = await saveAndReadBodies();
    for (const body of [bodies.quote, bodies.save]) {
      expect(body).toMatchObject({ checkIn: "2026-09-10", checkOut: "2026-09-12" });
      expect(stays(body)).toEqual({
        ann: ["2026-09-10", "2026-09-11"],
        cal: ["2026-09-10", "2026-09-11"],
      });
    }
  });

  it("keeps a guest's gap when the stay is extended, and shows the nights it sends", async () => {
    renderPanel([ann, cal]);
    typeDates({ checkOut: "2026-09-06" });

    expect(nightsShownOn("Ann")).toHaveLength(4);
    expect(nightsShownOn("Cal")).toHaveLength(5);
    expect(await screen.findByText("New price", {}, { timeout: 2500 })).toBeVisible();
    const bodies = await saveAndReadBodies();
    for (const body of [bodies.quote, bodies.save]) {
      expect(body.checkOut).toBe("2026-09-06");
      expect(stays(body)).toEqual({
        ann: ["2026-09-01", "2026-09-03", "2026-09-04", "2026-09-05"],
        cal: ["2026-09-01", "2026-09-02", "2026-09-03", "2026-09-04", "2026-09-05"],
      });
    }
  });

  it("carries the typed check-out when the only guest has a gap", async () => {
    renderPanel([ann]);
    typeDates({ checkOut: "2026-09-06" });

    const { save } = await saveAndReadBodies();
    expect(save.checkOut).toBe("2026-09-06");
    expect(stays(save)).toEqual({ ann: ["2026-09-01", "2026-09-03", "2026-09-04", "2026-09-05"] });
  });

  it("gives a gap back when the dates return to where they started", () => {
    renderPanel([ann, cal]);
    const before = nightsShownOn("Ann");
    typeDates({ checkIn: "2026-09-10", checkOut: "2026-09-12" });
    typeDates({ checkIn: "2026-09-01", checkOut: "2026-09-04" });
    expect(nightsShownOn("Ann")).toEqual(before);
  });

  it("keeps a night switched off between two changes of date", async () => {
    renderPanel([ann, cal]);
    typeDates({ checkOut: "2026-09-06" });
    fireEvent.click(nightButtonsOn("Cal")[1]!);
    typeDates({ checkOut: "2026-09-05" });

    const { save } = await saveAndReadBodies();
    expect(save.checkOut).toBe("2026-09-05");
    expect(stays(save)).toEqual({
      ann: ["2026-09-01", "2026-09-03", "2026-09-04"],
      cal: ["2026-09-01", "2026-09-03", "2026-09-04"],
    });
  });

  it("refits an added guest's chosen nights too", async () => {
    renderPanel([ann, cal]);
    fireEvent.click(screen.getByRole("button", { name: "+ Add Non-Member Guest" }));
    fireEvent.change(screen.getByLabelText("First Name"), { target: { value: "Dee" } });
    fireEvent.change(screen.getByLabelText("Last Name"), { target: { value: "Hughes" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(nightButtonsOn("Dee")[0]!);
    typeDates({ checkOut: "2026-09-03" });

    const { save } = await saveAndReadBodies();
    expect(save.checkOut).toBe("2026-09-03");
    expect(save.addGuests?.map((added) => added.nights)).toEqual([["2026-09-02"]]);
  });

  it("keeps a tick on the typed dates when the last night is switched off", async () => {
    renderPanel([ann]);
    typeDates({ checkOut: "2026-09-06" });
    fireEvent.click(nightButtonsOn("Ann").at(-1)!);
    expect(nightButtonsOn("Ann")).toHaveLength(3);
    const { save } = await saveAndReadBodies();
    expect(save.checkOut).toBe("2026-09-05");
  });

  it("shows the actual check-in after the first night is unticked", () => {
    renderPanel([ann]);
    fireEvent.click(nightButtonsOn("Ann")[0]!);
    expect(screen.getByText(/Selected nights set check-in to .*3 Sep/i)).toBeVisible();
  });

  it("shows the actual check-out after removing the last guest on the extended nights", async () => {
    renderPanel([cal, { ...ann, nights: ["2026-09-01", "2026-09-02"], stayEnd: "2026-09-03" }]);
    fireEvent.click(screen.getByLabelText("Multiple date ranges"));
    typeDates({ checkOut: "2026-09-06" });
    fireEvent.click(nightButtonsOn("Cal")[1]!);
    fireEvent.click(screen.getAllByRole("button", { name: "Remove" })[0]!);
    expect(screen.getByLabelText("Check-out")).toHaveValue("2026-09-06");
    expect(screen.getByText(/Selected nights set check-out to .*3 Sep/i)).toBeVisible();
    const { quote, save } = await saveAndReadBodies();
    expect(quote.checkOut).toBe("2026-09-03");
    expect(save.checkOut).toBe(quote.checkOut);
  });

  it.each(["before", "after"] as const)(
    "gives a new night to no one who left early, with the longer-staying guest removed %s the dates change",
    async (order) => {
      renderPanel([cal, { ...ann, nights: ["2026-09-01"], stayEnd: "2026-09-02" }]);
      fireEvent.click(screen.getByLabelText("Multiple date ranges"));
      const removeCal = () => fireEvent.click(screen.getAllByRole("button", { name: "Remove" })[0]!);
      if (order === "before") removeCal();
      typeDates({ checkOut: "2026-09-05" });
      if (order === "after") removeCal();
      expect(nightsShownOn("Ann")).toHaveLength(1);
      expect(screen.getByText(/Selected nights set check-out to .*2 Sep/i)).toBeVisible();
      const { quote, save } = await saveAndReadBodies();
      expect(stays(save)).toEqual({ ann: ["2026-09-01"] });
      expect(save.checkOut).toBe("2026-09-02");
      expect(quote.checkOut).toBe(save.checkOut);
    },
  );

  it("disables Save until the quote matches the latest grid payload", async () => {
    renderPanel([ann]);
    typeDates({ checkOut: "2026-09-06" });
    const save = screen.getByRole("button", { name: "Save Changes" });
    await waitFor(() => expect(save).toBeEnabled(), { timeout: 2500 });
    fireEvent.click(nightButtonsOn("Ann")[1]!);
    expect(save).toBeDisabled();
    await waitFor(() => expect(save).toBeEnabled(), { timeout: 2500 });
  });

  it("ignores a price already on its way when a grid date is cleared", async () => {
    let release!: () => void;
    installFetch(new Promise<void>((resolve) => { release = resolve; }));
    renderPanel([ann]);
    typeDates({ checkOut: "2026-09-06" });
    await waitFor(() => expect(quoteBodies).toHaveLength(1), { timeout: 2500 });
    expect(screen.getByText("Calculating price changes...")).toBeVisible();
    typeDates({ checkOut: "" });
    await act(async () => release());
    expect(screen.queryByText("Calculating price changes...")).toBeNull();
    expect(screen.queryByText("New price")).toBeNull();
    expect(screen.getByRole("button", { name: "Save Changes" })).toBeDisabled();
    expect(screen.getByText("Enter both dates to see the price")).toBeVisible();
  });

  it("takes an old refusal off the screen when a grid date is cleared", async () => {
    const answer = global.fetch;
    global.fetch = vi.fn(async (input: unknown, init?: RequestInit) =>
      String(input).includes("/modify-quote")
        ? jsonResponse({ error: "These dates are closed." }, 400)
        : answer(input as RequestInfo, init),
    ) as unknown as typeof fetch;
    renderPanel([ann]);
    typeDates({ checkOut: "2026-09-06" });
    await screen.findByText("These dates are closed.", {}, { timeout: 2500 });
    typeDates({ checkOut: "" });
    expect(screen.queryByText("These dates are closed.")).toBeNull();
    expect(screen.getByText("Enter both dates to see the price")).toBeVisible();
  });

  it.each(["in-progress", "override"] as const)("does not gate a hidden grid: %s", async (mode) => {
    renderPanel([ann], mode);
    if (mode === "override") {
      fireEvent.click(screen.getByLabelText(/Move locked\/past dates/i));
      fireEvent.click(screen.getByLabelText(/Recalculate price/i));
    }
    expect(screen.queryByLabelText("Multiple date ranges")).toBeNull();
    typeDates({ checkOut: "" });
    expect(screen.queryByText("Enter both dates to see the price")).toBeNull();
    await waitFor(() => expect(quoteBodies).toHaveLength(1), { timeout: 2000 });
    expect(quoteBodies[0]).not.toHaveProperty("guestStayRanges");
  });

  it("stays on screen while a date is cleared", () => {
    renderPanel([ann, cal]);
    typeDates({ checkIn: "" });
    expect(screen.getByLabelText("Check-in")).toHaveValue("");
    expect(screen.getByText("Enter both dates to see the price")).toBeVisible();
    typeDates({ checkIn: "2026-09-02" });
    expect(nightsShownOn("Cal")).toHaveLength(2);
  });

  it("prices and saves nothing while a date is empty, so a gap is never filled in unseen", async () => {
    renderPanel([ann, cal]);
    // The server reads an empty night list as "no nights given" and would put
    // Ann on every night of the new stay, over a grid that shows none.
    typeDates({ checkIn: "", checkOut: "2026-09-06" });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(quoteBodies).toEqual([]);
    expect(screen.getByRole("button", { name: "Save Changes" })).toBeDisabled();

    typeDates({ checkIn: "2026-09-01" });
    const { save } = await saveAndReadBodies();
    expect(stays(save).ann).toEqual(["2026-09-01", "2026-09-03", "2026-09-04", "2026-09-05"]);
  });
});
