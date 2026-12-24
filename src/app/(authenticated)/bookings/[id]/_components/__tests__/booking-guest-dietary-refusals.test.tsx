// @vitest-environment jsdom

/**
 * A refused or unconfirmed dietary/allergy save reads the one way every admin
 * write does, and never quotes the information (#5347, `INV-PRIV-022`).
 *
 * `PATCH /api/admin/bookings/[id]/guest-dietary` needs Bookings edit (checked
 * by `requireAdmin` and again from the database by the dietary grant). The card
 * renders only for a booking officer and its Edit button only when they can
 * edit, so a member never reaches the write: its words are an admin's. A worded
 * 403 and a 4xx keep the route's sentence, a bare 403 is the shared save
 * reason, and a server fault or a dropped connection says the save could not be
 * confirmed, because the row and its audit entry commit in one transaction a
 * lost connection can follow. The route sends no busy 503.
 *
 * Every value typed here is an obviously fake token, and each test asserts that
 * no toast, console line or rendered message carries it.
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { toastError, toastSuccess, refresh } = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { error: toastError, success: toastSuccess } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

import { BookingGuestDietaryCard } from "@/app/(authenticated)/bookings/[id]/_components/booking-guest-dietary-card";
import { DIETARY_SAVE } from "@/app/(authenticated)/bookings/[id]/_components/booking-guest-dietary-refusals";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { unconfirmedServerWriteMessage, unverifiedWriteMessage } from "@/lib/unverified-write-copy";
import { bareForbiddenReply, htmlErrorPage } from "@/lib/__tests__/support/failed-write-cases";

const FAKE_DRAFT = "fake-draft-value-0000";
const GUEST = {
  id: "g1",
  firstName: "Fake",
  lastName: "Guest",
  isMember: true,
  memberId: "m1",
  ageTier: "ADULT" as const,
  dietaryRequirements: null,
};

type Answer = () => Response | Promise<Response>;

/** Renders the card, types the fake draft and presses Save with `answer` as the reply. */
async function save(answer: Answer) {
  const write = vi.fn(async () => answer());
  vi.stubGlobal("fetch", write);
  render(<BookingGuestDietaryCard bookingId="bk_1" canEdit guests={[GUEST]} />);
  fireEvent.click(screen.getByRole("button", { name: /Edit dietary/ }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: FAKE_DRAFT } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(write).toHaveBeenCalled());
  return write;
}

/** The one thing the officer was told, from the toast. */
async function told() {
  await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
  return toastError.mock.calls[0][0] as string;
}

const consoleLines: unknown[][] = [];

beforeEach(() => {
  consoleLines.length = 0;
  for (const level of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void consoleLines.push(args));
  }
});

afterEach(() => {
  // Whatever the test did, the typed value reached no message and no log.
  const everything = JSON.stringify([toastError.mock.calls, toastSuccess.mock.calls, consoleLines]);
  expect(everything).not.toContain(FAKE_DRAFT);
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  toastError.mockReset();
  toastSuccess.mockReset();
  refresh.mockReset();
});

describe("Guest dietary card: a refused save", () => {
  it("shows the shared save reason for a bare 403, never the raw word", async () => {
    await save(bareForbiddenReply);

    expect(await told()).toBe(ADMIN_FORBIDDEN_SAVE_REASON);
  });

  it("keeps a worded 403's own sentence", async () => {
    await save(() => Response.json({ error: "Password change required" }, { status: 403 }));

    expect(await told()).toBe("Password change required");
  });

  it.each([
    [409, "This guest has changed since the page loaded. Reload and try again."],
    [409, "Dietary/allergy information is switched off for this club."],
    [404, "Guest not found on this booking"],
  ])("keeps the route's own sentence for a %i", async (status, sentence) => {
    await save(() => Response.json({ error: sentence }, { status }));

    expect(await told()).toBe(sentence);
  });

  it("shows the screen's own message for a 4xx with no sentence", async () => {
    await save(() => Response.json({}, { status: 400 }));

    expect(await told()).toBe(DIETARY_SAVE.failed);
  });

  it.each([
    ["a bare 500", () => Response.json({ error: "Internal Server Error" }, { status: 500 })],
    ["a 500 with internal text", () => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 })],
    ["an HTML 502", () => htmlErrorPage(502)],
    ["a 503 (this route has no busy 503, so it is an ordinary fault)", () => Response.json({ error: "x" }, { status: 503 })],
  ])("says the save could not be confirmed for %s, never that it failed", async (_name, answer) => {
    await save(answer);

    const shown = await told();
    expect(shown).toBe(unconfirmedServerWriteMessage(DIETARY_SAVE.outcome, DIETARY_SAVE.check));
    expect(shown).not.toMatch(/Could not save|ECONNREFUSED/);
  });

  it("keeps the edit open with the typed text after a refusal", async () => {
    await save(bareForbiddenReply);
    await told();

    expect(screen.getByRole("textbox")).toHaveValue(FAKE_DRAFT);
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe("Guest dietary card: an answer that never comes or cannot be read", () => {
  it.each([
    ["a dropped connection", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a 200 that is not JSON", () => htmlErrorPage(200)],
  ])("says it could not verify the save for %s, and keeps the edit open", async (_name, answer) => {
    await save(answer);

    const shown = await told();
    expect(shown).toBe(unverifiedWriteMessage(DIETARY_SAVE.outcome, DIETARY_SAVE.check));
    expect(shown).not.toMatch(/Failed to fetch|Could not save/);
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveValue(FAKE_DRAFT);
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });
});

describe("Guest dietary card: a saved value", () => {
  it("says Saved for the guest by name, closes the editor and refreshes the page", async () => {
    await save(() => Response.json({ guestId: "g1", dietaryRequirements: FAKE_DRAFT }));

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Saved for Fake Guest."));
    expect(toastError).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledTimes(1);
    // The success toast names the guest, never the value (checked again in afterEach).
  });
});
