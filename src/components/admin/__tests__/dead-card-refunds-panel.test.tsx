// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  canEdit: true as boolean | undefined,
  refresh: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => mocks.canEdit,
}));

import { CardRefundsPaidTwiceList } from "@/components/admin/card-refunds-paid-twice-list";
import { STRIPE_MAY_HAVE_REFUNDED_WARNING } from "@/components/admin/dead-card-refund-last-failure-warnings";
import {
  DeadCardRefundsPanel,
  type DeadCardRefundPanelRow,
} from "@/components/admin/dead-card-refunds-panel";
import { xeroRefundNotePromise } from "@/components/admin/dead-card-refunds-xero-copy";
import { expectRecoveryAlertToHoldFocus } from "@/lib/__tests__/helpers/focus";
import type { DashboardRefundPanelChoice } from "@/components/admin/dead-card-refund-row-actions";
import type { AnswerOption, AnswerOutcome } from "@/lib/card-refund-answer-options";
import { LEGACY_GROUP_CARD_REFUND_TRY_AGAIN_REFUSAL } from "@/lib/card-refund-group-copy";
import { describeRefundMethod } from "@/lib/xero-refund-method";
import { servedAdminPathname } from "@/lib/admin-hubs";

/**
 * #3372 (owner, 7 Oct 2026: "Count + add close action"; #3924 round 4, U6):
 * the "Paid another way" dialog on the stuck-states page. The close's rules are
 * the server's (`card-refund-paid-another-way.test.ts`); this pins what the
 * treasurer sees and sends.
 */

function row(overrides: Partial<DeadCardRefundPanelRow> = {}): DeadCardRefundPanelRow {
  return {
    operationId: "op-1",
    bookingId: "b-1",
    bookingReference: "BK-0001",
    raisedAt: "2026-06-20T00:00:00.000Z",
    owedCents: 15_000,
    wholeAmountOnly: false,
    xeroRefundNote: "now",
    cardNoteCoversCents: 0,
    stripeMayHaveRefunded: false,
    laterStripeRefunds: [],
    tryCardAgainRefusal: null,
    paidAnotherWayRefusal: null,
    ...overrides,
  };
}

function respond(status: number, body: unknown) {
  mocks.fetch.mockResolvedValueOnce({ ok: status >= 200 && status < 300, status, json: async () => body });
}

/** The bank-transfer note's own wording, which the server page passes (`describeRefundMethod`). */
const BANK_NOTE_WORDING = describeRefundMethod("internet-banking");

function openDialog(subject = row()) {
  const view = render(<DeadCardRefundsPanel rows={[subject]} bankNoteWording={BANK_NOTE_WORDING} />);
  fireEvent.click(
    screen.getByRole("button", { name: `Close the card refund for booking ${subject.bookingReference} as paid another way` }),
  );
  return view;
}

