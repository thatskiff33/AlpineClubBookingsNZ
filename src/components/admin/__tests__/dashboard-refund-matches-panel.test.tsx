// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  canEdit: true as boolean | undefined,
  refresh: vi.fn(),
  toastSuccess: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, error: vi.fn() } }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => mocks.canEdit,
}));

import { DashboardRefundMatchesPanel } from "@/components/admin/dashboard-refund-matches-panel";
import { contendedRefusalCases } from "@/lib/__tests__/support/refund-refusal-cases";
import { servedAdminPathname } from "@/lib/admin-hubs";
import { MATCH_NOTHING_LEFT } from "@/lib/card-refund-closed-match-undo";
import type { DashboardRefundMatch } from "@/lib/dashboard-refund-matches";

/**
 * #5535 (owner decision, 24 Dec 2026; `INV-PAY-176`): the Stuck States list of the dashboard refunds the app matched by
 * itself. What it lists and the Undo's rules have their own witnesses (`dashboard-refund-matches.test.ts`,
 * `card-refund-dashboard-answer-store.test.ts`); this pins what the treasurer sees and sends.
 */

function match(over: Partial<DashboardRefundMatch> = {}): DashboardRefundMatch {
  return {
    answerId: "ans-1",
    operationId: "op-1",
    stripeRefundId: "re_dash",
    amountCents: 8_000,
    bookingId: "b-1",
    bookingReference: "ABCDEF12",
    memberName: "Jane Example",
    refundMadeAt: "2026-06-20T01:00:00.000Z",
    matchedAt: "2026-06-20T01:01:00.000Z",
    closed: true,
    sending: false,
    undoRefusal: null,
    holdsLess: false,
    alsoPaidBy: null, owedElsewhereCents: 0, alsoPaidLate: false,
    notClosable: false,
    equalDebt: false,
    ...over,
  };
}

/** What a refused match says to do, naming its own refund: the reason before it may name another. */
const ADVICE = "Check Stripe and the bank for another payment of this debt, not counting Stripe refund re_dash. If there is none, the member is still out of pocket: pay them another way, not in Stripe, and record it in your accounts, because the app will not record it. If there is one, there is nothing to pay.";
const UNDO = { name: "Undo match of Stripe refund re_dash on booking ABCDEF12" };
const dialog = () => within(screen.getByRole("dialog"));
function respond(status: number, body: unknown) {
  mocks.fetch.mockResolvedValueOnce({ ok: status >= 200 && status < 300, status, json: async () => body });
}

