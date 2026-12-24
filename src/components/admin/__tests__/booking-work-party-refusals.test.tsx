// @vitest-environment jsdom

/**
 * #5347 step 12c: the work party dialogs (add and remove) read a refused request
 * the one shared way.
 *
 * A load (the work party list, the removal rule) and a preview write nothing: a
 * bare 403 says the admin role cannot view or check, and names Bookings. The
 * apply does write: a bare 403 shows the shared save reason, and a 4xx shows the
 * route's sentence. Every server fault, including the route's own 500 ("Nothing
 * was changed"), may follow a commit, because a connection lost at commit reaches
 * that 500 too; so do a dropped connection and an unreadable success, and all say
 * the result could not be confirmed. A failed preview says the total could not be
 * checked. The worded 503 (the Xero lock-date check) and the figures-changed 409
 * (by its code) are kept.
 *
 * MUTATION PROOF. Remove `worded` from `workPartyRefusalSentence`, or its preview
 * fallback,
 * or put the old `data.error || "..."` back in either dialog, and the cases fail.
 */
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ refresh: vi.fn(), toastSuccess: vi.fn(), toastWarning: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, warning: mocks.toastWarning } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

import { BookingWorkPartyControls } from "@/components/admin/booking-work-party-controls";
import { BookingWorkPartyRemoveControls } from "@/components/admin/booking-work-party-remove-controls";
import {
  BOOKING_WORK_PARTY_LOAD_FAILED,
  BOOKING_WORK_PARTY_VIEW_FORBIDDEN,
  WORK_PARTIES_VIEW_FORBIDDEN,
  WORK_PARTY_ADD_SERVER_UNCONFIRMED,
  WORK_PARTY_ADD_UNCONFIRMED,
  WORK_PARTY_LOAD_FAILED,
  WORK_PARTY_PREVIEW_FAILED,
  WORK_PARTY_PREVIEW_FORBIDDEN,
  WORK_PARTY_REMOVE_SERVER_UNCONFIRMED,
  WORK_PARTY_REMOVE_UNCONFIRMED,
} from "@/components/admin/booking-desk-refusals";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { loadRefusalCases, refusalCases } from "@/lib/__tests__/support/refund-refusal-cases";
import { WORK_PARTY_CORRECTION_FIGURES_CHANGED_MESSAGE, WORK_PARTY_FIGURES_CHANGED_CODE } from "@/lib/work-party-figures-changed";

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const reply = (status: number, body: unknown) => Response.json(body, { status });
const html = (status: number) => new Response("<html>Gateway</html>", { status, headers: { "Content-Type": "text/html" } });
const XERO_503 = "Xero could not be checked for a locked period just now, so nothing was changed. Try again, or reconnect Xero.";

const figures = {
  previousFinalPriceCents: 20_000,
  newFinalPriceCents: 15_000,
  priceDiffCents: -5_000,
  changeFeeCents: 0,
  accountCreditAmountCents: 5_000,
  appliedCreditGivenBackCents: 0,
  refundedExcessCreditCents: 0,
  additionalAmountCents: 0,
  unpaidAskOffsetCents: 0,
  billedToOrganiserCents: 0,
  refundAmountCents: 0,
  settlementMethod: "credit",
  quotedRefundRoute: "CARD",
};
const quoted = { outcome: "quoted", figures, settlementOptions: { methods: ["credit"], paidByOrganiser: false, refundTo: null } };
const workParties = {
  currentWorkParty: null,
  workParties: [
    { id: "wp-1", name: "Spring Bee", startDate: "2026-08-02", endDate: "2026-08-03", discountPercent: 50, lodgeName: null, eligible: true, reason: null },
  ],
};

type Routes = {
  load?: () => Response;
  preview?: () => Response | Promise<Response>;
  apply?: () => Response | Promise<Response>;
};

/** One fetch for both dialogs: a GET is the load, a POST is the preview or the apply by its mode. */
function serve({ load, preview, apply }: Routes, dropApply = false) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: { method?: string; body?: string }) => {
      if (init?.method !== "POST") return (load ?? (() => reply(200, { ...workParties, removal: { eligible: true } })))();
      const mode = JSON.parse(init.body ?? "{}").mode;
      if (mode === "apply" && dropApply) throw new TypeError("Failed to fetch");
      return (mode === "apply" ? (apply ?? (() => reply(200, { outcome: "applied" }))) : (preview ?? (() => reply(200, quoted))))();
    }),
  );
}

const says = (text: string | RegExp) => waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(text));

