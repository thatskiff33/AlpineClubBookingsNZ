// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";

const toastMocks = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMocks }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

import { AdminCapacityHoldControls } from "@/components/admin/admin-capacity-hold-controls";
import { AdminExclusiveHoldControls } from "@/components/admin/admin-exclusive-hold-controls";
import { AdminReturnToWaitlistControls } from "@/components/admin/admin-return-to-waitlist-controls";
import { ConfirmPendingGuestsButton } from "@/components/admin/confirm-pending-guests-button";
import {
  CAPACITY_HOLD_UNCONFIRMED,
  CAPACITY_RELEASE_UNCONFIRMED,
  EXCLUSIVE_HOLD_UNCONFIRMED,
  EXCLUSIVE_RELEASE_UNCONFIRMED,
  RETURN_TO_WAITLIST_UNCONFIRMED,
  confirmPendingGuestsUnconfirmed,
} from "@/components/admin/bed-desk-refusals";
import { contendedRefusalCases, refusalCases } from "@/lib/__tests__/support/refund-refusal-cases";
import { WHOLE_LODGE_HOLD_BLOCKED_MESSAGE } from "@/lib/whole-lodge-hold-refusal";
import { RETURN_TO_WAITLIST_CONTENDED_MESSAGE } from "@/lib/waitlist-return-contract";

/**
 * #5347 step 12a: the booking's hold and confirm controls read a refused write
 * the shared way. A worded 403 keeps its sentence, a bare 403 shows the shared
 * reason, a 4xx shows the route's sentence, a 5xx shows the screen's own
 * message, and a route's worded 503 or 502 is kept. A dropped connection never
 * says the write failed: it says it could not be confirmed.
 *
 * MUTATION PROOF. Put `data.error || "<fallback>"` back in any one control and
 * its bare-403 and 5xx cases fail; put the old "Failed to ..." text back in a
 * catch and its dropped-connection case fails.
 */

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const reply = (answer: () => Response) => vi.stubGlobal("fetch", vi.fn(async () => answer()));
const dropped = () => vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
const shown = (expected: string) => waitFor(() => expect(toastMocks.error).toHaveBeenCalledWith(expected));
const notTheBrowsersWords = () => {
  for (const call of toastMocks.error.mock.calls) expect(call[0]).not.toMatch(/Failed to fetch|Forbidden/);
};

async function accept(name: string) {
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(dialog.getByRole("button", { name }));
}

const wholeLodgeHeld = () =>
  Response.json({ error: "WHOLE_LODGE_HOLD_BLOCKED", code: "WHOLE_LODGE_HOLD_BLOCKED", blockedNights: ["2026-07-04"] }, { status: 409 });

describe("placing a capacity hold", () => {
  const props = {
    bookingId: "b-1",
    hasAdminCapacityHold: false,
    adminCapacityHoldAt: null,
    heldByName: null,
    holdsCapacityNaturally: false,
    canPlaceHold: true,
  };
  const place = async () => {
    render(<AdminCapacityHoldControls {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Hold capacity" }));
    await accept("Hold capacity");
  };
  it.each(refusalCases("Failed to hold capacity"))("%s", async (_n, answer, expected) => {
    reply(answer);
    await place();
    await shown(expected);
    expect(screen.getByText(expected)).toBeInTheDocument();
  });
  it("an over-capacity 409 still asks for the second, explicit confirm, then holds with allowOverbook", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ error: "CAPACITY_EXCEEDED", overbookDates: ["2026-07-04"] }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ success: true }));
    vi.stubGlobal("fetch", fetchMock);
    await place();
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(/The lodge is full for 2026-07-04/)).toBeInTheDocument();
    fireEvent.click(dialog.getByRole("button", { name: "Hold and overbook" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ allowOverbook: true });
    expect(toastMocks.error).not.toHaveBeenCalled();
  });
  it("words the bare whole-lodge hold code", async () => {
    reply(wholeLodgeHeld);
    await place();
    await shown(WHOLE_LODGE_HOLD_BLOCKED_MESSAGE);
  });
  it("a dropped connection says the hold could not be confirmed", async () => {
    dropped();
    await place();
    await shown(CAPACITY_HOLD_UNCONFIRMED);
    notTheBrowsersWords();
  });
});