const fullChoice = () => screen.getByRole("radio", { name: "Paid back in full" });
const partChoice = () => screen.getByRole("radio", { name: "Paid back part of it" });
// #4516 (owner, 2 Nov 2026): a part close's rest, asked exactly.
const keepsChoice = () => screen.getByRole("button", { name: "The club keeps the rest" });
const owedChoice = () => screen.getByRole("button", { name: "The rest is still owed to the member" });
const amountBox = () => screen.getByLabelText(/^Amount paid back \(/) as HTMLInputElement;
const noteBox = () => screen.getByLabelText("How was it paid back? (required)") as HTMLTextAreaElement;
const closeButton = () => screen.getByRole("button", { name: "Close as paid another way" });

beforeEach(() => {
  mocks.canEdit = true;
  vi.stubGlobal("fetch", mocks.fetch);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("the Paid another way dialog", () => {
  it("says up front what the close does and what is owed", () => {
    openDialog();

    expect(screen.getByText("$150.00 is still owed.")).toBeInTheDocument();
    // Round 7 (SSOT): the note's wording is the one home's, never spelled here.
    expect(
      screen.getByText(`Closing this queues a Xero refund credit note for the amount, worded "${BANK_NOTE_WORDING}". If an invoice already records the payment, the note credits that invoice.`),
    ).toBeInTheDocument();
    // #4368 (decision 7): settled here, never with a new Stripe dashboard refund; the old "wait for it" is gone.
    expect(screen.getByText("Settle it here, not with a new refund in the Stripe dashboard.")).toBeInTheDocument();
    expect(screen.queryByText(/wait for that refund/i)).not.toBeInTheDocument();
  });

  it("says no Xero note is queued where the app has no invoice it can credit - without claiming none is on its way", () => {
    openDialog(row({ xeroRefundNote: "none" }));
    expect(
      screen.getByText(/No Xero refund credit note is queued: the app has no Xero invoice it can credit for this money yet/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/there is no Xero invoice/)).not.toBeInTheDocument();
  });

  // #4381 (owner, 28 Nov 2026): the close keeps its waiting key, so a refund
  // recorded by hand would be credited twice once the note follows.
  it("MUTATION: a charge held as released credit - the note follows later, and the dialog says not to record it by hand", () => {
    openDialog(row({ xeroRefundNote: "after-credit-release" }));
    expect(
      screen.getByText(
        "No Xero refund credit note yet: this late card charge paid for released credit, which the app first records as a payment on the booking's Xero invoice. The note is queued automatically once it has. Do not record this refund by hand in Xero, or it would be credited twice.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/record the refund there by hand/)).not.toBeInTheDocument();
  });

  it("MUTATION: after a close of a charge held as released credit, the message says not to record it by hand", async () => {
    openDialog(row({ xeroRefundNote: "after-credit-release" }));
    fireEvent.click(fullChoice());
    fireEvent.change(noteBox(), { target: { value: "Bank transfer" } });
    respond(200, { success: true, xeroQueued: "refund-note-after-credit-release" });
    fireEvent.click(closeButton());

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "Closed. $150.00 recorded as paid back in full. No Xero refund credit note yet: this late card charge paid for released credit, which the app first records as a payment on the booking's Xero invoice. The note is queued automatically once it has. Do not record this refund by hand in Xero, or it would be credited twice.",
    );
  });

  // #3924 round 6 (owner, 8 Oct 2026: "Record receipt, then credit").
  it("MUTATION: says a late card charge Xero has no record of is recorded as a receipt first, then credited", () => {
    openDialog(row({ xeroRefundNote: "after-receipt" }));
    expect(
      screen.getByText(
        `Xero has no record of this late card charge yet. Closing it records the charge in Xero as a payment received into the Stripe account, then queues a Xero refund credit note for the amount, worded "${BANK_NOTE_WORDING}", against it.`,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/No Xero refund credit note is queued/)).not.toBeInTheDocument();
  });

  it("MUTATION: after a receipt-first close, the message says the note follows the receipt", async () => {
    openDialog(row({ xeroRefundNote: "after-receipt" }));
    fireEvent.click(fullChoice());
    fireEvent.change(noteBox(), { target: { value: "Bank transfer" } });
    respond(200, { success: true, xeroQueued: "receipt-then-refund-note" });
    fireEvent.click(closeButton());

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      `Closed. $150.00 recorded as paid back in full. The late card charge is queued to be recorded in Xero as a payment received into the Stripe account; its refund credit note, worded "${BANK_NOTE_WORDING}", follows once it is.`,
    );
  });

  it("MUTATION: makes the treasurer choose full or part - nothing is chosen for them, and no amount is shown until they do", () => {
    openDialog();
    fireEvent.change(noteBox(), { target: { value: "Bank transfer" } });

    expect(fullChoice()).not.toBeChecked();
    expect(partChoice()).not.toBeChecked();
    expect(screen.queryByLabelText(/^Amount paid back \(/)).not.toBeInTheDocument();
    expect(closeButton()).toBeDisabled();
    const hint = screen.getByText("Choose whether it was paid back in full or in part.");
    expect(closeButton()).toHaveAttribute("aria-describedby", hint.id);
  });

  it("'Paid back in full' fixes the amount at what is owed", () => {
    openDialog();
    fireEvent.click(fullChoice());
    expect(amountBox().value).toBe("150.00");
    expect(amountBox()).toBeDisabled();
  });

  it("requires the note: marked required, the button disabled with the reason beside it", () => {
    openDialog();
    fireEvent.click(fullChoice());

    expect(noteBox()).toHaveAttribute("aria-required", "true");
    expect(closeButton()).toBeDisabled();
    const hint = screen.getByText("Say how the member was paid back to close it.");
    expect(closeButton()).toHaveAttribute("aria-describedby", hint.id);

    fireEvent.change(noteBox(), { target: { value: "Bank transfer, ref 123" } });
    expect(closeButton()).toBeEnabled();
  });

  it("'Paid back part of it' asks for the amount, and warns - as a status the field names - what stops being owed", () => {
    openDialog();
    fireEvent.click(partChoice());
    fireEvent.change(noteBox(), { target: { value: "Bank transfer" } });

    expect(amountBox().value).toBe("");
    expect(amountBox()).toHaveAttribute("aria-required", "true");
    expect(closeButton()).toBeDisabled();

    fireEvent.change(amountBox(), { target: { value: "100.00" } });
    fireEvent.click(keepsChoice());
    const warning = screen.getByText("$50.00 will no longer be owed to the member: the club keeps it, as this close records.");
    expect(warning).toHaveAttribute("role", "status");
    expect(amountBox().getAttribute("aria-describedby")).toContain(warning.id);
    expect(closeButton()).toBeEnabled();
  });

  it("MUTATION (#4516): a part close asks what happens to the rest, with nothing chosen, and cannot close until it is answered", () => {
    openDialog();
    fireEvent.click(partChoice());
    fireEvent.change(noteBox(), { target: { value: "Bank transfer" } });
    fireEvent.change(amountBox(), { target: { value: "100.00" } });
    expect(screen.getByRole("group", { name: "What happens to the rest?" })).toBeInTheDocument();
    expect(keepsChoice()).toHaveAttribute("aria-pressed", "false");
    expect(owedChoice()).toHaveAttribute("aria-pressed", "false");
    expect(closeButton()).toBeDisabled();
    const hint = screen.getByText("Choose whether the club keeps the rest or it is still owed to the member.");
    expect(closeButton()).toHaveAttribute("aria-describedby", hint.id);
    fireEvent.click(owedChoice());
    expect(owedChoice()).toHaveAttribute("aria-pressed", "true");
    expect(keepsChoice()).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("$50.00 stays owed to the member, on this list, until it is closed.")).toHaveAttribute("role", "status");
    expect(closeButton()).toBeEnabled();
  });

  it("a full close asks nothing about a rest", () => {
    openDialog();
    fireEvent.click(fullChoice());
    expect(screen.queryByRole("button", { name: "The club keeps the rest" })).not.toBeInTheDocument();
  });

  it("MUTATION: never infers part from the amount: part of it must be less than is owed", () => {
    openDialog();
    fireEvent.click(partChoice());
    fireEvent.change(noteBox(), { target: { value: "Bank transfer" } });
    fireEvent.change(amountBox(), { target: { value: "150.00" } });
    expect(closeButton()).toBeDisabled();
    expect(screen.getAllByText(/Part of it must be less than the \$150\.00 still owed/).length).toBeGreaterThan(0);
  });

  it("closes a superseded payment's refund in full only, and the disabled part choice names why", () => {
    openDialog(row({ wholeAmountOnly: true }));
    expect(fullChoice()).toBeChecked();
    expect(partChoice()).toBeDisabled();
    expect(amountBox()).toBeDisabled();
    const why = screen.getByText(/closes for the whole amount/);
    // Round 7 (UX): linked to the disabled radio, so a screen reader hears it there.
    expect(partChoice()).toHaveAttribute("aria-describedby", why.id);
  });

  it("MUTATION: round 7 (UX): choosing part raises no alert before the treasurer has typed or left the box", () => {
    openDialog();
    fireEvent.click(partChoice());
    const amountAlerts = () =>
      screen.queryAllByRole("alert").filter((alert) => alert.textContent?.includes("Enter the amount paid back"));
    expect(amountAlerts()).toHaveLength(0);
    expect(amountBox()).not.toHaveAttribute("aria-invalid");
    // The disabled button still says why, beside it - as a hint, not an alert.
    const hint = screen.getByText("Enter the amount paid back. For $25.00, enter 25.00.");
    expect(closeButton()).toHaveAttribute("aria-describedby", hint.id);

    fireEvent.blur(amountBox());
    expect(amountBox()).toHaveAttribute("aria-invalid", "true");
    expect(amountAlerts()).toHaveLength(1);
  });

  it("flags a refund Stripe may have made after all, on its row and in its dialog", () => {
    openDialog(row({ stripeMayHaveRefunded: true }));
    expect(screen.getAllByText(STRIPE_MAY_HAVE_REFUNDED_WARNING)).toHaveLength(2);
  });

  it("names the Stripe refunds the app held it on, on its row and in its dialog (#5535)", () => {
    openDialog(row({ refundsToCheck: ["re_own", "re_other"] }));
    const named = screen.getAllByText(/Check these Stripe refunds before paying the member: re_own, re_other$/);
    expect(named).toHaveLength(2);
    expect(within(screen.getByRole("dialog")).getByText(/re_own, re_other/)).toBe(named[1]);
  });

  it("MUTATION: a row that waits for an officer to explain a hand-made refund says which, how much, when, and what each answer sends (ALP-1242)", () => {
    const debt = { operationId: "op-1", amountCents: 8_000, raisedAt: "2026-06-20T00:00:00.000Z", closed: false };
    const other = { ...debt, operationId: "op-2", amountCents: 3_000 };
    const sends = (sendCents: number): AnswerOutcome => ({ operationId: "op-1", kind: "part", sendCents, sendAt: null, on: [], reason: null });
    const waiting: Partial<DeadCardRefundPanelRow> = {
      owedCents: 8_000, refundsToCheck: ["re_hand", "re_own"], refundsToExplain: ["re_hand"], answerDebts: [debt, other],
      dashboardRefunds: [{ stripeRefundId: "re_hand", amountCents: 5_000, state: "ask", madeAt: "2026-06-18T00:00:00.000Z", options: [
        { debt, refusal: null, rows: [sends(3_000)] }, { debt: other, refusal: null, rows: [sends(6_000)] }, { debt: null, refusal: null, rows: [{ ...sends(8_000), kind: "release" }] },
      ] }],
    };
    const { rerender } = render(<DeadCardRefundsPanel rows={[row(waiting)]} bankNoteWording="bank" />);
    expect(screen.getByText(/^On hold: waiting for an officer/)).toHaveTextContent(
      "On hold: waiting for an officer to say what Stripe refund re_hand was for. It is $50.00, made on 18 Jun 2026. Someone made it by hand in Stripe, and the app can't tell what it was for. The member may still be owed the $80.00 of this card refund.",
    );
    expect(screen.getAllByText(/The app will send/).map((each) => each.textContent)).toEqual([
      "It repaid this card refund of $80.00 raised on 20 Jun 2026: The app will send $30.00 to the card now.",
      "It paid none of them (goodwill): The app will send $80.00 to the card now.",
    ]);
    // The others it is held on are still to be checked.
    expect(screen.getByText(/Check this Stripe refund before paying the member: re_own$/)).toBeInTheDocument();
    // Answered since, nobody is asked about it.
    rerender(<DeadCardRefundsPanel rows={[row({ ...waiting, dashboardRefunds: [{ ...waiting.dashboardRefunds![0]!, state: "answered" }] })]} bankNoteWording="bank" />);
    expect(screen.queryByText(/^On hold: waiting/)).toBeNull();
    expect(screen.getByText(/Check these Stripe refunds before paying the member: re_hand, re_own$/)).toBeInTheDocument();
  });

  it("MUTATION: with one of two hand-made refunds answered, asks about the other and does not say to check the answered one before paying (ALP-1242)", () => {
    const waiting: Partial<DeadCardRefundPanelRow> = {
      owedCents: 8_000, refundsToCheck: ["re_50", "re_30"], refundsToExplain: ["re_50", "re_30"], dashboardRefunds: [{ stripeRefundId: "re_30", amountCents: 3_000, state: "ask", options: [] }],
    };
    const { rerender } = render(<DeadCardRefundsPanel rows={[row(waiting)]} bankNoteWording="bank" />);
    expect(screen.getByText(/^On hold: waiting for an officer/)).toHaveTextContent("Stripe refund re_30 was for");
    expect(screen.queryByText(/before paying the member/)).toBeNull();
    // Another hold's refund, which nobody is asked about, is still to be checked.
    rerender(<DeadCardRefundsPanel rows={[row({ ...waiting, refundsToCheck: ["re_50", "re_30", "re_own"] })]} bankNoteWording="bank" />);
    expect(screen.getByText(/Check this Stripe refund before paying the member: re_own$/)).toBeInTheDocument();
  });

  it("MUTATION: says how much a refund matched to another card refund may have paid, and what is left to pay (INV-PAY-190)", () => {
    const said = (over: object, pattern: RegExp) => {
      const { unmount } = render(<DeadCardRefundsPanel rows={[row(over)]} bankNoteWording="bank" />);
      const count = screen.queryAllByText(pattern).length;
      unmount();
      return count;
    };
    const part = { owedCents: 8_000, refundsMayHavePaidCents: 6_000 };
    expect(said({ ...part, tryCardAgainRefusal: "No." }, /may already have paid \$60\.00 of this\. If it did, pay the member only the other \$20\.00, and choose that the club keeps the rest\. The app then records \$60\.00 as paid by the Stripe refund\.$/)).toBe(1);
    expect(said({ ...part, tryCardAgainRefusal: null }, /of this\. Use Try the card again if you can: the app checks that refund first\. If it did/)).toBe(1);
    expect(said({ ...part, tryCardAgainRefusal: null, refundsToCheck: ["re_1"] }, /Use Try the card again if you can/)).toBe(0); // already held
    expect(said({ ...part, wholeAmountOnly: true }, /If it did, do not pay the member again: tell whoever looks after the site\.$/)).toBe(1);
    expect(said({ ...part, refundsMayHavePaidCents: 8_000 }, /If it did, do not pay the member again/)).toBe(1);
    // The payment holds $10.00 less than the card refund is short of, and the Stripe refund paid that as well.
    expect(said({ ...part, owedBeyondPaymentCents: 1_000 }, /pay the member only the other \$20\.00, .* The app then records \$70\.00 as paid by the Stripe refund\.$/)).toBe(1);
    expect(said({ ...part, refundsMayHavePaidCents: 0 }, /matched to another card refund/)).toBe(0);
  });

  it("warns of nothing on a row nothing held and no timeout stopped", () => {
    openDialog(row({ refundsToCheck: [] }));
    expect(screen.queryByText(/The app sent nothing/)).toBeNull();
    expect(screen.queryByText(STRIPE_MAY_HAVE_REFUNDED_WARNING)).toBeNull();
  });

  it("MUTATION: sends 'full' with the whole amount, then thanks with the Xero outcome and refreshes", async () => {
    openDialog();
    fireEvent.click(fullChoice());
    fireEvent.change(noteBox(), { target: { value: "Bank transfer, ref 123" } });
    respond(200, { success: true, xeroQueued: "refund-note" });
    fireEvent.click(closeButton());

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
    expect(mocks.fetch).toHaveBeenCalledWith(
      "/api/admin/payments/card-refunds/op-1/paid-another-way",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          amountCents: 15_000,
          paidBack: "full",
          expectedOwedCents: 15_000,
          note: "Bank transfer, ref 123",
          confirmed: true,
        }),
      }),
    );
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      `Closed. $150.00 recorded as paid back in full. Its Xero refund credit note, worded "${BANK_NOTE_WORDING}", is queued.`,
    );
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("MUTATION (INV-PAY-190): sends what the warning said a Stripe refund may have paid; where that moves, the choice is made again", async () => {
    const warned = (refundsMayHavePaidCents: number) => row({ refundsMayHavePaidCents });
    const { rerender } = openDialog(warned(6_000));
    fireEvent.click(partChoice());
    fireEvent.change(amountBox(), { target: { value: "90.00" } });
    rerender(<DeadCardRefundsPanel rows={[warned(5_000)]} bankNoteWording={BANK_NOTE_WORDING} />);
    expect(screen.getByText(/may already have paid of this changed since you opened it/)).toBeInTheDocument();
    expect(partChoice()).not.toBeChecked();
    fireEvent.click(partChoice());
    fireEvent.change(amountBox(), { target: { value: "100.00" } });
    fireEvent.click(keepsChoice());
    fireEvent.change(noteBox(), { target: { value: "Bank transfer" } });
    respond(200, { success: true, xeroQueued: "nothing" });
    fireEvent.click(closeButton());
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
    expect(JSON.parse(mocks.fetch.mock.calls.at(-1)![1].body)).toMatchObject({ amountCents: 10_000, rest: "club-keeps", expectedMayHavePaidCents: 5_000 });
  });

  it("MUTATION (ALP-1347): says the warned amount is recorded as paid by that refund, and only what is beyond it is kept", async () => {
    openDialog(row({ refundsMayHavePaidCents: 5_000 }));
    fireEvent.click(partChoice());
    fireEvent.click(keepsChoice());
    fireEvent.change(amountBox(), { target: { value: "100.00" } });
    expect(screen.getByText("$50.00 will be recorded as paid by the Stripe refund this row warns of. If that refund fails, it is owed again on this list.")).toHaveAttribute("role", "status");
    fireEvent.change(amountBox(), { target: { value: "120.00" } });
    expect(screen.getByText(/^\$30\.00 will be recorded as paid by the Stripe refund/)).toBeInTheDocument();
    expect(screen.queryByText(/the club keeps it, as this close records/)).toBeNull();
    fireEvent.change(amountBox(), { target: { value: "90.00" } });
    expect(screen.getByText(/^\$50\.00 will be recorded .* \$10\.00 will no longer be owed to the member: the club keeps it, as this close records\.$/)).toBeInTheDocument();
    fireEvent.change(noteBox(), { target: { value: "Bank transfer" } });
    respond(200, { success: true, xeroQueued: "nothing" });
    fireEvent.click(closeButton());
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringMatching(/^Closed\. \$90\.00 recorded as paid back; \$50\.00 is recorded as paid by a Stripe refund, and \$10\.00 is kept by the club and no longer owed\. /)));
  });

  it("MUTATION (ALP-1347): names both where the row warns of two", async () => {
    openDialog(row({ refundsMayHavePaidCents: 5_000, refundsMayHavePaidCount: 2 }));
    expect(screen.getAllByText(/^Stripe refunds matched to other card refunds came to more than those needed, and may already have paid \$50\.00 of this\. .*If they did, pay the member only the other \$100\.00, .* as paid by the Stripe refunds\.$/).length).toBeGreaterThan(0);
    fireEvent.click(partChoice());
    fireEvent.click(keepsChoice());
    fireEvent.change(amountBox(), { target: { value: "100.00" } });
    expect(screen.getByText("$50.00 will be recorded as paid by the Stripe refunds this row warns of. If one of them fails, what it paid is owed again on this list.")).toBeInTheDocument();
    fireEvent.change(noteBox(), { target: { value: "Bank transfer" } });
    respond(200, { success: true, xeroQueued: "nothing" });
    fireEvent.click(closeButton());
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringMatching(/\$50\.00 is recorded as paid by Stripe refunds\./)));
  });

  it("MUTATION (ALP-1347): counts what the payment no longer holds as paid by that refund too, and none of it as kept", async () => {
    openDialog(row({ refundsMayHavePaidCents: 4_000, owedBeyondPaymentCents: 1_000 }));
    fireEvent.click(partChoice());
    fireEvent.click(keepsChoice());
    fireEvent.change(amountBox(), { target: { value: "110.00" } });
    expect(screen.getByText(/^\$50\.00 will be recorded as paid by the Stripe refund/)).not.toHaveTextContent("the club keeps it");
    fireEvent.change(noteBox(), { target: { value: "Bank transfer" } });
    respond(200, { success: true, xeroQueued: "nothing" });
    fireEvent.click(closeButton());
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringMatching(/^Closed\. \$110\.00 recorded as paid back; \$50\.00 is recorded as paid by a Stripe refund\./)));
  });

  it("MUTATION: sends 'partial' with the amount typed, and says what is no longer owed", async () => {
    openDialog();
    fireEvent.click(partChoice());
    fireEvent.change(amountBox(), { target: { value: "100.00" } });
    fireEvent.click(keepsChoice());
    fireEvent.change(noteBox(), { target: { value: "Bank transfer" } });
    respond(200, { success: true, xeroQueued: "nothing" });
    fireEvent.click(closeButton());

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
    expect(mocks.fetch).toHaveBeenCalledWith(
      "/api/admin/payments/card-refunds/op-1/paid-another-way",
      expect.objectContaining({
        body: JSON.stringify({
          amountCents: 10_000,
          paidBack: "partial",
          rest: "club-keeps",
          expectedOwedCents: 15_000,
          note: "Bank transfer",
          confirmed: true,
        }),
      }),
    );
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "Closed. $100.00 recorded as paid back; the other $50.00 is kept by the club and no longer owed. No Xero refund credit note was queued: check the refund is recorded in Xero.",
    );
  });

  // #3924 round 8 (UX): the row is gone after a close, so focus goes to the
  // list's status line, which says what was done.
  it("MUTATION: after a close, focus moves to the list's status line, which says what was done", async () => {
    openDialog();
    fireEvent.click(fullChoice());
    fireEvent.change(noteBox(), { target: { value: "Bank transfer" } });
    respond(200, { success: true, xeroQueued: "refund-note" });
    fireEvent.click(closeButton());

    const notice = await screen.findByText("The card refund for booking BK-0001 was closed as paid another way.");
    expect(notice).toHaveAttribute("role", "status");
    await waitFor(() => expect(document.activeElement).toBe(notice));
  });

  // #4104 delta review (D4, D8): a refund Stripe failed later, whose card note
  // is still in Xero - the dialog says how much it covers, for a close of any
  // amount, and the list says why the app will not ask Stripe again.
  it("a refund whose card note Xero still holds: the dialog says how much it covers and what a part close leaves", async () => {
    openDialog(row({ xeroRefundNote: "covered-by-card-note", cardNoteCoversCents: 4_000 }));
    expect(screen.getByText(/later reported it failed - a retry that failed again/)).toBeInTheDocument();
    expect(
      screen.getByText(
        `Closing this queues two Xero documents: an invoice for $40.00 recording the failed card refund's money back in the Stripe account, and a Xero refund credit note for the full amount you pay back, worded "${BANK_NOTE_WORDING}". If you pay back less than $40.00, Xero's note credits more than went back: the Xero reconciliation report lists the difference as refund coverage above the refunded total, for you to correct in Xero.`,
      ),
    ).toBeInTheDocument();
    fireEvent.click(fullChoice());
    fireEvent.change(noteBox(), { target: { value: "Bank transfer" } });
    respond(200, { success: true, xeroQueued: "stripe-reversal-and-bank-note" });
    fireEvent.click(closeButton());
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        `Closed. $150.00 recorded as paid back in full. An invoice recording the failed card refund's money back in the Stripe account, for the amount its card note covered, is queued, and a Xero refund credit note worded "${BANK_NOTE_WORDING}" is queued for the full amount paid back.`,
      ),
    );
  });

  // #3924 round 8 (owner, 8 Oct 2026: "Raise a refund note for all").
  it("a late charge whose invoice is on its way to Xero: the dialog and the message say its note follows that invoice", async () => {
    openDialog(row({ xeroRefundNote: "after-receipt-on-its-way" }));
    expect(
      screen.getByText(
        `This late card charge's invoice is on its way to Xero but is not there yet. Once it is, a Xero refund credit note for the amount, worded "${BANK_NOTE_WORDING}", is queued against it.`,
      ),
    ).toBeInTheDocument();
    fireEvent.click(fullChoice());
    fireEvent.change(noteBox(), { target: { value: "Bank transfer" } });
    respond(200, { success: true, xeroQueued: "refund-note-after-receipt" });
    fireEvent.click(closeButton());
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        `Closed. $150.00 recorded as paid back in full. Its Xero refund credit note, worded "${BANK_NOTE_WORDING}", follows once the late card charge's invoice reaches Xero.`,
      ),
    );
  });

  // #3924 round 9: a receipt only an officer's retry sends is never said to
  // be on its way, before or after the close. Round 10: a record that may
  // already be in Xero is checked first, and if it is there it is marked
  // resolved and this refund recorded by hand - never retried blind.
  const HELD =
    "This late card charge's Xero record (its change invoice or its own receipt) failed and may already be in Xero, so check Xero first. If it is not there, retry it from the Xero operations list, and ";
  const HELD_END = ". If it is already in Xero, mark it resolved as fixed in Xero and record this refund by hand.";
  const FAILED = "This late card charge's invoice failed before it reached Xero. Retry it from the Xero operations list, and ";
  it.each([
    ["after-receipt-held-for-officer", "receipt-held-for-officer", HELD, HELD_END],
    ["after-receipt-failed", "refund-note-after-failed-receipt", FAILED, "."],
  ] as const)("MUTATION: rounds 9-10: %s - the dialog and the message say what the officer does, and the note follows a retry", async (promise, queued, instruction, end) => {
    openDialog(row({ xeroRefundNote: promise }));
    expect(
      screen.getByText(
        `Closing this does not send the late card charge's Xero record. ${instruction}once it is in Xero a Xero refund credit note for the amount, worded "${BANK_NOTE_WORDING}", is queued against it${end}`,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/on its way/)).not.toBeInTheDocument();
    fireEvent.click(fullChoice());
    fireEvent.change(noteBox(), { target: { value: "Bank transfer" } });
    respond(200, { success: true, xeroQueued: queued });
    fireEvent.click(closeButton());
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        `Closed. $150.00 recorded as paid back in full. ${instruction}its refund credit note, worded "${BANK_NOTE_WORDING}", follows${end}`,
      ),
    );
  });

  // #3924 round 9 (UX): the card stays when its last row closes, so focus
  // still lands on its status line, and it says the list is empty.
  it("MUTATION: round 9: closing the last row keeps the card, its status line and focus, and says the list is empty", async () => {
    const { rerender } = openDialog();
    fireEvent.click(fullChoice());
    fireEvent.change(noteBox(), { target: { value: "Bank transfer" } });
    respond(200, { success: true, xeroQueued: "refund-note" });
    fireEvent.click(closeButton());
    const notice = await screen.findByText("The card refund for booking BK-0001 was closed as paid another way.");
    rerender(<DeadCardRefundsPanel rows={[]} bankNoteWording={BANK_NOTE_WORDING} />);
    expect(screen.getByText("Card refunds Stripe gave up on")).toBeInTheDocument();
    expect(screen.getByText("No card refunds are waiting to be closed.")).toBeInTheDocument();
    expect(notice).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(notice));
  });

  it("a list that never had a row renders nothing", () => {
    const { container } = render(<DeadCardRefundsPanel rows={[]} bankNoteWording={BANK_NOTE_WORDING} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows a 409 in the dialog as a focused alert, and refreshes the list beneath it", async () => {
    openDialog();
    fireEvent.click(fullChoice());
    fireEvent.change(noteBox(), { target: { value: "Bank transfer" } });
    respond(409, { error: "This card refund changed while you were closing it - refresh and try again." });
    fireEvent.click(closeButton());

    const alert = await screen.findByText(/This card refund changed while you were closing it/);
    await expectRecoveryAlertToHoldFocus(alert.closest("[role=alert]"));
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    // The dialog stays open on the refusal.
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("shows any other refusal without refreshing", async () => {
    openDialog();
    fireEvent.click(fullChoice());
    fireEvent.change(noteBox(), { target: { value: "Bank transfer" } });
    respond(400, { error: "Say how the member was paid back - a note is required." });
    fireEvent.click(closeButton());

    await screen.findByText("Say how the member was paid back - a note is required.");
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
});

describe("#3924 round 5 (UX F1): the dialog reads its refund from the list, so a refresh cannot leave it stale", () => {
  it("MUTATION: what is owed moved: the typed amount resets, and the dialog says so", () => {
    const { rerender } = openDialog();
    fireEvent.click(partChoice());
    fireEvent.change(amountBox(), { target: { value: "100.00" } });
    const statusesBefore = within(screen.getByRole("dialog")).getAllByRole("status");

    rerender(<DeadCardRefundsPanel rows={[row({ owedCents: 9_000 })]} bankNoteWording={BANK_NOTE_WORDING} />);

    expect(amountBox().value).toBe("");
    expect(screen.getByText("$90.00 is still owed.")).toBeInTheDocument();
    // Round 7 (UX): the notice lands in a live region that was already there.
    expect(statusesBefore).toContain(
      screen.getByText("What is still owed changed to $90.00 since you opened this. Check the amount before closing it."),
    );
    expect(
      screen.getByText("What is still owed changed to $90.00 since you opened this. Check the amount before closing it."),
    ).toHaveAttribute("role", "status");
  });

  it("'full' follows what is owed now, never the figure the dialog opened with", async () => {
    const { rerender } = openDialog();
    fireEvent.click(fullChoice());
    fireEvent.change(noteBox(), { target: { value: "Bank transfer" } });
    rerender(<DeadCardRefundsPanel rows={[row({ owedCents: 9_000 })]} bankNoteWording={BANK_NOTE_WORDING} />);

    expect(amountBox().value).toBe("90.00");
    respond(200, { success: true, xeroQueued: "refund-note" });
    fireEvent.click(closeButton());
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
    expect(mocks.fetch).toHaveBeenCalledWith(
      expect.any(String),
      // Round 7 (C7): with the owed figure the dialog now shows.
      expect.objectContaining({
        body: expect.stringContaining('"amountCents":9000,"paidBack":"full","expectedOwedCents":9000'),
      }),
    );
  });

  it("MUTATION: the refund left the list: the dialog closes, the page says why, and focus moves to that status line", async () => {
    const { rerender } = openDialog();
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    rerender(<DeadCardRefundsPanel rows={[]} bankNoteWording={BANK_NOTE_WORDING} />);

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const notice = screen.getByText(/That card refund is no longer waiting to be closed/);
    expect(notice).toHaveAttribute("role", "status");
    // Round 10: never left on a vanished dialog's button.
    await waitFor(() => expect(document.activeElement).toBe(notice));
  });
});

describe("the closes Stripe paid as well", () => {
  it("names the booking, both amounts and when it was closed", () => {
    render(
      <CardRefundsPaidTwiceList
        rows={[
          {
            operationId: "op-2",
            bookingId: "b-2",
            bookingReference: "BK-0002",
            closedAt: "2026-06-25T00:00:00.000Z",
            paidAnotherWayCents: 9_000,
            refundedByCardCents: 9_000,
          },
        ]}
      />,
    );
    expect(screen.getByRole("link", { name: "Booking BK-0002" })).toHaveAttribute("href", servedAdminPathname("/admin/bookings/b-2"));
    expect(screen.getByText(/\$90\.00 refunded to the card after \$90\.00 was paid back another way/)).toBeInTheDocument();
    expect(screen.getByText(/so the member was paid back twice/)).toBeInTheDocument();
  });
});

// #3372 (owner, 9 Oct 2026: "Add a 'Resolved' button").
describe("marking a paid-twice row Resolved", () => {
  const twice = {
    operationId: "op-2",
    bookingId: "b-2",
    bookingReference: "BK-0002",
    closedAt: "2026-06-25T00:00:00.000Z",
    paidAnotherWayCents: 9_000,
    refundedByCardCents: 9_000,
  };
  const resolveButton = () => screen.getByRole("button", { name: "Mark resolved" });
  const resolveNote = () => screen.getByLabelText("How was it sorted out? (required)") as HTMLTextAreaElement;

  function openResolve(rows = [twice]) {
    const view = render(<CardRefundsPaidTwiceList rows={rows} />);
    fireEvent.click(screen.getByRole("button", { name: `Mark booking ${rows[0]!.bookingReference} resolved` }));
    return view;
  }

  it("MUTATION: requires a note on how it was sorted out, with the reason beside the disabled button", () => {
    openResolve();
    expect(resolveNote()).toHaveAttribute("aria-required", "true");
    expect(resolveButton()).toBeDisabled();
    const hint = screen.getByText("Say how it was sorted out to mark it resolved.");
    expect(resolveButton()).toHaveAttribute("aria-describedby", hint.id);
    expect(screen.getByText(/Nothing is refunded or charged, and nothing is sent to Xero/)).toBeInTheDocument();
    fireEvent.change(resolveNote(), { target: { value: "Member paid the extra back" } });
    expect(resolveButton()).toBeEnabled();
  });

  it("MUTATION: sends the note for that row, then says it left the list and refreshes", async () => {
    openResolve();
    fireEvent.change(resolveNote(), { target: { value: "Member paid the extra back, ref 9" } });
    respond(200, { success: true });
    fireEvent.click(resolveButton());

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
    expect(mocks.fetch).toHaveBeenCalledWith(
      "/api/admin/payments/card-refunds/op-2/paid-twice-resolved",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          note: "Member paid the extra back, ref 9",
          expectedRefundedByCardCents: 9_000,
          confirmed: true,
        }),
      }),
    );
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "Marked resolved. Booking BK-0002 has left the list, and your note is in the audit log.",
    );
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("names the row plainly in the dialog's title", () => {
    openResolve();
    expect(screen.getByRole("dialog", { name: "Mark this card refund, paid back twice, as resolved?" })).toBeInTheDocument();
  });

  // #3924 round 8 (concurrency): a Stripe refund recorded while the dialog is
  // open is said, and the figure sent is the one now shown.
  it("MUTATION: a further card refund while it is open is said, and the figure sent is the one shown", async () => {
    const { rerender } = openResolve();
    rerender(<CardRefundsPaidTwiceList rows={[{ ...twice, refundedByCardCents: 12_000 }]} />);
    expect(
      screen.getByText("Stripe has now refunded $120.00 to the card. Check it is sorted out before marking it resolved."),
    ).toHaveAttribute("role", "status");
    fireEvent.change(resolveNote(), { target: { value: "Sorted" } });
    respond(200, { success: true });
    fireEvent.click(resolveButton());
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
    expect(JSON.parse(mocks.fetch.mock.calls[0]![1].body)).toMatchObject({ expectedRefundedByCardCents: 12_000 });
  });

  it("MUTATION: after Resolved, focus moves to the list's status line, which says what was done", async () => {
    openResolve();
    fireEvent.change(resolveNote(), { target: { value: "Sorted" } });
    respond(200, { success: true });
    fireEvent.click(resolveButton());
    const notice = await screen.findByText("Booking BK-0002 was marked resolved.");
    expect(notice).toHaveAttribute("role", "status");
    await waitFor(() => expect(document.activeElement).toBe(notice));
  });

  it("MUTATION: round 9: resolving the last row keeps the card, its status line and focus, and says the list is empty", async () => {
    const { rerender } = openResolve();
    fireEvent.change(resolveNote(), { target: { value: "Sorted" } });
    respond(200, { success: true });
    fireEvent.click(resolveButton());
    const notice = await screen.findByText("Booking BK-0002 was marked resolved.");
    rerender(<CardRefundsPaidTwiceList rows={[]} />);
    expect(screen.getByText("Card refunds paid back twice")).toBeInTheDocument();
    expect(screen.getByText("No card refunds paid back twice are left to resolve.")).toBeInTheDocument();
    expect(notice).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(notice));
  });

  it("a paid-twice list that never had a row renders nothing", () => {
    const { container } = render(<CardRefundsPaidTwiceList rows={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows a 409 in the dialog as a focused alert and refreshes; the refresh dropping the row closes it and says why", async () => {
    const { rerender } = openResolve();
    fireEvent.change(resolveNote(), { target: { value: "Sorted" } });
    respond(409, { error: "This card refund is no longer on the paid-twice list. The list has been refreshed." });
    fireEvent.click(resolveButton());

    const alert = await screen.findByText(/no longer on the paid-twice list/);
    await expectRecoveryAlertToHoldFocus(alert.closest("[role=alert]"));
    expect(mocks.refresh).toHaveBeenCalledTimes(1);

    rerender(<CardRefundsPaidTwiceList rows={[]} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const notice = screen.getByText(/That card refund is no longer on this list/);
    expect(notice).toHaveAttribute("role", "status");
    // Round 10: focus moves to the status line that says why.
    await waitFor(() => expect(document.activeElement).toBe(notice));
  });

  it("a finance viewer without edit sees the row and the banner, and cannot open it", () => {
    mocks.canEdit = false;
    render(<CardRefundsPaidTwiceList rows={[twice]} />);
    expect(screen.getByTestId("admin-view-only-banner")).toHaveTextContent(/view-only access/i);
    const button = screen.getByRole("button", { name: "Mark booking BK-0002 resolved" });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("view-only", () => {
  it("a finance viewer without edit sees the list and the banner, and cannot open the close", () => {
    mocks.canEdit = false;
    render(<DeadCardRefundsPanel rows={[row()]} bankNoteWording={BANK_NOTE_WORDING} />);

    expect(screen.getByTestId("admin-view-only-banner")).toHaveTextContent(/view-only access/i);
    expect(screen.getByText(/\$150\.00 still owed/)).toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Close the card refund for booking BK-0001 as paid another way" });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

/**
 * #4368 (owner decision, 25 Oct 2026: "build as shown in the mock-up"): beside
 * "Paid another way", "Try the card again", and on a row with nothing left
 * owed, "Nothing left owed". Their rules are the server's
 * (`card-refund-dead-row-actions.test.ts`); this pins what the treasurer sees
 * and sends, and that both are view-only exactly as the close is.
 */
const COVERING = { stripeRefundId: "re_later_1", amountCents: 15_000, madeAt: "2026-06-25T00:00:00.000Z" };
const settledRow = (overrides: Partial<DeadCardRefundPanelRow> = {}) =>
  row({ owedCents: 0, laterStripeRefunds: [COVERING], tryCardAgainRefusal: "Nothing is left owed on this card refund, so there is nothing to send to the card.", ...overrides });
const tryAgainButton = () => screen.getByRole("button", { name: "Try the card again for the card refund on booking BK-0001" });
const nothingLeftButton = () => screen.getByRole("button", { name: "Close the card refund for booking BK-0001 with nothing left owed" });

describe("#4368: the list's guidance (decision 7)", () => {
  it("MUTATION: says to settle each refund here - Paid another way, Try the card again or Nothing left owed - never with a new dashboard refund", () => {
    render(<DeadCardRefundsPanel rows={[row()]} bankNoteWording={BANK_NOTE_WORDING} />);
    const card = screen.getByRole("list", { name: "Card refunds Stripe gave up on" }).parentElement!;
    expect(card).toHaveTextContent("close it with Paid another way");
    expect(card).toHaveTextContent("use Try the card again");
    expect(card).toHaveTextContent("close it with Nothing left owed");
    expect(card).toHaveTextContent("Do not settle one with a new refund in the Stripe dashboard.");
    expect(card).not.toHaveTextContent(/wait for that refund/i);
  });
});

describe("#4368: Try the card again (decision 5)", () => {
  it("MUTATION: asks for confirmation first - nothing is sent until the treasurer confirms", () => {
    render(<DeadCardRefundsPanel rows={[row()]} bankNoteWording={BANK_NOTE_WORDING} />);
    fireEvent.click(tryAgainButton());
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Try the card again?")).toBeInTheDocument();
    expect(dialog).toHaveTextContent("The app will ask Stripe to refund up to $150.00 to the member's card again.");
    expect(dialog).toHaveTextContent("reads the refunds Stripe already holds on the charge");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("MUTATION: sends the figure it showed, confirmed, then says what happens and refreshes", async () => {
    render(<DeadCardRefundsPanel rows={[row()]} bankNoteWording={BANK_NOTE_WORDING} />);
    fireEvent.click(tryAgainButton());
    respond(200, { success: true });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Try the card again" }));

    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    expect(mocks.fetch).toHaveBeenCalledWith(
      "/api/admin/payments/card-refunds/op-1/try-card-again",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ expectedOwedCents: 15_000, confirmed: true }) }),
    );
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("The card will be asked for $150.00 again shortly."));
    expect(mocks.refresh).toHaveBeenCalled();
    const notice = await screen.findByText("The card refund for booking BK-0001 will be tried on the card again.");
    expect(notice).toHaveAttribute("role", "status");
    await waitFor(() => expect(document.activeElement).toBe(notice));
  });

  it("MUTATION: says when, where the rest of a refund an answer cut waits its time (ALP-1203)", async () => {
    render(<DeadCardRefundsPanel rows={[row()]} bankNoteWording={BANK_NOTE_WORDING} />);
    fireEvent.click(tryAgainButton());
    respond(200, { success: true, sendAt: "2099-01-05T01:00:00.000Z" });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Try the card again" }));
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringMatching(/^The card will be asked for \$150\.00 again at .*2099.*\.$/)));
  });

  it("shows a 409 in the dialog and refreshes the list beneath it", async () => {
    render(<DeadCardRefundsPanel rows={[row()]} bankNoteWording={BANK_NOTE_WORDING} />);
    fireEvent.click(tryAgainButton());
    respond(409, { error: "What is still owed on this card refund changed since you opened it." });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Try the card again" }));

    expect(await within(screen.getByRole("dialog")).findByText(/changed since you opened it/)).toBeInTheDocument();
    expect(mocks.refresh).toHaveBeenCalled();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it("MUTATION (review UX-4): a refresh that makes the re-arm refused closes its open dialog and says why", () => {
    const view = render(<DeadCardRefundsPanel rows={[row()]} bankNoteWording={BANK_NOTE_WORDING} />);
    fireEvent.click(tryAgainButton());
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    view.rerender(
      <DeadCardRefundsPanel rows={[row({ tryCardAgainRefusal: "A refund Stripe failed later is on this payment." })]} bankNoteWording={BANK_NOTE_WORDING} />,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("That card refund changed, so its dialog was closed. The list is up to date.")).toBeInTheDocument();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("MUTATION: where the re-arm would refuse, the row says why and offers no button", () => {
    const refusal = "Stripe may have made this refund after all; check the Stripe dashboard.";
    render(<DeadCardRefundsPanel rows={[row({ tryCardAgainRefusal: refusal })]} bankNoteWording={BANK_NOTE_WORDING} />);
    expect(screen.getByText(refusal)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Try the card again/ })).not.toBeInTheDocument();
    // "Paid another way" stays offered.
    expect(screen.getByRole("button", { name: "Close the card refund for booking BK-0001 as paid another way" })).toBeEnabled();
  });
});

describe("#4368: Nothing left owed", () => {
  it("MUTATION: a row whose owed figure reads $0 stays on the list, says so, and offers only Nothing left owed", () => {
    render(<DeadCardRefundsPanel rows={[settledRow()]} bankNoteWording={BANK_NOTE_WORDING} />);
    expect(screen.getByText(/nothing left owed/)).toBeInTheDocument();
    expect(nothingLeftButton()).toBeEnabled();
    expect(screen.queryByRole("button", { name: /as paid another way/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Try the card again/ })).not.toBeInTheDocument();
  });

  it("MUTATION: names the later Stripe refund that covers it, and says nothing moves", () => {
    render(<DeadCardRefundsPanel rows={[settledRow()]} bankNoteWording={BANK_NOTE_WORDING} />);
    fireEvent.click(nothingLeftButton());
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("re_later_1 ($150.00, 25 Jun 2026)");
    expect(dialog).toHaveTextContent("moves no money, sends nothing to Stripe and changes nothing in Xero");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("MUTATION: sends the refunds it named, confirmed, then says it closed and refreshes", async () => {
    render(<DeadCardRefundsPanel rows={[settledRow()]} bankNoteWording={BANK_NOTE_WORDING} />);
    fireEvent.click(nothingLeftButton());
    respond(200, { success: true });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close with nothing left owed" }));

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith(
        "/api/admin/payments/card-refunds/op-1/nothing-left-owed",
        expect.objectContaining({ body: JSON.stringify({ expectedStripeRefundIds: ["re_later_1"], confirmed: true }) }),
      ),
    );
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
    expect(await screen.findByText("The card refund for booking BK-0001 was closed with nothing left owed.")).toHaveAttribute("role", "status");
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it("a refresh that puts money owed back on the row closes its open dialog and says why", () => {
    const view = render(<DeadCardRefundsPanel rows={[settledRow()]} bankNoteWording={BANK_NOTE_WORDING} />);
    fireEvent.click(nothingLeftButton());
    view.rerender(<DeadCardRefundsPanel rows={[row()]} bankNoteWording={BANK_NOTE_WORDING} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("That card refund changed, so its dialog was closed. The list is up to date.")).toBeInTheDocument();
  });
});

describe("#4368: both new buttons are view-only without edit rights, as Paid another way is", () => {
  it("MUTATION: Try the card again is disabled for a finance viewer without edit, and opens nothing", () => {
    mocks.canEdit = false;
    render(<DeadCardRefundsPanel rows={[row()]} bankNoteWording={BANK_NOTE_WORDING} />);
    expect(screen.getByTestId("admin-view-only-banner")).toBeInTheDocument();
    expect(tryAgainButton()).toBeDisabled();
    fireEvent.click(tryAgainButton());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("MUTATION: Nothing left owed is disabled for a finance viewer without edit, and opens nothing", () => {
    mocks.canEdit = false;
    render(<DeadCardRefundsPanel rows={[settledRow()]} bankNoteWording={BANK_NOTE_WORDING} />);
    expect(nothingLeftButton()).toBeDisabled();
    fireEvent.click(nothingLeftButton());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("#4851: a dead refund out of the group organiser's card", () => {
  const paidAnotherWay = () => screen.getByRole("button", { name: "Close the card refund for booking BK-0001 as paid another way" });

  it("a per-joiner row offers both buttons and says the money is the organiser's", () => {
    render(
      <DeadCardRefundsPanel
        rows={[row({ settleKind: "organiser-child", wholeAmountOnly: true, xeroRefundNote: "none" })]}
        bankNoteWording={BANK_NOTE_WORDING}
      />,
    );
    expect(screen.getByText("This money is the group organiser's, for the whole amount.")).toBeInTheDocument();
    expect(tryAgainButton()).toBeEnabled();
    expect(paidAnotherWay()).toBeEnabled();
    expect(screen.queryByRole("button", { name: /nothing left owed/i })).not.toBeInTheDocument();
    fireEvent.click(paidAnotherWay());
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("If Stripe already has the refund, this records it and pays nobody again.");
    expect(dialog).toHaveTextContent("This refund is the organiser's and closes for the whole amount.");
    expect(within(dialog).getByRole("radio", { name: "Paid back part of it" })).toBeDisabled();
  });

  // #5267: the joiner's invoice is credited by the app; nobody is asked to do it by hand.
  it("MUTATION: a per-joiner row promises the joiner's bank refund note, and the close says it is queued", async () => {
    openDialog(row({ settleKind: "organiser-child", wholeAmountOnly: true, xeroRefundNote: "now" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent(xeroRefundNotePromise("now", BANK_NOTE_WORDING));
    expect(dialog).not.toHaveTextContent(/by hand|emailed/);
    fireEvent.click(fullChoice());
    fireEvent.change(noteBox(), { target: { value: "Bank transfer to the organiser" } });
    respond(200, { success: true, outcome: "bank", xeroQueued: "refund-note" });
    fireEvent.click(closeButton());
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
    expect(mocks.toastSuccess).toHaveBeenCalledWith(`The bank payment is recorded. Its Xero refund credit note, worded "${BANK_NOTE_WORDING}", is queued.`);
  });

  it("an old whole-group close whose joiners are not all in Xero says the rest need checking", async () => {
    openDialog(row({ settleKind: "legacy-group", wholeAmountOnly: true, xeroRefundNote: "some-joiners", tryCardAgainRefusal: LEGACY_GROUP_CARD_REFUND_TRY_AGAIN_REFUSAL }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Some joiners have no Xero invoice; no note is queued for them.");
    fireEvent.click(fullChoice());
    fireEvent.change(noteBox(), { target: { value: "Bank transfer to the organiser" } });
    respond(200, { success: true, outcome: "bank", xeroQueued: "some-refund-notes" });
    fireEvent.click(closeButton());
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
    const said = String(mocks.toastSuccess.mock.calls[0]?.[0]);
    expect(said).toContain(`A Xero refund credit note, worded "${BANK_NOTE_WORDING}", is queued on some joiners' invoices. None was queued for the others`);
    expect(said).not.toMatch(/emailed/);
  });

  it("Try the card again says the ask goes to the organiser's card, and a deferred retry says when", async () => {
    render(
      <DeadCardRefundsPanel
        rows={[row({ settleKind: "organiser-child", wholeAmountOnly: true, xeroRefundNote: "none" })]}
        bankNoteWording={BANK_NOTE_WORDING}
      />,
    );
    fireEvent.click(tryAgainButton());
    expect(screen.getByRole("dialog")).toHaveTextContent("The ask goes to the group organiser's card");
    respond(200, { success: true, nextRetryAt: "2026-07-02T01:00:00.000Z" });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Try the card again" }));
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
    expect(String(mocks.toastSuccess.mock.calls[0]?.[0])).toMatch(/waits until/);
  });

  it("the old whole-group row offers Paid another way only, even when nothing is unsent", () => {
    render(
      <DeadCardRefundsPanel
        rows={[row({ settleKind: "legacy-group", owedCents: 0, wholeAmountOnly: true, xeroRefundNote: "none", tryCardAgainRefusal: LEGACY_GROUP_CARD_REFUND_TRY_AGAIN_REFUSAL })]}
        bankNoteWording={BANK_NOTE_WORDING}
      />,
    );
    expect(screen.getByText(LEGACY_GROUP_CARD_REFUND_TRY_AGAIN_REFUSAL)).toBeInTheDocument();
    expect(paidAnotherWay()).toBeEnabled();
    expect(screen.queryByRole("button", { name: /Try the card again/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /nothing left owed/i })).not.toBeInTheDocument();
  });

  // #5267 review: owing nothing, the close only finishes the joiners' card records, so no bank note is promised or refused.
  it("MUTATION: the old whole-group row that owes nothing promises no Xero bank note and asks for nothing by hand", () => {
    openDialog(row({ settleKind: "legacy-group", owedCents: 0, wholeAmountOnly: true, xeroRefundNote: "none", tryCardAgainRefusal: LEGACY_GROUP_CARD_REFUND_TRY_AGAIN_REFUSAL }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).not.toHaveTextContent(/Xero refund credit note|by hand if it needs one/);
  });

  it("finance view-only leaves the organiser's buttons disabled", () => {
    mocks.canEdit = false;
    render(
      <DeadCardRefundsPanel
        rows={[row({ settleKind: "organiser-child", wholeAmountOnly: true, xeroRefundNote: "none" })]}
        bankNoteWording={BANK_NOTE_WORDING}
      />,
    );
    expect(tryAgainButton()).toBeDisabled();
    expect(paidAnotherWay()).toBeDisabled();
  });

  it("a charge-backed row keeps today's buttons and does not use the organiser wording", () => {
    render(<DeadCardRefundsPanel rows={[row()]} bankNoteWording={BANK_NOTE_WORDING} />);
    expect(tryAgainButton()).toBeEnabled();
    expect(paidAnotherWay()).toBeEnabled();
    expect(screen.queryByText(/group organiser/)).not.toBeInTheDocument();
  });
});

describe("#4492: Paid another way is withheld when it would pay the member twice", () => {
  it("a row that may still be closed by bank still shows the button", () => {
    render(<DeadCardRefundsPanel rows={[row()]} bankNoteWording={BANK_NOTE_WORDING} />);
    expect(screen.getByRole("button", { name: "Close the card refund for booking BK-0001 as paid another way" })).toBeEnabled();
  });

  it.each([
    "A refund Stripe failed later is on this payment, and it may be the same money. The card is asked for it again, so this row cannot be closed as paid another way. If you have already paid the member, do not pay it a second time because it is still listed: tell whoever looks after the site.",
    "A refund Stripe failed later is on this payment, and it may be the same money. Paid another way is not offered here, and waiting will not bring it back. Work out what the member is still short, counting Stripe refunds and bank transfers already paid, including a transfer made for another row on this list. If a transfer already made is not in Comments on the member's record, write it there and do not pay it again. Pay only what is short, write that there too, and tell whoever looks after the site.",
    "Another refund on this charge failed later and has not gone back to the card yet, so this row cannot be closed as paid another way.",
    "The superseded charge was already sent back to the card, which is why this refund died. Closing it as paid another way would pay the member again, so it cannot be closed here.",
  ])("hides the button, shows the reason, and closes an open dialog on refresh: %s", (refusal) => {
    const view = openDialog();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    view.rerender(
      <DeadCardRefundsPanel
        rows={[row({ paidAnotherWayRefusal: refusal, tryCardAgainRefusal: "Paid another way cannot close it either." })]}
        bankNoteWording={BANK_NOTE_WORDING}
      />,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /as paid another way/ })).not.toBeInTheDocument();
    expect(screen.getByText(refusal)).toBeInTheDocument();
    expect(screen.getByText("Paid another way cannot close it either.")).toBeInTheDocument();
    expect(screen.getByText("That card refund changed, so its dialog was closed. The list is up to date.")).toBeInTheDocument();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

describe("a Stripe refund made outside the app (INV-PAY-176)", () => {
  const choice = { answerId: "ans-1", stripeRefundId: "re_dash", amountCents: 15_000, state: "ask" as const };
  const recordButton = () => screen.getByRole("button", { name: "Record which Stripe refund paid the card refund on booking BK-0001" });

  it("is not offered when the row has nothing to record", () => {
    render(<DeadCardRefundsPanel rows={[row()]} bankNoteWording={BANK_NOTE_WORDING} />);
    expect(screen.queryByRole("button", { name: /Record which Stripe refund/ })).not.toBeInTheDocument();
  });

  const owed = { operationId: "op-1", amountCents: 15_000, raisedAt: "2026-06-20T00:00:00.000Z", closed: false };
  const other = { ...owed, operationId: "op-2", amountCents: 8_000 };
  const does = (overrides: Partial<AnswerOutcome> = {}): AnswerOutcome => ({ operationId: "op-1", kind: "part", sendCents: 3_000, sendAt: null, on: [], reason: null, ...overrides });
  const asked: DashboardRefundPanelChoice & { options: AnswerOption[] } = {
    ...choice,
    amountCents: 12_000,
    options: [
      { debt: owed, refusal: null, rows: [does()] },
      { debt: other, refusal: "That card refund is being sent right now.", rows: [] },
      { debt: null, refusal: null, rows: [does({ kind: "release", sendCents: 15_000, sendAt: "2026-07-01T02:35:00.000Z" })] },
    ],
  };
  const openAnswer = (overrides: Partial<DeadCardRefundPanelRow> = {}) => {
    const view = render(<DeadCardRefundsPanel rows={[row({ dashboardRefunds: [asked], answerDebts: [owed, other], ...overrides })]} bankNoteWording={BANK_NOTE_WORDING} />);
    fireEvent.click(recordButton());
    return { view, dialog: screen.getByRole("dialog") };
  };
  const thisOne = { name: "It repaid this card refund of $150.00 raised on 20 Jun 2026" };
  const goodwill = { name: "It paid none of them (goodwill)" };

  it("MUTATION: ALP-1203: says what will be sent before the officer confirms, and sends that figure with the answer", async () => {
    const { dialog } = openAnswer();
    expect(within(dialog).getByRole("group", { name: "What was Stripe refund re_dash ($120.00) for?" })).toBeInTheDocument();
    const record = within(dialog).getByRole("button", { name: "Record the answer" });
    expect(record).toBeDisabled();
    expect(within(dialog).getByRole("status")).toHaveTextContent("");

    fireEvent.click(within(dialog).getByRole("button", thisOne));
    expect(within(dialog).getByRole("button", thisOne)).toHaveAttribute("aria-pressed", "true");
    expect(within(dialog).getByRole("status")).toHaveTextContent("The app will send $30.00 to the card now.");
    fireEvent.click(within(dialog).getByRole("button", goodwill));
    expect(within(dialog).getByRole("button", thisOne)).toHaveAttribute("aria-pressed", "false");
    expect(within(dialog).getByRole("status")).toHaveTextContent("The app will send $150.00 to the card at 2:35 pm.");
    fireEvent.click(within(dialog).getByRole("button", thisOne));
    expect(mocks.fetch).not.toHaveBeenCalled();

    respond(200, { success: true, rows: [does()] });
    fireEvent.click(record);
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    expect(mocks.fetch).toHaveBeenCalledWith(
      "/api/admin/payments/card-refunds/op-1/dashboard-answer",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ expectedOwedCents: 15_000, stripeRefundId: "re_dash", expectedSendCents: 3_000, answer: "this-debt", debtOperationId: "op-1", confirmed: true }),
      }),
    );
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("The answer about Stripe refund re_dash on booking BK-0001 is recorded. The app will send $30.00 to the card now."));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("MUTATION: ALP-1203: a goodwill answer names no debt, and says afterwards why the app did not send", async () => {
    const { dialog } = openAnswer();
    fireEvent.click(within(dialog).getByRole("button", goodwill));
    respond(200, { success: true, rows: [does({ kind: "held", sendCents: 0, reason: "Stripe is still deciding an earlier refund." })] });
    fireEvent.click(within(dialog).getByRole("button", { name: "Record the answer" }));
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    expect(JSON.parse(mocks.fetch.mock.calls[0]![1].body)).toEqual({ expectedOwedCents: 15_000, stripeRefundId: "re_dash", expectedSendCents: 15_000, answer: "pays-none", confirmed: true });
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("The answer about Stripe refund re_dash on booking BK-0001 is recorded. This card refund is not sent, and stays on hold: Stripe is still deciding an earlier refund."));
  });

  it("MUTATION: ALP-1203: opened again, it shows neither the last refusal nor the last choice", async () => {
    const { dialog } = openAnswer();
    fireEvent.click(within(dialog).getByRole("button", thisOne));
    respond(409, { error: "This card refund changed since you opened it." });
    fireEvent.click(within(dialog).getByRole("button", { name: "Record the answer" }));
    expect(await within(dialog).findByText("This card refund changed since you opened it.")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    fireEvent.click(recordButton());
    const opened = screen.getByRole("dialog");
    expect(opened).not.toHaveTextContent("changed since you opened it");
    expect(within(opened).getByRole("status")).toHaveTextContent("");
  });

  it("MUTATION: ALP-1203: says beforehand that the app will not send, and why", () => {
    const { dialog } = openAnswer({ dashboardRefunds: [{ ...asked, options: [{ debt: owed, refusal: null, rows: [does({ sendCents: 0, reason: "The card charge holds less than what is still owed." })] }] }] });
    fireEvent.click(within(dialog).getByRole("button", thisOne));
    expect(within(dialog).getByRole("status")).toHaveTextContent("This card refund is not sent, and stays on hold: The card charge holds less than what is still owed.");
    expect(within(dialog).getByRole("status")).not.toHaveTextContent("will send");
  });

  it("MUTATION: ALP-1203: an answer the app would refuse cannot be chosen, and says why", () => {
    const { dialog } = openAnswer();
    const refused = within(dialog).getByRole("button", { name: /It repaid the card refund of \$80\.00 raised on 20 Jun 2026/ });
    expect(refused).toBeDisabled();
    expect(refused).toHaveTextContent("That card refund is being sent right now.");
  });

  it("MUTATION: ALP-1203: a refreshed row changes the words and the figure sent, and a choice it no longer offers is dropped", () => {
    const { view, dialog } = openAnswer();
    fireEvent.click(within(dialog).getByRole("button", thisOne));
    const refreshed = (options: AnswerOption[]) =>
      view.rerender(<DeadCardRefundsPanel rows={[row({ dashboardRefunds: [{ ...asked, options }], answerDebts: [owed, other] })]} bankNoteWording={BANK_NOTE_WORDING} />);
    refreshed([{ ...asked.options[0]!, rows: [does({ sendCents: 1_000 })] }]);
    expect(within(dialog).getByRole("status")).toHaveTextContent("The app will send $10.00 to the card now.");
    refreshed([{ ...asked.options[0]!, refusal: "It is closed.", rows: [] }]);
    expect(within(dialog).getByRole("status")).toHaveTextContent("");
    expect(within(dialog).getByRole("button", { name: "Record the answer" })).toBeDisabled();
  });

  it("MUTATION: ALP-1203: a card refund still held on an answered refund is settled by that answer, given again", async () => {
    const again = { debt: other, refusal: null, rows: [does({ sendCents: 5_000 })] };
    const { dialog } = openAnswer({ dashboardRefunds: [{ ...choice, state: "paid-another", options: [again] }] });
    expect(dialog).toHaveTextContent("re_dash ($150.00), recorded as paying another card refund on this booking");
    expect(dialog).toHaveTextContent("This card refund is still on hold. The app will send $50.00 to the card now.");
    expect(within(dialog).queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Record the answer" })).not.toBeInTheDocument();
    respond(200, { success: true, rows: [] });
    fireEvent.click(within(dialog).getByRole("button", { name: "Settle it by that answer" }));
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    expect(JSON.parse(mocks.fetch.mock.calls[0]![1].body)).toEqual({ expectedOwedCents: 15_000, stripeRefundId: "re_dash", expectedSendCents: 5_000, answer: "this-debt", debtOperationId: "op-2", confirmed: true });
  });

  describe("an answered card refund waiting to be sent (ALP-1203)", () => {
    const waiting = { operationId: "op-9", bookingId: "b-9", bookingReference: "BK-0009", sendCents: 3_000, sendAt: "2026-07-01T02:35:00.000Z" as string | null, answers: [{ answerId: "ans-9", stripeRefundId: "re_nine", amountCents: 5_000 }] };
    const undoIt = () => screen.getByRole("button", { name: "Undo the answer about Stripe refund re_nine on booking BK-0009" });
    const list = () => screen.getByRole("list", { name: "Waiting to be sent after an answer" });

    it("MUTATION: says what goes and when, and undoes the answer on its own row", async () => {
      const view = render(<DeadCardRefundsPanel rows={[]} waiting={[waiting]} bankNoteWording={BANK_NOTE_WORDING} />);
      expect(list()).toHaveTextContent("The app will send $30.00 to the card at 2:35 pm. To stop it, undo the answer first.");
      respond(200, { success: true, rows: [] });
      fireEvent.click(undoIt());
      const said = "The answer about Stripe refund re_nine on booking BK-0009 was undone. Its card refund is on hold again, so the app will not send it by itself.";
      await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith(said));
      expect(mocks.fetch).toHaveBeenCalledWith(
        "/api/admin/payments/card-refunds/op-9/dashboard-answer",
        expect.objectContaining({ body: JSON.stringify({ stripeRefundId: "re_nine", answer: "undo", answerId: "ans-9", confirmed: true }) }),
      );
      expect(mocks.refresh).toHaveBeenCalled();
      view.rerender(<DeadCardRefundsPanel rows={[]} waiting={[]} bankNoteWording={BANK_NOTE_WORDING} />);
      expect(screen.getByText(said)).toHaveFocus();
    });

    it("shows a refusal, and lets a view-only officer look but not undo", async () => {
      const view = render(<DeadCardRefundsPanel rows={[row()]} waiting={[{ ...waiting, sendAt: null }]} bankNoteWording={BANK_NOTE_WORDING} />);
      expect(list()).toHaveTextContent("The app will send $30.00 to the card at its next run.");
      respond(409, { error: "$30.00 has already gone back to the card, so this answer cannot be undone." });
      fireEvent.click(undoIt());
      expect(await screen.findByText("$30.00 has already gone back to the card, so this answer cannot be undone.")).toBeInTheDocument();
      mocks.canEdit = false;
      view.rerender(<DeadCardRefundsPanel rows={[row()]} waiting={[{ ...waiting }]} bankNoteWording={BANK_NOTE_WORDING} />);
      expect(undoIt()).toBeDisabled();
    });
  });

  it("offers Undo once the refund is recorded, and does not offer it again as a question", async () => {
    render(
      <DeadCardRefundsPanel
        rows={[row({ dashboardRefunds: [{ ...choice, state: "answered" }] })]}
        bankNoteWording={BANK_NOTE_WORDING}
      />,
    );
    fireEvent.click(recordButton());
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Undo" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("group")).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Record the answer" })).not.toBeInTheDocument();
    // #5535: this dialog's Undo ends with the close; an automatic match's does not.
    expect(dialog).toHaveTextContent("A record shown here can usually be undone until this card refund is closed. If it can't, the app says why. After that, a record an officer made can't be undone. A match the app made by itself may still be, under Refunds matched automatically.");
    // It names the record on the screen, so a later one is never undone from here.
    respond(200, { success: true });
    fireEvent.click(within(dialog).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    expect(mocks.fetch).toHaveBeenCalledWith(
      "/api/admin/payments/card-refunds/op-1/dashboard-answer",
      expect.objectContaining({ body: JSON.stringify({ expectedOwedCents: 15_000, stripeRefundId: "re_dash", answer: "undo", answerId: "ans-1", confirmed: true }) }),
    );
  });

  it("MUTATION: a row an undone match raised says so, instead of when a refund started (#5535)", () => {
    render(
      <DeadCardRefundsPanel
        rows={[row({ undoneRefundId: "re_dash" }), row({ operationId: "op-2", bookingReference: "BK-0002" })]}
        bankNoteWording={BANK_NOTE_WORDING}
      />,
    );
    const [again, other] = [...screen.getByRole("list", { name: "Card refunds Stripe gave up on" }).children];
    expect(again).toHaveTextContent("Owed again on 20 Jun 2026: the match with Stripe refund re_dash was undone. Nothing has been sent.");
    expect(again).not.toHaveTextContent("Refund started");
    expect(other).toHaveTextContent("Refund started 20 Jun 2026");
    expect(screen.getByText(/A row that says Owed again is here because an officer undid its match with a Stripe refund\. Before you pay it, check whether a Stripe refund did pay it\. If one did, use Record the Stripe refund\./)).toBeInTheDocument();
    cleanup();
    render(<DeadCardRefundsPanel rows={[row({ undoneRefundId: "re_dash", owedCents: 0 })]} bankNoteWording={BANK_NOTE_WORDING} />);
    expect(screen.getByRole("list", { name: "Card refunds Stripe gave up on" })).toHaveTextContent("Raised on 20 Jun 2026, when the match with Stripe refund re_dash was undone. Nothing is owed on it now.");
  });
});