// --- Add ---------------------------------------------------------------------
async function openAdd() {
  render(<BookingWorkPartyControls bookingId="booking-1" />);
  fireEvent.click(screen.getByRole("button", { name: "Add to work party" }));
}
async function previewAdd() {
  await openAdd();
  const show = await screen.findByRole("button", { name: "Show the new total" });
  await waitFor(() => expect(show).toBeEnabled());
  fireEvent.click(show);
}
async function applyAdd() {
  await previewAdd();
  fireEvent.click(await screen.findByRole("button", { name: "Add and email member" }));
}

describe("add to work party: the load", () => {
  it.each(loadRefusalCases(WORK_PARTY_LOAD_FAILED, WORK_PARTIES_VIEW_FORBIDDEN))("%s", async (_name, answer, expected) => {
    serve({ load: answer });
    await openAdd();
    await says(expected);
  });
});


describe("add to work party: the preview", () => {
  it.each(loadRefusalCases(WORK_PARTY_PREVIEW_FAILED, WORK_PARTY_PREVIEW_FORBIDDEN))("%s", async (_name, answer, expected) => {
    serve({ preview: answer });
    await previewAdd();
    await says(expected);
  });

  it("says a dropped connection or an unreadable success could not check the total, not that the booking was not added", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: { method?: string }) => {
      if (init?.method !== "POST") return reply(200, workParties);
      throw new TypeError("Failed to fetch");
    }));
    await previewAdd();
    await says(WORK_PARTY_PREVIEW_FAILED);
    expect(screen.getByRole("alert")).not.toHaveTextContent("Failed to fetch");
    cleanup();
    serve({ preview: () => html(200) });
    await previewAdd();
    await says(WORK_PARTY_PREVIEW_FAILED);
  });
});

describe("add to work party: the apply", () => {
  it.each(refusalCases(WORK_PARTY_ADD_SERVER_UNCONFIRMED))("%s", async (_name, answer, expected) => {
    serve({ apply: answer });
    await applyAdd();
    await says(expected);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("keeps the route's worded Xero 503", async () => {
    serve({ apply: () => reply(503, { error: XERO_503, code: "XERO_LOCK_DATE_CHECK_FAILED" }) });
    await applyAdd();
    await says(XERO_503);
  });

  it("says the route's own 500 could not be confirmed, because a connection lost at commit reaches it too", async () => {
    serve({ apply: () => reply(500, { error: "The booking could not be added to the work party. Nothing was changed." }) });
    await applyAdd();
    await says(WORK_PARTY_ADD_SERVER_UNCONFIRMED);
    expect(screen.getByRole("alert")).not.toHaveTextContent("Nothing was changed");
  });

  it("says a dropped connection could not be confirmed, never failed or 'Failed to fetch'", async () => {
    serve({}, true);
    await applyAdd();
    await says(WORK_PARTY_ADD_UNCONFIRMED);
    expect(screen.getByRole("alert")).not.toHaveTextContent(/Failed to fetch|could not be added/);
  });

  it("says a success whose reply cannot be read could not be confirmed", async () => {
    serve({ apply: () => html(200) });
    await applyAdd();
    await says(WORK_PARTY_ADD_UNCONFIRMED);
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it("takes the fresh figures on the figures-changed 409 by its code", async () => {
    const fresh = { ...figures, newFinalPriceCents: 16_000 };
    serve({ apply: () => reply(409, { code: WORK_PARTY_FIGURES_CHANGED_CODE, figures: fresh, settlementOptions: quoted.settlementOptions }) });
    await applyAdd();
    await says(WORK_PARTY_CORRECTION_FIGURES_CHANGED_MESSAGE);
    expect(screen.getByTestId("work-party-figures")).toHaveTextContent("$160.00");
  });

  it("does not take a 403 for the figures-changed question, whatever its code", async () => {
    serve({ apply: () => reply(403, { code: WORK_PARTY_FIGURES_CHANGED_CODE, error: "Bookings edit access is needed." }) });
    await applyAdd();
    await says("Bookings edit access is needed.");
    expect(screen.getByRole("alert")).not.toHaveTextContent(WORK_PARTY_CORRECTION_FIGURES_CHANGED_MESSAGE);
  });
});

// --- Remove ------------------------------------------------------------------
const workParty = { id: "wp-1", name: "Spring Bee" };
async function openRemove() {
  render(<BookingWorkPartyRemoveControls bookingId="booking-1" workParty={workParty} />);
  fireEvent.click(screen.getByRole("button", { name: "Remove from work party" }));
}
async function applyRemove() {
  await openRemove();
  fireEvent.click(await screen.findByRole("button", { name: "Remove and email member" }));
}

describe("remove from work party: the load and the preview", () => {
  it.each(loadRefusalCases(BOOKING_WORK_PARTY_LOAD_FAILED, BOOKING_WORK_PARTY_VIEW_FORBIDDEN))("load: %s", async (_name, answer, expected) => {
    serve({ load: answer });
    await openRemove();
    await says(expected);
  });

  it.each(loadRefusalCases(WORK_PARTY_PREVIEW_FAILED, WORK_PARTY_PREVIEW_FORBIDDEN))("preview: %s", async (_name, answer, expected) => {
    serve({ preview: answer });
    await openRemove();
    await says(expected);
  });

  it("says a dropped preview or an unreadable success could not check the total", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: { method?: string }) => {
      if (init?.method !== "POST") return reply(200, { removal: { eligible: true } });
      throw new TypeError("Failed to fetch");
    }));
    await openRemove();
    await says(`${WORK_PARTY_PREVIEW_FAILED} Check your connection and try again.`);
    cleanup();
    serve({ preview: () => html(200) });
    await openRemove();
    await says(WORK_PARTY_PREVIEW_FAILED);
  });

  it("shows the removal rule's own reason when the booking cannot be removed", async () => {
    serve({ load: () => reply(200, { removal: { eligible: false, reason: "Its stay has already ended." } }) });
    await openRemove();
    expect(await screen.findByTestId("work-party-remove-refusal")).toHaveTextContent("Its stay has already ended.");
  });
});

