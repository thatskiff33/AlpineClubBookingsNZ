// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render";
import { afterEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { ManualRefundTaskQueue } from "@/components/admin/manual-refund-task-queue";
import { waitForManualRefundQueueLoaded } from "@/lib/__tests__/support/manual-refund-task-queue-loaded";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("keeps a refund open for correction when the pasted Xero number has a trailing space", async () => {
  const message = "The credit note number starts or ends with a space. Remove it and try again.";
  const task = {
    id: "refund", bookingId: "booking", amountCents: 2000, raisedAmountCents: 2000, kind: "CANCELLED_BOOKING_HAND_BACK",
    reason: "Refund to re-confirm", createdAt: "2026-06-30T00:00:00Z", memberName: "Sam Lee",
    checkIn: "2026-08-10T00:00:00Z", checkOut: "2026-08-12T00:00:00Z",
    bankRefundVoidFollowUp: { voidedCreditNoteNumber: "CN-01", voidedAt: "2026-06-30T00:00:00Z" },
  };
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => init?.body
    ? Response.json({ error: message }, { status: 400 }) : Response.json({ tasks: [task], viewerCanViewBookings: true }));
  vi.stubGlobal("fetch", fetchMock);
  render(<ManualRefundTaskQueue />);
  await waitForManualRefundQueueLoaded();
  fireEvent.click(screen.getByRole("button", { name: "Yes, it has gone" }));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(dialog.getByRole("radio", { name: /already recorded it in Xero/ }));
  const input = dialog.getByLabelText("Credit note number in Xero");
  fireEvent.change(input, { target: { value: "CN-02 " } });
  fireEvent.click(dialog.getByRole("button", { name: "Record the answer" }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith(message));
  expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)).bankRefundVoidAnswer.creditNoteNumber).toBe("CN-02 ");
  expect(input).toHaveValue("CN-02 ");
  expect(input).toBeVisible();
  expect(toast.success).not.toHaveBeenCalled();
});
