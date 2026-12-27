// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ refresh: vi.fn(), toastSuccess: vi.fn(), canEdit: true }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, error: vi.fn() } }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => mocks.canEdit,
}));

import { BANK_REFUND_VOID_WRITES } from "@/components/admin/bank-refund-void-refusals";
import { CardRefundVoidsPanel, type CardRefundVoidPanelRow } from "@/components/admin/card-refund-voids-panel";
import { contendedRefusalCases } from "@/lib/__tests__/support/refund-refusal-cases";
import { CARD_REFUND_VOIDS_TITLE } from "@/lib/bank-refund-void-follow-up-copy";
import { unconfirmedServerWriteMessage, unverifiedWriteMessage } from "@/lib/unverified-write-copy";

/**
 * #6010 (`INV-ADDPAY-069`): what an officer reads about a card refund whose
 * Xero credit note was voided, and the three answers they can give.
 *
 * MUTATION PROOF. Offer every answer whatever `retiredNotFoundInXero` says and
 * the retired note's test fails. Drop `setAnswer(null)` where the amount moves
 * and the open dialog's test fails. Drop `reason.trim() !== ""` or the number check
 * from `complete` and the "waits for" test fails. Drop the 409's
 * `router.refresh()` and the moved-amount test fails. Drop `onCloseAutoFocus`,
 * or go back to the Answer button when there is a notice, and the focus tests
 * fail.
 */
const row = (overrides: Partial<CardRefundVoidPanelRow> = {}): CardRefundVoidPanelRow => ({
  linkId: "link-1", bookingId: "booking-1", bookingReference: "B-123", creditNoteNumber: "CN-0456", heldCents: 4_000, noteAmountCents: 4_000,
  foundVoidedAt: "2026-06-30T00:00:00.000Z", retiredNotFoundInXero: false, paidByBank: false, paidInCash: false, answeredBefore: null, ...overrides,
});
const listed = () => within(screen.getByRole("list", { name: CARD_REFUND_VOIDS_TITLE })).getAllByRole("listitem");

