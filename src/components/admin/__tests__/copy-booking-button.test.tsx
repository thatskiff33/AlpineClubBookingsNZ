// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

import { CopyBookingButton } from "@/components/admin/copy-booking-button";
import { contendedRefusalCases } from "@/lib/__tests__/support/refund-refusal-cases";

const CHECK = "Open Bookings, set Status to Draft and look for the new dates before trying again.";
const UNCONFIRMED = `We could not confirm whether the booking was copied. ${CHECK}`;
const UNREAD = `The service response could not be read, so we could not verify whether the booking was copied. ${CHECK}`;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function copyWith(answer: () => Promise<Response>) {
  const send = vi.fn(answer);
  vi.stubGlobal("fetch", send);
  render(
    <CopyBookingButton
      bookingId="booking-1"
      sourceCheckIn="2026-08-01"
      sourceCheckOut="2026-08-03"
      minCheckIn="2026-07-01"
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Copy Booking" }));
  fireEvent.change(await screen.findByLabelText("New Check-in"), {
    target: { value: "2026-09-10" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Create Draft" }));
  return send;
}

/** The dialog stays open with the sentence and the date, and nothing navigates. */
async function expectShown(sentence: string) {
  expect(await screen.findByText(sentence)).toBeInTheDocument();
  expect(screen.getByLabelText("New Check-in")).toHaveValue("2026-09-10");
  expect(screen.getByRole("button", { name: "Create Draft" })).toBeEnabled();
  expect(router.push).not.toHaveBeenCalled();
}

/**
 * ALP-1092: a copy can be saved and its reply still be a fault, so the button
 * says it is not known and where to look, never "Failed to copy booking".
 */
describe("CopyBookingButton", () => {
  it("shows a child's nights with no adult, and copies only once a reason is given (ALP-1353)", async () => {
    const question = {
      code: "ADULT_SUPERVISION_CONFIRM_REQUIRED",
      error: "A child on this booking stays with no adult who has agreed to come.",
      adultSupervision: { nights: ["2026-09-11"], children: [{ name: "Mia Kid", nights: ["2026-09-11"] }] },
    };
    const send = await copyWith(async () => Response.json(question, { status: 409 }));
    expect(await screen.findByText(/Mia Kid: .*11 Sept? 2026/)).toBeInTheDocument();
    const again = screen.getByRole("button", { name: "Record the reason and create draft" });
    expect(again).toBeDisabled();
    expect(screen.getByLabelText("Reason")).toHaveAccessibleDescription(/Mia Kid: .*11 Sept? 2026/);

    send.mockImplementation(async () => Response.json({ bookingId: "booking-2" }));
    fireEvent.change(screen.getByLabelText("Reason"), { target: { value: " Her aunt is there. " } });
    fireEvent.click(again);
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/bookings/booking-2"));
    const bodies = (send.mock.calls as unknown as Array<[string, RequestInit]>).map(([, init]) => JSON.parse(String(init.body)));
    expect(bodies).toEqual([{ checkIn: "2026-09-10" }, { checkIn: "2026-09-10", adultSupervisionReason: "Her aunt is there." }]);
  });

  it("opens the new draft", async () => {
    const send = await copyWith(async () => Response.json({ bookingId: "booking-2" }));

    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/bookings/booking-2"));
    expect(send).toHaveBeenCalledWith(
      "/api/admin/bookings/booking-1/copy",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ checkIn: "2026-09-10" }) }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.each(contendedRefusalCases(UNCONFIRMED))("%s", async (_name, answer, expected) => {
    await copyWith(async () => answer());
    await expectShown(expected);
  });

  it.each<[string, () => Promise<Response>]>([
    ["a dropped connection", async () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a sign-in page", async () => new Response("<html></html>", { headers: { "Content-Type": "text/html" } })],
    ["a success that names no booking", async () => Response.json({ ok: true })],
  ])("does not know the outcome after %s", async (_name, answer) => {
    await copyWith(answer);
    await expectShown(UNREAD);
  });
});