beforeEach(() => {
  mocks.canEdit = true;
  vi.stubGlobal("fetch", mocks.fetch);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("the refunds matched automatically", () => {
  it("shows each match: whose it is, how much, both dates and whether the refund it paid has closed", () => {
    render(<DashboardRefundMatchesPanel rows={[match(), match({ answerId: "ans-2", stripeRefundId: "re_two", closed: false, refundMadeAt: null })]} />);
    const list = screen.getByRole("list", { name: "Refunds matched automatically" });
    const [first, second] = [...list.children] as HTMLElement[];
    expect(first).toHaveTextContent("Booking ABCDEF12 - Jane Example - $80.00");
    expect(first).toHaveTextContent("Card refund closed");
    expect(first).toHaveTextContent("Stripe refund re_dash, made 20 Jun 2026. Matched 20 Jun 2026");
    expect(within(first!).getByRole("link", { name: "Booking ABCDEF12" })).toHaveAttribute("href", servedAdminPathname("/admin/bookings/b-1"));
    expect(second).toHaveTextContent("Card refund still open");
    expect(second).toHaveTextContent("Stripe refund re_two. Matched 20 Jun 2026");
  });

  it("MUTATION: says that a match can't be undone once it has left the list and its card refund has closed", () => {
    render(<DashboardRefundMatchesPanel rows={[match()]} />);
    expect(screen.getByText(/last 90 days, newest first\. After that a match drops off, and if its card refund has closed it can no longer be undone\./)).toBeInTheDocument();
  });

  it("renders nothing when there has never been a match to show", () => {
    render(<DashboardRefundMatchesPanel rows={[]} />);
    expect(screen.queryByText("Refunds matched automatically")).not.toBeInTheDocument();
  });

  it("MUTATION: says why instead of offering an Undo the app would refuse", () => {
    render(<DashboardRefundMatchesPanel rows={[match({ undoRefusal: MATCH_NOTHING_LEFT })]} />);
    expect(screen.queryByRole("button", UNDO)).not.toBeInTheDocument();
    expect(screen.getByText(`Can't be undone: ${MATCH_NOTHING_LEFT} ${ADVICE}`)).toBeInTheDocument();
    cleanup();
    render(<DashboardRefundMatchesPanel rows={[match({ closed: false, sending: true })]} />);
    expect(screen.queryByRole("button", UNDO)).not.toBeInTheDocument();
    expect(screen.getByText(/^This card refund is being sent\./)).toBeInTheDocument();
  });

  it("MUTATION: a refused match with another card refund of the same amount says what to pay in each case, in place of the general advice, and only an open one says how to close it", () => {
    const equal = "This booking has another $80.00 card refund. If Stripe refund re_dash was meant for that one, do not pay this one: the two need one more $80.00 payment between them. Check Stripe and the bank for it, not counting Stripe refund re_dash. If you find it, pay nothing and tell whoever looks after the site: the app may still list the other card refund as owed, or send it. If you don't, and the other card refund is listed under Card refunds Stripe gave up on as still owed, settle it from its row. If the row shows less than $80.00, or can't be settled there, pay nothing yet and tell whoever looks after the site. If it is not listed as still owed, pay nothing yet: the app may still be sending it, so tell whoever looks after the site. If Stripe refund re_dash was for something else altogether, check for a payment of this card refund, not counting Stripe refund re_dash or a payment of the other one. If there is one, pay nothing. If there is none, pay the member $80.00 another way, not in Stripe, and record it in your accounts, because the app will not record it.";
    const close = "Then, once the card refund is listed under Card refunds Stripe gave up on and reads nothing left owed, close it there with Nothing left owed. If it is never listed, tell whoever looks after the site.";
    render(<DashboardRefundMatchesPanel rows={[match({ undoRefusal: MATCH_NOTHING_LEFT, equalDebt: true })]} />);
    expect(screen.getByText(`Can't be undone: ${MATCH_NOTHING_LEFT} ${equal}`)).toBeInTheDocument();
    cleanup();
    render(<DashboardRefundMatchesPanel rows={[match({ undoRefusal: MATCH_NOTHING_LEFT, closed: false })]} />);
    expect(screen.getByText(`Can't be undone: ${MATCH_NOTHING_LEFT} ${ADVICE} ${close}`)).toBeInTheDocument();
  });

  it("a view-only finance officer sees the list and cannot undo", () => {
    mocks.canEdit = false;
    render(<DashboardRefundMatchesPanel rows={[match()]} />);
    expect(screen.getByText(/Jane Example/)).toBeInTheDocument();
    expect(screen.getByRole("button", UNDO)).toBeDisabled();
  });

  it("MUTATION: asks first, saying nothing is sent; then posts the Undo and says who is owed what", async () => {
    render(<DashboardRefundMatchesPanel rows={[match()]} />);
    fireEvent.click(screen.getByRole("button", UNDO));
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toHaveTextContent("They are then owed $80.00 again.");
    expect(screen.getByRole("dialog")).toHaveTextContent("The debt will be listed under Card refunds Stripe gave up on. The app will not send it to the card. First check Stripe for another refund that paid it, and if there is one, record it there with Record the Stripe refund, then close the row with Nothing left owed. Otherwise pay the member another way, such as by bank transfer, not with a new refund in Stripe. Then close it there with Paid another way.");
    expect(screen.getByRole("dialog")).toHaveTextContent("Undoing sends nothing to the member or the card.");
    expect(screen.getByRole("dialog")).toHaveTextContent("You can't put the match back on this list. If you undo the wrong one, open Record the Stripe refund on its row under Card refunds Stripe gave up on, before any of it is paid back, and record that this refund paid it, then close the row with Nothing left owed.");
    expect(screen.getByRole("dialog")).not.toHaveTextContent("This booking has another");

    respond(200, { success: true });
    fireEvent.click(dialog().getByRole("button", { name: "Undo match" }));
    const said = "The match of Stripe refund re_dash was undone. Jane Example is owed $80.00 again on booking ABCDEF12. Check its row before you pay anyone.";
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith(said));
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledWith(
      "/api/admin/payments/card-refunds/op-1/dashboard-answer",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ stripeRefundId: "re_dash", answer: "undo", answerId: "ans-1", confirmed: true }) }),
    );
    expect(mocks.refresh).toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(said)).toHaveFocus());
    expect(screen.getByText(said)).toHaveAttribute("role", "status");
  });

  it("on a card refund still open, says it stays open and waits for an answer", () => {
    render(<DashboardRefundMatchesPanel rows={[match({ closed: false })]} />);
    fireEvent.click(screen.getByRole("button", UNDO));
    expect(screen.getByRole("dialog")).toHaveTextContent("Its card refund stays open, and the app sends nothing for it for now. Once it is listed under Card refunds Stripe gave up on, open Record the Stripe refund on its row. If no Stripe refund paid this debt, choose It paid none of them (goodwill): the app says there whether it then sends this card refund. If it does not, use Try the card again or Paid another way.");
    expect(screen.getByRole("dialog")).toHaveTextContent("Its row is listed there only once the app has stopped retrying this card refund.");
    expect(screen.getByRole("dialog")).not.toHaveTextContent("no longer holds that much");
  });

  it("MUTATION: where the payment no longer holds the whole amount, says Refunds owed will show less, before and after", async () => {
    render(<DashboardRefundMatchesPanel rows={[match({ closed: false, holdsLess: true })]} />);
    fireEvent.click(screen.getByRole("button", UNDO));
    expect(screen.getByRole("dialog")).toHaveTextContent("This payment no longer holds that much, so Refunds owed will show only what it still holds. Settle the amount shown on its row. If the member is owed more than that, pay the rest another way and record it in your accounts: the app will not record the rest.");
    respond(200, { success: true });
    fireEvent.click(dialog().getByRole("button", { name: "Undo match" }));
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringMatching(/owed \$80\.00 again on booking ABCDEF12\. Refunds owed shows only what this payment still holds\. Check its row before you pay anyone\.$/)));
  });

  it("MUTATION: warns first where the booking has another card refund of the same amount: undone, both could be paid", () => {
    render(<DashboardRefundMatchesPanel rows={[match({ equalDebt: true })]} />);
    fireEvent.click(screen.getByRole("button", UNDO));
    expect(screen.getByRole("dialog")).toHaveTextContent("This booking has another $80.00 card refund. If the Stripe refund was meant for that one, keep the match: beside that refund, the two need one $80.00 payment between them, and it may already have been made. Undo only if it paid neither.");
    expect(dialog().getByRole("button", { name: "Undo match" })).toBeEnabled();
  });

  it("MUTATION: on an open card refund the app could not then let an officer close, says so before the Undo", () => {
    render(<DashboardRefundMatchesPanel rows={[match({ closed: false, notClosable: true })]} />);
    fireEvent.click(screen.getByRole("button", UNDO));
    expect(screen.getByRole("dialog")).toHaveTextContent("A refund that Stripe failed later is on this payment, so if it is not sent, the row will offer neither Try the card again nor Paid another way: tell whoever looks after the site before you pay this debt.");
    expect(screen.getByRole("dialog")).not.toHaveTextContent("use Try the card again or");
  });

  it("MUTATION: where it holds less and the row can't be closed either, says one thing to do: tell whoever looks after the site", () => {
    render(<DashboardRefundMatchesPanel rows={[match({ closed: false, holdsLess: true, notClosable: true })]} />);
    fireEvent.click(screen.getByRole("button", UNDO));
    const shown = screen.getByRole("dialog");
    expect(shown).toHaveTextContent("This payment no longer holds that much, so Refunds owed will show only what it still holds. Tell whoever looks after the site that the member may be owed more than the row shows. Undoing sends nothing");
    for (const contrary of ["Settle the amount shown", "pay the rest another way"]) expect(shown).not.toHaveTextContent(contrary);
  });

  it("MUTATION: where another Stripe refund paid the open card refund too, says to check it was for this debt, and how to close it", async () => {
    render(<DashboardRefundMatchesPanel rows={[match({ closed: false, alsoPaidBy: "re_own" })]} />);
    fireEvent.click(screen.getByRole("button", UNDO));
    expect(screen.getByRole("dialog")).toHaveTextContent("Stripe refund re_own, for the same amount on the same card payment, looks to have paid this card refund too. Check in Stripe that it was for this debt. If it was, nobody needs paying: once the row is listed under Card refunds Stripe gave up on, close it there with Nothing left owed. If it was for something else, tell whoever looks after the site: the member may still be owed this money.");
    for (const untrue of ["They are then owed", "Then use Try the card again", "If you undo the wrong one"]) expect(screen.getByRole("dialog")).not.toHaveTextContent(untrue);
    respond(200, {});
    fireEvent.click(dialog().getByRole("button", { name: "Undo match" }));
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringMatching(/was undone\. Stripe refund re_own looks to have paid that card refund, so check that before you pay anyone\.$/)));
  });

  it("MUTATION: where that refund may be listed as paid back twice, says not to recover it, and what to do if it was", () => {
    render(<DashboardRefundMatchesPanel rows={[match({ closed: false, alsoPaidBy: "re_own", alsoPaidLate: true })]} />);
    fireEvent.click(screen.getByRole("button", UNDO));
    expect(screen.getByRole("dialog")).toHaveTextContent('That refund may also be listed under "Card refunds paid back twice" for another card refund. If it paid this one, do not ask the member for that money. If they have already paid it back, it no longer counts as a payment of this debt. In that case, pay it to them another way, not in Stripe, and record it in your accounts, because the app will not record it.');
  });

  it.each([[false, "use Try the card again or Paid another way on its row. If it is not listed, the app is still trying it, so do not pay it as well."], [true, "the other row will offer neither Try the card again nor Paid another way: tell whoever looks after the site before you pay that debt."]])("MUTATION: where that refund had counted on another card refund, says that one is owed instead, not that nobody needs paying (cannot be closed: %s)", async (notClosable, next) => {
    render(<DashboardRefundMatchesPanel rows={[match({ alsoPaidBy: "re_own", owedElsewhereCents: 8_000, notClosable })]} />);
    fireEvent.click(screen.getByRole("button", UNDO));
    const shown = screen.getByRole("dialog");
    expect(shown).toHaveTextContent("They are then owed $80.00 on another card refund on the booking.");
    expect(shown).toHaveTextContent("so nothing is owed on it. The app had counted that refund on another card refund on this booking, so that other one is owed instead.");
    expect(shown).toHaveTextContent(next);
    expect(shown).toHaveTextContent("open Record the Stripe refund on the other card refund's row under Card refunds Stripe gave up on");
    expect(shown).not.toHaveTextContent("nobody needs paying");
    respond(200, {});
    fireEvent.click(dialog().getByRole("button", { name: "Undo match" }));
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringMatching(/re_own looks to have paid that card refund, but .* is now owed \$80\.00 on another card refund on booking .*\. Check its row before you pay anyone\.$/)));
  });

  it("keeping the match sends nothing", () => {
    render(<DashboardRefundMatchesPanel rows={[match()]} />);
    fireEvent.click(screen.getByRole("button", UNDO));
    fireEvent.click(dialog().getByRole("button", { name: "Keep the match" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("MUTATION: a match another officer undid meanwhile refuses in the dialog, refreshes, and closes it once the row is gone", async () => {
    const view = render(<DashboardRefundMatchesPanel rows={[match()]} />);
    fireEvent.click(screen.getByRole("button", UNDO));
    respond(409, { error: "There is no recorded match of this Stripe refund to undo." });
    fireEvent.click(dialog().getByRole("button", { name: "Undo match" }));
    expect(await dialog().findByRole("alert")).toHaveTextContent("There is no recorded match of this Stripe refund to undo.");
    expect(mocks.refresh).toHaveBeenCalledTimes(1);

    view.rerender(<DashboardRefundMatchesPanel rows={[]} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("That match is no longer on this list, so its dialog was closed. Someone may have undone it already: check Card refunds Stripe gave up on before you pay anyone. The list is up to date.")).toHaveAttribute("role", "status");
    expect(screen.getByText("No automatic matches are left on this list.")).toBeInTheDocument();
  });

  it.each(contendedRefusalCases("Could not undo the match."))("a refused Undo: %s", async (_name, answer, expected) => {
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    render(<DashboardRefundMatchesPanel rows={[match()]} />);
    fireEvent.click(screen.getByRole("button", UNDO));
    fireEvent.click(dialog().getByRole("button", { name: "Undo match" }));
    expect(await dialog().findByRole("alert")).toHaveTextContent(expected);
  });
});