describe("releasing a capacity hold", () => {
  const release = async () => {
    render(
      <AdminCapacityHoldControls
        bookingId="b-1"
        hasAdminCapacityHold
        adminCapacityHoldAt="2026-06-20T00:00:00.000Z"
        heldByName="Sam"
        holdsCapacityNaturally={false}
        canPlaceHold={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Release hold" }));
    await accept("Release hold");
  };
  it.each(refusalCases("Failed to release the capacity hold"))("%s", async (_n, answer, expected) => {
    reply(answer);
    await release();
    await shown(expected);
  });
  it("a dropped connection says the release could not be confirmed", async () => {
    dropped();
    await release();
    await shown(CAPACITY_RELEASE_UNCONFIRMED);
    notTheBrowsersWords();
  });
});

describe("setting and clearing the exclusive hold", () => {
  const base = { bookingId: "b-1", wholeLodgeHoldAt: null, heldByName: null, holdsCapacity: true };
  const set = async () => {
    render(<AdminExclusiveHoldControls {...base} wholeLodgeHold={false} />);
    fireEvent.click(screen.getByRole("button", { name: /Set exclusive hold/i }));
    await accept("Set hold");
  };
  const clear = async () => {
    render(<AdminExclusiveHoldControls {...base} wholeLodgeHold wholeLodgeHoldAt="2026-06-20T00:00:00.000Z" />);
    fireEvent.click(screen.getByRole("button", { name: /Clear exclusive hold/i }));
    await accept("Clear hold");
  };
  it.each(contendedRefusalCases("Failed to set the exclusive hold"))("setting: %s", async (_n, answer, expected) => {
    reply(answer);
    await set();
    await shown(expected);
  });
  it.each(contendedRefusalCases("Failed to clear the exclusive hold"))("clearing: %s", async (_n, answer, expected) => {
    reply(answer);
    await clear();
    await shown(expected);
  });
  it("a dropped connection says neither the set nor the clear could be confirmed", async () => {
    dropped();
    await set();
    await shown(EXCLUSIVE_HOLD_UNCONFIRMED);
    cleanup();
    toastMocks.error.mockClear();
    await clear();
    await shown(EXCLUSIVE_RELEASE_UNCONFIRMED);
    notTheBrowsersWords();
  });
});

describe("returning a stranded booking to the waitlist", () => {
  const send = async () => {
    render(<AdminReturnToWaitlistControls bookingId="b-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Return to waitlist" }));
    await accept("Return to waitlist");
  };
  it.each(refusalCases("Failed to return the booking to the waitlist"))("%s", async (_n, answer, expected) => {
    reply(answer);
    await send();
    await shown(expected);
  });
  it("keeps the route's own busy 503, which says nothing was changed", async () => {
    reply(() => Response.json({ error: RETURN_TO_WAITLIST_CONTENDED_MESSAGE }, { status: 503 }));
    await send();
    await shown(RETURN_TO_WAITLIST_CONTENDED_MESSAGE);
  });
  it("a dropped connection says the return could not be confirmed", async () => {
    dropped();
    await send();
    await shown(RETURN_TO_WAITLIST_UNCONFIRMED);
    notTheBrowsersWords();
  });
});

describe("confirming pending guests", () => {
  const FALLBACK = "Failed to confirm pending guests";
  // No saved card: the confirm dialog goes straight to the write.
  const confirmNoCard = async () => {
    render(<ConfirmPendingGuestsButton bookingId="b-1" hasSavedPaymentMethod={false} savedCardChargeCents={10_000} />);
    fireEvent.click(screen.getByRole("button", { name: "Confirm pending guests" }));
    await accept("Confirm");
  };
  const confirmWithCard = async () => {
    render(<ConfirmPendingGuestsButton bookingId="b-1" hasSavedPaymentMethod savedCardChargeCents={10_000} />);
    fireEvent.click(screen.getByRole("button", { name: "Confirm pending guests" }));
    await accept("Charge and confirm");
    fireEvent.click(await screen.findByRole("button", { name: "Confirm and email member" }));
  };

  // A server fault may follow the card charge, so where the route's words do
  // not settle it the shared table expects the unconfirmed copy, not "Failed".
  const cases = contendedRefusalCases(FALLBACK).map(([name, answer, expected]) => [
    name, answer, expected === FALLBACK && answer().status >= 500 ? confirmPendingGuestsUnconfirmed(false) : expected,
  ] as const);

  it.each(cases)("%s", async (_n, answer, expected) => {
    reply(answer);
    await confirmNoCard();
    await shown(expected);
  });
  it("keeps the route's worded 502 for a failed card charge", async () => {
    const sentence =
      'The card charge failed; the booking was returned to pending and admins have been alerted. Stripe said: "Your card was declined.".';
    reply(() => Response.json({ error: sentence }, { status: 502 }));
    await confirmWithCard();
    await shown(sentence);
  });
  it("a readable generic 500 is unconfirmed: the route's last catch also covers steps after the charge", async () => {
    reply(() => Response.json({ error: FALLBACK }, { status: 500 }));
    await confirmWithCard();
    await shown(confirmPendingGuestsUnconfirmed(true));
    expect(toastMocks.error).not.toHaveBeenCalledWith(FALLBACK);
  });
  it("words the bare whole-lodge hold code", async () => {
    reply(wholeLodgeHeld);
    await confirmNoCard();
    await shown(WHOLE_LODGE_HOLD_BLOCKED_MESSAGE);
  });
  it.each([500, 502, 503, 504])("an unreadable %i is unconfirmed, and tells the officer to check before pressing again", async (status) => {
    reply(() => new Response("<html>Gateway</html>", { status, headers: { "Content-Type": "text/html" } }));
    await confirmWithCard();
    await shown(confirmPendingGuestsUnconfirmed(true));
    expect(confirmPendingGuestsUnconfirmed(true)).toMatch(/Do not press the button again/);
  });
  it("still branches on an over-capacity 409", async () => {
    reply(() => Response.json({ error: "CAPACITY_EXCEEDED", overbookDates: ["2026-07-04"] }, { status: 409 }));
    await confirmNoCard();
    await shown("Not enough beds remain for these dates. Use Force confirm to overbook if intended.");
  });
  it("a dropped connection says the charge and confirm could not be confirmed", async () => {
    dropped();
    await confirmWithCard();
    await shown(confirmPendingGuestsUnconfirmed(true));
    notTheBrowsersWords();
    expect(confirmPendingGuestsUnconfirmed(true)).toMatch(/saved card charged/);
    expect(confirmPendingGuestsUnconfirmed(false)).not.toMatch(/charged/);
  });
});
