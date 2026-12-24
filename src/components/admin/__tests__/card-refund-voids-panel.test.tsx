// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it } from "vitest";

import { CardRefundVoidsPanel, type CardRefundVoidPanelRow } from "@/components/admin/card-refund-voids-panel";
import { CARD_REFUND_VOIDS_TITLE } from "@/lib/bank-refund-void-follow-up-copy";

/**
 * #6010 (`INV-ADDPAY-069`): what an officer reads about a card refund whose
 * Xero credit note was voided, before the answer buttons ship.
 */
const row = (overrides: Partial<CardRefundVoidPanelRow> = {}): CardRefundVoidPanelRow => ({
  linkId: "link-1", bookingId: "booking-1", bookingReference: "B-123", creditNoteNumber: "CN-0456", heldCents: 4_000, noteAmountCents: 4_000,
  foundVoidedAt: "2026-06-30T00:00:00.000Z", retiredNotFoundInXero: false, ...overrides,
});
const listed = () => within(screen.getByRole("list", { name: CARD_REFUND_VOIDS_TITLE })).getAllByRole("listitem");

afterEach(cleanup);

describe("the voided card refund notes panel (#6010)", () => {
  it("shows nothing when nobody has to be asked", () => {
    render(<CardRefundVoidsPanel rows={[]} />);
    expect(screen.queryByText(CARD_REFUND_VOIDS_TITLE)).toBeNull();
  });

  it("names the booking, the money held and the voided note, and says the app makes none by itself", () => {
    render(<CardRefundVoidsPanel rows={[row()]} />);
    expect(listed()[0]).toHaveTextContent("Booking B-123: $40.00");
    expect(listed()[0]).toHaveTextContent("Xero credit note CN-0456 was found voided on 30 Jun 2026.");
    expect(screen.getByRole("link", { name: "Booking B-123" })).toHaveAttribute("href", expect.stringMatching(/\/booking-1$/));
    expect(screen.getByTestId("card-refund-voids-intro")).toHaveTextContent(
      "The amount is the refund money waiting for an answer: it now has no credit note. That may include a refund made after the note, so check the payment's refunds before you answer.",
    );
    expect(screen.getByTestId("card-refund-voids-intro")).toHaveTextContent("The app makes no new credit note by itself.");
  });

  it("says plainly that the answer buttons are still to come, and offers none", () => {
    render(<CardRefundVoidsPanel rows={[row()]} />);
    expect(screen.getByTestId("card-refund-voids-answers-coming")).toHaveTextContent(
      "You cannot answer these here yet: the answer buttons are coming in the next update. Please wait for them before making a credit note in Xero. If one has already been made by hand, keep its number so you can record it here.",
    );
    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  it("a retired note is called retired, never voided, and says to make no new note", () => {
    render(<CardRefundVoidsPanel rows={[row({ creditNoteNumber: "CN-0461", retiredNotFoundInXero: true })]} />);
    expect(listed()[0]).toHaveTextContent("CN-0461 was retired on 30 Jun 2026 because Xero does not hold it.");
    expect(listed()[0]).toHaveTextContent("Do not raise another credit note for it");
    expect(listed()[0]).not.toHaveTextContent("voided");
  });

  it("where the money held is not the note's own amount, says what now has no credit note, never that other notes cover the rest", () => {
    render(<CardRefundVoidsPanel rows={[row({ heldCents: 3_000, noteAmountCents: 8_000 }), row({ linkId: "link-2", noteAmountCents: null })]} />);
    const uncovered = "of this payment's refunds now has no credit note.";
    expect(listed()[0]).toHaveTextContent(`The note was for $80.00. $30.00 ${uncovered}`);
    expect(listed()[1]).toHaveTextContent(`The app cannot read the note's own amount. $40.00 ${uncovered}`);
    expect(screen.queryByText(/other notes/)).toBeNull();
  });
});
