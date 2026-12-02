// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

import { BankRefundVoidsToAnswerPanel, type BankRefundVoidToAnswerRow } from "@/components/admin/bank-refund-voids-to-answer-panel";
import { ManualRefundTaskQueue } from "@/components/admin/manual-refund-task-queue";
import { waitForManualRefundQueueLoaded } from "@/lib/__tests__/support/manual-refund-task-queue-loaded";

/**
 * #5233 (`INV-PAY-172`, PR #5648 review): a list of #4162's voided-note rows can hold a note an operator retired
 * because Xero does not hold it, which Xero never voided. Each list's introduction is true of both kinds, from the one
 * shared wording (`BANK_REFUND_VOID_NOTES_ENDED`).
 *
 * MUTATION PROOF. Put back either introduction's old "Xero voided ..." / "has since been voided" sentence and its test
 * fails.
 */

const EITHER = "was voided in Xero, or retired because Xero does not hold it";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("the voided-note lists' introductions (#5233)", () => {
  it("the Stuck States panel's says each note was voided or retired, not that Xero voided every one", () => {
    const retired: BankRefundVoidToAnswerRow = {
      linkId: "link-1", bookingId: "booking-1", bookingReference: "B-1", creditNoteNumber: "CN-0456", amountCents: 20_000, remainingCents: 20_000,
      foundVoidedAt: "2026-06-30T00:00:00.000Z", retiredNotFoundInXero: true, reason: "no-line", pickableLines: [], partlyCoveredLines: [],
    };
    render(<BankRefundVoidsToAnswerPanel rows={[retired]} writesEnabled={false} />);
    const intro = screen.getByTestId("bank-refund-voids-intro");
    expect(intro).toHaveTextContent(`The credit note that recorded each of these bank refunds ${EITHER}, and the app could not tell which refund it was for.`);
    expect(intro.textContent).not.toMatch(/Xero voided the credit note/);
  });

  it("Money to settle's says the same of its bank refunds to re-confirm", async () => {
    const followUp = {
      id: "task-follow-up", bookingId: "booking-1", amountCents: 20_000, raisedAmountCents: 20_000, kind: "CANCELLED_BOOKING_HAND_BACK",
      reason: "Refund to re-confirm", createdAt: "2026-06-30T00:00:00Z", memberName: "Sam Lee",
      checkIn: "2026-08-10T00:00:00Z", checkOut: "2026-08-12T00:00:00Z",
      bankRefundVoidFollowUp: { voidedCreditNoteNumber: "CN-0456", voidedAt: "2026-06-30T00:00:00.000Z", retiredNotFoundInXero: true },
    };
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ tasks: [followUp], viewerCanViewBookings: true }) })));
    render(<ManualRefundTaskQueue />);
    await waitForManualRefundQueueLoaded();
    const intro = screen.getByTestId("manual-refund-task-bank-refund-void-intro");
    expect(intro).toHaveTextContent(`Since then, the credit note that recorded each one ${EITHER}.`);
    expect(intro.textContent).not.toMatch(/has since been voided/);
  });
});
