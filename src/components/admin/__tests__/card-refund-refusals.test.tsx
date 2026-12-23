// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));

import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { CardRefundsPaidTwiceList } from "@/components/admin/card-refunds-paid-twice-list";
import { DeadCardRefundsPanel, type DeadCardRefundPanelRow } from "@/components/admin/dead-card-refunds-panel";
import { describeRefundMethod } from "@/lib/xero-refund-method";

/**
 * #5347 step 11c: the card refund screens (paid twice, Paid another way and the
 * dead row's Try the card again) read a refused write the shared way
 * (`saveRefusalSentence`). A worded 403 keeps its sentence, a bare 403 shows the
 * shared reason, a 4xx shows the route's sentence and a 5xx or an unreadable
 * page shows the screen's own message, never the bare word "Forbidden".
 *
 * MUTATION PROOF. Put `typeof data.error === "string" ? data.error : fallback`
 * back in any one screen and its bare-403 and 5xx cases fail.
 */

const WORDED_403 = "Finance edit access is needed to settle a card refund.";
const SERVER_4XX = "Say how the member was paid back - a note is required.";
const SERVER_5XX = "PrismaClientKnownRequestError: connection pool timeout";

function reply(status: number, body: unknown) {
  return typeof body === "string"
    ? new Response(body, { status, headers: { "Content-Type": "text/html" } })
    : Response.json(body, { status });
}

function refusalCases(fallback: string): Array<[string, () => Response, string]> {
  return [
    ["a worded 403 keeps its own sentence", () => reply(403, { error: WORDED_403 }), WORDED_403],
    ["a bare 403 shows the shared reason, not 'Forbidden'", () => reply(403, { error: "Forbidden" }), ADMIN_FORBIDDEN_SAVE_REASON],
    ["a 403 page that is not JSON shows the shared reason", () => reply(403, "<html>Forbidden</html>"), ADMIN_FORBIDDEN_SAVE_REASON],
    ["a 4xx shows the route's sentence", () => reply(400, { error: SERVER_4XX }), SERVER_4XX],
    ["a 5xx shows the screen's own message, not the server's text", () => reply(500, { error: SERVER_5XX }), fallback],
    ["an unreadable 502 shows the screen's own message", () => reply(502, "<html>Bad gateway</html>"), fallback],
  ];
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function stubWrite(answer: () => Response) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
}

/** The dialog's own error alert holds the sentence (no toast on these screens). */
const alertText = async (dialog: ReturnType<typeof within>, expected: string) => {
  const alert = await dialog.findByRole("alert");
  await waitFor(() => expect(alert).toHaveTextContent(expected));
  expect(alert.textContent).not.toMatch(/Forbidden/);
};

const BANK_NOTE_WORDING = describeRefundMethod("internet-banking");

const deadRow: DeadCardRefundPanelRow = {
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
};

describe("marking a paid-twice row resolved (card-refunds-paid-twice-list)", () => {
  const TWICE = {
    operationId: "op-2",
    bookingId: "b-2",
    bookingReference: "BK-0002",
    closedAt: "2026-06-25T00:00:00.000Z",
    paidAnotherWayCents: 9_000,
    refundedByCardCents: 9_000,
  };
  it.each(refusalCases("Could not mark it resolved."))("%s", async (_name, answer, expected) => {
    stubWrite(answer);
    render(<CardRefundsPaidTwiceList rows={[TWICE]} />);
    fireEvent.click(screen.getByRole("button", { name: "Mark booking BK-0002 resolved" }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("How was it sorted out? (required)"), { target: { value: "Sorted" } });
    fireEvent.click(dialog.getByRole("button", { name: "Mark resolved" }));
    await alertText(dialog, expected);
  });
});

describe("closing a card refund as paid another way (dead-card-refunds-panel)", () => {
  it.each(refusalCases("Could not close the card refund."))("%s", async (_name, answer, expected) => {
    stubWrite(answer);
    render(<DeadCardRefundsPanel rows={[deadRow]} bankNoteWording={BANK_NOTE_WORDING} />);
    fireEvent.click(screen.getByRole("button", { name: "Close the card refund for booking BK-0001 as paid another way" }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.click(dialog.getByRole("radio", { name: "Paid back in full" }));
    fireEvent.change(dialog.getByLabelText("How was it paid back? (required)"), { target: { value: "Bank transfer" } });
    fireEvent.click(dialog.getByRole("button", { name: "Close as paid another way" }));
    await alertText(dialog, expected);
  });
});

describe("trying the card again (dead-card-refund-row-actions)", () => {
  it.each(refusalCases("Could not try the card again."))("%s", async (_name, answer, expected) => {
    stubWrite(answer);
    render(<DeadCardRefundsPanel rows={[deadRow]} bankNoteWording={BANK_NOTE_WORDING} />);
    fireEvent.click(screen.getByRole("button", { name: "Try the card again for the card refund on booking BK-0001" }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Try the card again" }));
    await alertText(dialog, expected);
  });
});