describe("remove from work party: a payment request goes even without emailing (ALP-1069)", () => {
  it.each([false, true])("says so before the officer chooses, unless No emails is on (%s)", async (noEmails) => {
    serve({});
    render(<BookingWorkPartyRemoveControls bookingId="booking-1" workParty={workParty} noEmails={noEmails} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove from work party" }));
    await screen.findByTestId("work-party-remove-figures");
    const notice = screen.queryByTestId("silent-edit-payment-notice");
    if (noEmails) expect(notice).toBeNull();
    else {
      expect(notice).toHaveTextContent(
        "If this change adds to what the member owes by Internet Banking, they are usually still sent a payment request. If it lowers what they owe, they may not be told the new amount, so tell them yourself.",
      );
    }
  });
});

describe("remove from work party: the apply", () => {
  it.each(refusalCases(WORK_PARTY_REMOVE_SERVER_UNCONFIRMED))("%s", async (_name, answer, expected) => {
    serve({ apply: answer });
    await applyRemove();
    await says(expected);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("says the route's own 500 could not be confirmed, because a connection lost at commit reaches it too", async () => {
    serve({ apply: () => reply(500, { error: "The booking could not be removed from the work party. Nothing was changed." }) });
    await applyRemove();
    await says(WORK_PARTY_REMOVE_SERVER_UNCONFIRMED);
    expect(screen.getByRole("alert")).not.toHaveTextContent("Nothing was changed");
  });

  it("keeps the route's worded Xero 503", async () => {
    serve({ apply: () => reply(503, { error: XERO_503, code: "XERO_LOCK_DATE_CHECK_FAILED" }) });
    await applyRemove();
    await says(XERO_503);
  });

  it("says a dropped connection could not be confirmed, never 'Failed to fetch'", async () => {
    serve({}, true);
    await applyRemove();
    await says(WORK_PARTY_REMOVE_UNCONFIRMED);
    expect(screen.getByRole("alert")).not.toHaveTextContent(/Failed to fetch|could not be removed/);
  });

  it("says a success whose reply cannot be read could not be confirmed", async () => {
    serve({ apply: () => html(200) });
    await applyRemove();
    await says(WORK_PARTY_REMOVE_UNCONFIRMED);
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it("takes the fresh figures on the figures-changed 409 by its code, and shows no question on a 403", async () => {
    const fresh = { ...figures, newFinalPriceCents: 16_000 };
    serve({ apply: () => reply(409, { code: WORK_PARTY_FIGURES_CHANGED_CODE, figures: fresh }) });
    await applyRemove();
    await says(WORK_PARTY_CORRECTION_FIGURES_CHANGED_MESSAGE);
    expect(screen.getByTestId("work-party-remove-figures")).toHaveTextContent("$160.00");
    cleanup();
    serve({ apply: () => reply(403, { code: WORK_PARTY_FIGURES_CHANGED_CODE }) });
    await applyRemove();
    await says(ADMIN_FORBIDDEN_SAVE_REASON);
    expect(screen.getByTestId("work-party-remove-figures")).toHaveTextContent("$150.00");
  });
});