/** The list's own live line, not the view-only banner's. */
const listNotice = () => screen.getAllByRole("status").find((line) => line.dataset.testid !== "admin-view-only-banner");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  mocks.canEdit = true;
});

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
    // Money back, never "to the member": a joiner's refund goes to the organiser's card.
    expect(screen.getByTestId("card-refund-voids-intro")).toHaveTextContent("The refunds stay recorded, because the money went back. The app makes no new credit note by itself.");
  });

  it("offers an answer on every row, and no longer says the buttons are still to come", () => {
    render(<CardRefundVoidsPanel rows={[row(), row({ linkId: "link-2", bookingReference: "B-124", creditNoteNumber: null, retiredNotFoundInXero: true })]} />);
    expect(screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual([
      "Answer the voided card refund note CN-0456 on booking B-123",
      // #5678: only the retired note's row carries Undo retirement, ahead of its Answer.
      "Undo the retirement of card refund note with no number on booking B-124",
      "Answer the retired card refund note with no number on booking B-124",
    ]);
    expect(screen.queryByText(/cannot answer these here yet|next update/)).toBeNull();
  });

  it("Undo retirement opens the confirmation for that retired note, and a view-only officer sees it disabled (#5678)", async () => {
    // MUTATION: offering Undo on every row fails the test above; dropping `canEdit` from the button fails this one.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ organisationName: "Example Club", tenantId: "tenant-test" }), { status: 200 })));
    const { unmount } = render(<CardRefundVoidsPanel rows={[row({ creditNoteNumber: "CN-0461", noteAmountCents: 12_000, heldCents: 12_000, retiredNotFoundInXero: true })]} />);
    fireEvent.click(screen.getByRole("button", { name: "Undo the retirement of card refund note CN-0461 on booking B-123" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Undo retiring credit note CN-0461?");
    expect(dialog).toHaveTextContent("This note counts again for the $120.00 it refunded, once.");
    unmount();

    mocks.canEdit = false;
    render(<CardRefundVoidsPanel rows={[row({ creditNoteNumber: "CN-0461", retiredNotFoundInXero: true })]} />);
    expect(screen.getByRole("button", { name: "Undo the retirement of card refund note CN-0461 on booking B-123" })).toBeDisabled();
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

/** That no answer sends money, and that it is final. */
const FINAL = "nothing here sends money. You can answer once, and the answer cannot be changed here.";
const FRESH = /Make a new credit note/;
const MADE = /^I've already made one/;
const NONE = /None is needed/;

async function openDialog(rows: CardRefundVoidPanelRow[] = [row()]) {
  const view = render(<CardRefundVoidsPanel rows={rows} />);
  fireEvent.click(screen.getAllByRole("button", { name: /^Answer the/ })[0]);
  return { ...view, dialog: within(await screen.findByRole("dialog")) };
}
type Dialog = Awaited<ReturnType<typeof openDialog>>["dialog"];
const record = (dialog: Dialog) => dialog.getByRole("button", { name: "Record the answer" });
const pick = (dialog: Dialog, answer: RegExp) => fireEvent.click(dialog.getByRole("radio", { name: answer }));

function stub(answer: () => Response | Promise<Response>) {
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => answer());
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
const sent = (fetchMock: ReturnType<typeof stub>) => ({
  url: String(fetchMock.mock.calls[0][0]),
  body: JSON.parse(String(fetchMock.mock.calls[0][1].body)) as unknown,
});
const saved = () => Response.json({ success: true });

describe("the officer's answer (#6010)", () => {
  it("asks one question about the held amount, with no answer picked and nothing to press", async () => {
    const { dialog } = await openDialog([row({ heldCents: 3_000, noteAmountCents: 8_000 })]);
    expect(dialog.getByRole("heading")).toHaveTextContent("Does Xero need a credit note for this $30.00?");
    expect(dialog.getByText(`Booking B-123. The refund went back to the card that paid; ${FINAL}`)).toBeInTheDocument();
    expect(dialog.getAllByRole("radio").map((option) => (option as HTMLInputElement).checked)).toEqual([false, false, false]);
    expect(dialog.getByText("Queues one new note for $30.00, dated today.")).toBeInTheDocument();
    expect(dialog.getByText("It must be for exactly $30.00. The app checks its number, contact, currency and amount in Xero.")).toBeInTheDocument();
    expect(dialog.getByText(
      "Only if Xero should hold no credit note for this refund. If someone has made one, choose \"I've already made one\". Give a reason. The app asks again if another voided note covers the same refund, or if a card refund on this payment later fails.",
    )).toBeInTheDocument();
    expect(record(dialog)).toBeDisabled();
  });

  it.each([
    ["a 'Paid another way' refund went back by bank transfer", { paidByBank: true }, "went back by bank transfer"],
    ["one handed back in cash was paid in cash", { paidByBank: true, paidInCash: true }, "was paid back in cash"],
  ])("says %s, never by card", async (_name, given, wentBack) => {
    const { dialog } = await openDialog([row(given)]);
    expect(dialog.getByText(`Booking B-123. The refund ${wentBack}; ${FINAL}`)).toBeInTheDocument();
  });

  it("never offers a new note for a retired one, and asks what Xero has instead", async () => {
    const { dialog } = await openDialog([row({ retiredNotFoundInXero: true })]);
    expect(dialog.getByRole("heading")).toHaveTextContent("Does Xero have a credit note for this $40.00?");
    expect(dialog.getAllByRole("radio")).toHaveLength(2);
    expect(dialog.queryByRole("radio", { name: FRESH })).toBeNull();
    expect(dialog.getByText(/Do not raise another credit note for it/)).toBeInTheDocument();
    expect(dialog.getByText("A different note. It must be for exactly $40.00. The app checks its number, contact, currency and amount in Xero.")).toBeInTheDocument();
  });

  it("waits for the note's number, and for a reason that is not only spaces", async () => {
    const { dialog } = await openDialog();
    pick(dialog, MADE);
    expect(record(dialog)).toBeDisabled();
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "CN-0500" } });
    expect(record(dialog)).toBeEnabled();
    pick(dialog, NONE);
    expect(record(dialog)).toBeDisabled();
    fireEvent.change(dialog.getByLabelText(/Why is no credit note needed/), { target: { value: "   " } });
    expect(record(dialog)).toBeDisabled();
    fireEvent.change(dialog.getByLabelText(/Why is no credit note needed/), { target: { value: "Invoice voided too" } });
    expect(record(dialog)).toBeEnabled();
  });

  it.each([
    ["a new note", FRESH, null, { answer: "fresh-note" }, "One new credit note for $40.00 is queued for Xero, dated today."],
    ["one already made", MADE, "CN-0500", { answer: "recorded-in-xero", creditNoteNumber: "CN-0500" }, "Credit note CN-0500 is recorded for this $40.00 refund, and the app now tracks it."],
    ["none needed", NONE, "Invoice voided too", { answer: "none-needed", reason: "Invoice voided too" }, "Recorded: no credit note is needed for this $40.00."],
  ] as const)("%s: sends the answer and the amount the officer was shown, then closes and reloads the list", async (_name, option, typed, body, message) => {
    const fetchMock = stub(saved);
    const { dialog, rerender } = await openDialog();
    pick(dialog, option);
    if (typed) fireEvent.change(dialog.getByRole("textbox"), { target: { value: typed } });
    fireEvent.click(record(dialog));
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith(message));
    expect(sent(fetchMock)).toEqual({ url: "/api/admin/payments/card-refund-voids/link-1/answer", body: { expectedHeldCents: 4_000, ...body } });
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    // The answered note leaves the list, and the line saying so stays for a screen reader to finish.
    rerender(<CardRefundVoidsPanel rows={[]} />);
    await waitFor(() => expect(listNotice()).toHaveFocus());
    expect(screen.queryByTestId("card-refund-voids-intro")).toBeNull();
    expect(listNotice()).toHaveTextContent("The voided refund note on booking B-123 was answered.");
  });

  it("a refresh that moves the amount while the dialog is open says so and clears the answer chosen for the old one", async () => {
    const { dialog, rerender } = await openDialog();
    pick(dialog, FRESH);
    rerender(<CardRefundVoidsPanel rows={[row({ heldCents: 6_000 })]} />);
    expect(dialog.getByRole("heading")).toHaveTextContent("$60.00");
    expect(dialog.getByRole("alert")).toHaveTextContent("changed while this was open");
    expect(dialog.getByRole("radio", { name: FRESH })).not.toBeChecked();
    expect(record(dialog)).toBeDisabled();
  });

  it("a note asked about again says what was answered before and why it is back", () => {
    render(<CardRefundVoidsPanel rows={[row({ answeredBefore: { answer: "none-needed", reason: "Invoice voided too" } }), row({ linkId: "link-2", answeredBefore: { answer: "none-needed", reason: null } })]} />);
    expect(listed()[0]).toHaveTextContent(`An officer said before that no credit note was needed ("Invoice voided too"). Since then a card refund on this payment failed or had its reversal invoice recorded, its Xero receipt was voided, or a credit note was made for it, so the money waiting may be for a later refund. Check the payment's refunds and credit notes, then answer again.`);
    expect(listed()[1]).toHaveTextContent("no credit note was needed. Since then a card refund");
  });

  it("a note answered any other way says part of its refund is dealt with, and that a recorded reversal uncovered the rest (ALP-1102)", () => {
    render(<CardRefundVoidsPanel rows={[row({ answeredBefore: { answer: "fresh-note", reason: "Made one" } }), row({ linkId: "link-2", answeredBefore: { answer: "recorded-in-xero", reason: null } })]} />);
    expect(listed()[0]).toHaveTextContent(`An officer already answered for part of this refund ("Made one"), and that part is dealt with. Since then the reversal invoice of a failed refund on this payment was recorded, so that refund's credit note no longer covers the rest. Answer for this amount only.`);
    expect(listed()[1]).toHaveTextContent("An officer already answered for part of this refund, and that part");
  });

  it("a note no longer on record reloads the list", async () => {
    stub(() => Response.json({ error: "No longer on record." }, { status: 404 }));
    const { dialog } = await openDialog();
    pick(dialog, FRESH);
    fireEvent.click(record(dialog));
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
  });

  it("a moved amount reloads the list, and the next answer is about the new one", async () => {
    let status = 409;
    const fetchMock = stub(() => (status === 409 ? Response.json({ error: "The amount changed." }, { status }) : saved()));
    const { dialog, rerender } = await openDialog();
    pick(dialog, FRESH);
    fireEvent.click(record(dialog));
    await waitFor(() => expect(dialog.getByRole("alert")).toHaveTextContent("The amount changed."));
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    rerender(<CardRefundVoidsPanel rows={[row({ heldCents: 6_000 })]} />);
    expect(dialog.getByRole("heading")).toHaveTextContent("$60.00");
    expect(dialog.getByRole("alert")).toHaveTextContent("The amount changed.");
    status = 200;
    fetchMock.mockClear();
    pick(dialog, FRESH);
    fireEvent.click(record(dialog));
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledTimes(1));
    expect(sent(fetchMock).body).toEqual({ answer: "fresh-note", expectedHeldCents: 6_000 });
  });

  it("closes the dialog and says why when somebody else's answer takes the note off the list", async () => {
    const { rerender } = await openDialog();
    rerender(<CardRefundVoidsPanel rows={[row({ linkId: "link-2", bookingReference: "B-124" })]} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(listNotice()).toHaveTextContent(
      "The voided refund note on booking B-123 no longer needs an answer, so its dialog was closed. If you had just pressed Record the answer, the audit log shows which answer was saved.",
    );
    // The Answer button that opened it is gone, so the line that says why has the focus.
    await waitFor(() => expect(listNotice()).toHaveFocus());
  });

  it.each([
    ["Escape", (dialog: Dialog) => fireEvent.keyDown(dialog.getByRole("heading"), { key: "Escape" })],
    ["Cancel", (dialog: Dialog) => fireEvent.click(dialog.getByRole("button", { name: "Cancel" }))],
  ])("%s goes back to the Answer button that opened the dialog, and says nothing", async (_name, close) => {
    render(<CardRefundVoidsPanel rows={[row(), row({ linkId: "link-2", bookingReference: "B-124" })]} />);
    const second = screen.getByRole("button", { name: /^Answer the.*B-124$/ });
    fireEvent.click(second);
    close(within(await screen.findByRole("dialog")));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(second).toHaveFocus());
    expect(listNotice()).toBeEmptyDOMElement();
  });

  const { outcome, check } = BANK_REFUND_VOID_WRITES.cardAnswer;
  it.each(contendedRefusalCases(unconfirmedServerWriteMessage(outcome, check)))("refused: %s", async (_name, answer, expected) => {
    stub(answer);
    const { dialog } = await openDialog();
    pick(dialog, FRESH);
    fireEvent.click(record(dialog));
    await waitFor(() => expect(dialog.getByRole("alert")).toHaveTextContent(expected));
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(dialog.getByRole("radio", { name: FRESH })).toBeChecked();
  });

  it("a dropped connection is unconfirmed, never failed, and warns against a note in Xero until it is checked", async () => {
    stub(() => { throw new TypeError("Failed to fetch"); });
    const { dialog } = await openDialog();
    pick(dialog, FRESH);
    fireEvent.click(record(dialog));
    await waitFor(() => expect(dialog.getByRole("alert")).toHaveTextContent(unverifiedWriteMessage(outcome, check)));
    expect(dialog.getByRole("alert")).toHaveTextContent("Do not make a credit note in Xero until you have checked.");
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("a view-only officer sees the list and the reason, and cannot open the dialog", () => {
    mocks.canEdit = false;
    render(<CardRefundVoidsPanel rows={[row()]} />);
    expect(listed()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /^Answer the voided/ }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
