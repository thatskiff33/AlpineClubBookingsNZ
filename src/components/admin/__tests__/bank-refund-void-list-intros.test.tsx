// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render";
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
 * fails. Word a retired row's line, notice or button label "voided", or tell it to raise its note again, and the
 * retired-row test fails; change a voided row's wording and the voided-row test fails.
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

  /** One row of each shape whose wording depends on the note's kind (#5233), Xero-voided or retired. */
  function rowsOf(retired: boolean): BankRefundVoidToAnswerRow[] {
    const base = { amountCents: 20_000, remainingCents: 20_000, foundVoidedAt: "2026-06-30T00:00:00.000Z", retiredNotFoundInXero: retired, pickableLines: [], partlyCoveredLines: [] };
    return [
      { ...base, linkId: "link-card", bookingId: "booking-1", bookingReference: "B-1", creditNoteNumber: "CN-1", reason: "card-refund" },
      { ...base, linkId: "link-paid", bookingId: "booking-2", bookingReference: "B-2", creditNoteNumber: "CN-2", reason: "paid-another-way" },
      {
        ...base, linkId: "link-part", bookingId: "booking-3", bookingReference: "B-3", creditNoteNumber: "CN-3", reason: "partly-picked",
        pickableLines: [{ lineId: "line-1", amountCents: 5_000, matchesNote: false, recordedAt: null }],
        partlyCoveredLines: [{ lineId: "line-2", amountCents: 5_000, coveredCents: 2_000, recordedAt: null }],
      },
    ];
  }

  /** Each row's visible text and its button's accessible name. */
  function rowWords() {
    return within(screen.getByRole("list", { name: "Voided or retired bank refund notes to answer" }))
      .getAllByRole("listitem")
      .map((item) => [item.textContent ?? "", ...within(item).getAllByRole("button").map((button) => button.getAttribute("aria-label") ?? "")].join(" | "));
  }

  it("a retired row never calls its note voided, nor tells the officer to raise a note again (`INV-PAY-172`)", () => {
    render(<BankRefundVoidsToAnswerPanel rows={rowsOf(true)} writesEnabled />);
    const words = rowWords();
    expect(words).toHaveLength(3);
    for (const text of words) {
      expect(text).not.toMatch(/voided/i);
      expect(text).not.toMatch(/raise (one|its credit note) (by hand|again)|raise one by hand/);
    }
    expect(words[0]).toContain("Do not raise another credit note for it. If Xero holds the original note after all, use Undo retirement, on the note's open item or on the booking's Sync from Xero now list.");
    expect(words[1]).toContain("That refund stays recorded. Do not raise another credit note for it. If Xero holds the original note after all, use Undo retirement");
    expect(words[2]).toContain("If the retired note recorded the rest of it, record the answer.");
    expect(words[2]).toContain("Pick the refund for the retired refund note on booking B-3");
    expect(words[0]).toContain("Answer the retired refund note on booking B-1");
  });

  it("the notice after answering a retired row names it retired, and a voided row's still says voided", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}), clone() { return this; } })));
    for (const retired of [true, false]) {
      render(<BankRefundVoidsToAnswerPanel rows={rowsOf(retired).slice(0, 1)} writesEnabled />);
      fireEvent.click(screen.getByRole("button", { name: `Answer the ${retired ? "retired" : "voided"} refund note on booking B-1` }));
      fireEvent.change(await screen.findByLabelText("What did you find, and what did you do? (required)"), { target: { value: "Checked Xero" } });
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Record the answer" }));
      await waitFor(() => expect(screen.getByText(`The ${retired ? "retired" : "voided"} refund note on booking B-1 was dealt with.`)).toHaveAttribute("role", "status"));
      cleanup();
    }
  });

  it("a voided row keeps its wording", () => {
    render(<BankRefundVoidsToAnswerPanel rows={rowsOf(false)} writesEnabled />);
    const words = rowWords();
    expect(words[0]).toContain("so raise one by hand in Xero if that refund should still show there.");
    expect(words[0]).toContain("Answer the voided refund note on booking B-1");
    expect(words[1]).toContain("That refund stays recorded: raise its credit note again from the Xero repair tool, then record the answer here.");
    expect(words[2]).toContain("If the voided note recorded the rest of it, check Xero and record the answer.");
    expect(words[2]).toContain("Pick the refund for the voided refund note on booking B-3");
    for (const text of words) expect(text).not.toContain("retired");
  });
});
