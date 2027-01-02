// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  areas: [] as string[],
  listDeadCardRefunds: vi.fn(),
  listCardRefundsPaidTwice: vi.fn(),
  listBankRefundVoidsToAnswerRows: vi.fn(),
  dashboardInput: undefined as { deps?: { countBankRefundVoidsToAnswer(): Promise<number> } } | undefined,
  listCardRefundVoidsToAnswer: vi.fn(),
  listDashboardRefundMatches: vi.fn(),
  listAnsweredRefundsWaiting: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "officer-1" } }) }));
vi.mock("@/lib/admin-permissions", () => ({
  hasAdminAreaAccess: (_user: unknown, { area }: { area: string }) => mocks.areas.includes(area),
}));
vi.mock("@/lib/stuck-state-dashboard", () => ({
  getStuckStateDashboard: async (input: typeof mocks.dashboardInput) => (mocks.dashboardInput = input, {
    generatedAt: "2026-07-01T00:00:00.000Z",
    totals: { affectedCount: 0, itemCount: 0, critical: 0, warning: 0, info: 0 },
    domains: [],
    items: [],
  }),
}));
vi.mock("@/lib/card-refund-paid-another-way", () => ({
  listDeadCardRefunds: mocks.listDeadCardRefunds,
}));
// #4162: the voided bank refund notes a person answers, under the same finance:view gate.
vi.mock("@/lib/bank-refund-void-follow-up", () => ({
  listBankRefundVoidsToAnswerRows: mocks.listBankRefundVoidsToAnswerRows,
}));
// #6010: the voided card refund notes, under the same gate.
vi.mock("@/lib/card-refund-void-scan", () => ({
  listCardRefundVoidsToAnswer: mocks.listCardRefundVoidsToAnswer,
}));
vi.mock("@/lib/card-refund-paid-twice", () => ({
  listCardRefundsPaidTwice: mocks.listCardRefundsPaidTwice,
}));
// #5535: the dashboard refunds the app matched by itself, under the same gate.
vi.mock("@/lib/dashboard-refund-matches", () => ({
  listDashboardRefundMatches: mocks.listDashboardRefundMatches,
}));
// ALP-1203: the card refunds an answer put back in the queue, under the same gate.
vi.mock("@/lib/card-refund-answers-waiting", () => ({
  listAnsweredRefundsWaiting: mocks.listAnsweredRefundsWaiting,
}));
vi.mock("@/lib/club-time/server", async () => {
  const { bindClubTime, requireClubTimeZone } = await import("@/lib/club-time");
  const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
  const zone = requireClubTimeZone("Pacific/Auckland");
  return { clubTime: async () => bindClubTime(zone, CLUB_FORMAT_TEST), clubTimeZone: async () => zone };
});
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => true,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));

import AdminStuckStatesPage from "@/app/(admin)/admin/system/stuck-states/page";

/**
 * #3372 (owner, 7 Oct 2026) and #3924 round 4 (U6): the stuck-states page is
 * admitted at support:view, but the dead card refunds name bookings and the
 * money each still owes - finance information. Only a Finance viewer gets the
 * list; anyone else gets neither the list nor the read behind it.
 */

const DEAD = {
  operationId: "op-1",
  bookingId: "b-1",
  bookingReference: "BK-0001",
  raisedAt: "2026-06-20T00:00:00.000Z",
  owedCents: 15_000,
  wholeAmountOnly: false,
  xeroRefundNote: "now",
  stripeMayHaveRefunded: false,
};

const PAID_TWICE = {
  operationId: "op-2",
  bookingId: "b-2",
  bookingReference: "BK-0002",
  closedAt: "2026-06-25T00:00:00.000Z",
  paidAnotherWayCents: 9_000,
  refundedByCardCents: 9_000,
};

const MATCH = {
  answerId: "ans-1", operationId: "op-1", stripeRefundId: "re_dash", amountCents: 8_000, bookingId: "b-1", bookingReference: "BK-0001", memberName: "Jane Example",
  refundMadeAt: "2026-06-20T01:00:00.000Z", matchedAt: "2026-06-20T01:01:00.000Z", closed: true, sending: false, undoRefusal: null, holdsLess: false, alsoPaidBy: null, owedElsewhereCents: 0, alsoPaidLate: false, notClosable: false, equalDebt: false,
};

beforeEach(() => {
  mocks.listDeadCardRefunds.mockResolvedValue([DEAD]);
  mocks.listCardRefundsPaidTwice.mockResolvedValue([PAID_TWICE]);
  mocks.listBankRefundVoidsToAnswerRows.mockResolvedValue([]);
  mocks.listCardRefundVoidsToAnswer.mockResolvedValue([]);
  mocks.listDashboardRefundMatches.mockResolvedValue([]);
  mocks.listAnsweredRefundsWaiting.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("who sees the card refunds Stripe gave up on", () => {
  it("a Support viewer without Finance view gets no list, and the list is never read", async () => {
    mocks.areas = ["support"];
    render(await AdminStuckStatesPage());

    expect(mocks.listDeadCardRefunds).not.toHaveBeenCalled();
    expect(mocks.listCardRefundsPaidTwice).not.toHaveBeenCalled();
    expect(screen.queryByText("Card refunds Stripe gave up on")).not.toBeInTheDocument();
    expect(screen.queryByText(/still owed/)).not.toBeInTheDocument();
    expect(screen.queryByText("Card refunds paid back twice")).not.toBeInTheDocument();
  });

  it("a Finance viewer gets the list", async () => {
    mocks.areas = ["support", "finance"];
    render(await AdminStuckStatesPage());

    expect(mocks.listDeadCardRefunds).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Card refunds Stripe gave up on")).toBeInTheDocument();
    expect(screen.getByText(/\$150\.00 still owed/)).toBeInTheDocument();
  });

  it("MUTATION: ALP-1203: only a Finance viewer sees a card refund an answer put back in the queue, with no dead one beside it", async () => {
    mocks.listDeadCardRefunds.mockResolvedValue([]);
    mocks.listAnsweredRefundsWaiting.mockResolvedValue([
      { operationId: "op-9", bookingId: "b-9", bookingReference: "BK-0009", sendCents: 3_000, sendAt: null, answers: [{ answerId: "ans-9", stripeRefundId: "re_nine", amountCents: 5_000 }] },
    ]);
    mocks.areas = ["support"];
    render(await AdminStuckStatesPage());
    expect(mocks.listAnsweredRefundsWaiting).not.toHaveBeenCalled();
    cleanup();
    mocks.areas = ["support", "finance"];
    render(await AdminStuckStatesPage());
    expect(screen.getByRole("list", { name: "Waiting to be sent after an answer" })).toHaveTextContent("Booking BK-0009The app will send $30.00 to the card at its next run.");
  });

  it("#3924 round 9: a Finance viewer with nothing on either list sees neither card", async () => {
    mocks.areas = ["support", "finance"];
    mocks.listDeadCardRefunds.mockResolvedValue([]);
    mocks.listCardRefundsPaidTwice.mockResolvedValue([]);
    render(await AdminStuckStatesPage());

    expect(screen.queryByText("Card refunds Stripe gave up on")).not.toBeInTheDocument();
    expect(screen.queryByText("Card refunds paid back twice")).not.toBeInTheDocument();
  });

  it("#3924 round 5 (concurrency F2): a Finance viewer also sees a close Stripe paid as well", async () => {
    mocks.areas = ["support", "finance"];
    render(await AdminStuckStatesPage());

    expect(mocks.listCardRefundsPaidTwice).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Card refunds paid back twice")).toBeInTheDocument();
    expect(screen.getByText(/\$90\.00 refunded to the card after \$90\.00 was paid back another way/)).toBeInTheDocument();
  });

  it("#4162: a Finance viewer sees the voided bank refund notes to answer; a Support viewer never reads them", async () => {
    mocks.areas = ["support"];
    render(await AdminStuckStatesPage());
    expect(mocks.listBankRefundVoidsToAnswerRows).not.toHaveBeenCalled();
    cleanup();

    mocks.areas = ["support", "finance"];
    const row = {
      linkId: "link-1", bookingId: "booking-1", bookingReference: "B-123", creditNoteNumber: "CN-0456", amountCents: 20_000, remainingCents: 20_000,
      foundVoidedAt: "2026-06-30T00:00:00.000Z", reason: "no-line", partlyCoveredLines: [], pickableLines: [{ lineId: "line-1", amountCents: 20_000, matchesNote: true, recordedAt: null }],
    };
    // MUTATION (#4391): each row by its own flag - the payment's own note report-only beside a refund request's, which may always be acted on.
    mocks.listBankRefundVoidsToAnswerRows.mockResolvedValue([{ ...row, mayAct: false }, { ...row, linkId: "link-2", bookingReference: "B-456", creditNoteNumber: "CN-0457", mayAct: true }]);
    render(await AdminStuckStatesPage());
    expect(screen.getByText("Voided or retired bank refund notes to answer")).toBeInTheDocument();
    expect(screen.getAllByTestId("bank-refund-voids-report-only")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Pick the refund for the voided refund note on booking B-123" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pick the refund for the voided refund note on booking B-456" })).toBeInTheDocument();
  });

  it("MUTATION (#4391): the dashboard counts the notes waiting here, not a retired one shown only for its Undo", async () => {
    mocks.areas = ["support", "finance"];
    const row = { linkId: "link-1", mayAct: true, bookingId: "booking-1", bookingReference: "B-123", creditNoteNumber: "CN-0456", amountCents: 20_000, remainingCents: null, foundVoidedAt: "2026-06-30T00:00:00.000Z", reason: "no-line", partlyCoveredLines: [], pickableLines: [] };
    mocks.listBankRefundVoidsToAnswerRows.mockResolvedValue([row, { ...row, linkId: "link-2", reason: "asked", retiredNotFoundInXero: true }]);
    render(await AdminStuckStatesPage());
    await expect(mocks.dashboardInput!.deps!.countBankRefundVoidsToAnswer()).resolves.toBe(1);
  });

  it("#4162 final review: a partly picked note says what is left; a row with nothing to pick says why in one line", async () => {
    mocks.areas = ["support", "finance"];
    mocks.listBankRefundVoidsToAnswerRows.mockResolvedValue([
      {
        linkId: "link-1", mayAct: true, bookingId: "booking-1", bookingReference: "B-123", creditNoteNumber: "CN-0456", amountCents: 20_000, remainingCents: 5_000,
        foundVoidedAt: "2026-06-30T00:00:00.000Z", reason: "partly-picked", partlyCoveredLines: [], pickableLines: [{ lineId: "line-1", amountCents: 5_000, matchesNote: true, recordedAt: null }],
      },
      {
        linkId: "link-2", mayAct: true, bookingId: "booking-2", bookingReference: "B-456", creditNoteNumber: "CN-0457", amountCents: 9_000, remainingCents: 9_000,
        foundVoidedAt: "2026-06-30T00:00:00.000Z", reason: "detail-short", partlyCoveredLines: [{ lineId: "line-x", amountCents: 5_000, coveredCents: 2_000, recordedAt: null }], pickableLines: [],
      },
      {
        linkId: "link-3", mayAct: true, bookingId: "booking-3", bookingReference: "B-789", creditNoteNumber: "CN-0458", amountCents: null, remainingCents: null,
        foundVoidedAt: "2026-06-30T00:00:00.000Z", reason: "amount-unknown", partlyCoveredLines: [], pickableLines: [{ lineId: "line-3", amountCents: 4_000, matchesNote: false, recordedAt: null }],
      },
    ]);
    render(await AdminStuckStatesPage());
    expect(screen.getByText(/\$50\.00 is still to pick/)).toBeInTheDocument();
    expect(screen.getByText(/no longer hold a refund it could have recorded/)).toBeInTheDocument();
    expect(screen.getByText(/\$20\.00 of the \$50\.00 refund still has a live note in Xero/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Answer the voided refund note on booking B-456" })).toBeInTheDocument();
    expect(screen.getByText("Its amount cannot be read, so you can pick one refund for it.")).toBeInTheDocument();
  });

  it("MUTATION: #5535: only a Finance viewer gets the refunds matched automatically, or the read behind them", async () => {
    mocks.listDashboardRefundMatches.mockResolvedValue([MATCH]);
    mocks.areas = ["support", "membership"];
    render(await AdminStuckStatesPage());
    expect(mocks.listDashboardRefundMatches).not.toHaveBeenCalled();
    expect(screen.queryByText("Refunds matched automatically")).not.toBeInTheDocument();
    expect(screen.queryByText(/Jane Example/)).not.toBeInTheDocument();
    cleanup();

    mocks.areas = ["support", "finance"];
    render(await AdminStuckStatesPage());
    expect(mocks.listDashboardRefundMatches).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("list", { name: "Refunds matched automatically" })).toHaveTextContent("Jane Example - $80.00");
  });

  it("#6010: a Finance viewer sees each voided card refund note, how much it holds back, and an Answer button for each", async () => {
    mocks.areas = ["support"];
    render(await AdminStuckStatesPage());
    expect(mocks.listCardRefundVoidsToAnswer).not.toHaveBeenCalled();
    cleanup();

    mocks.areas = ["support", "finance"];
    const row = { paymentId: "pay-1", bookingId: "booking-1", bookingReference: "B-123", foundVoidedAt: "2026-06-30T00:00:00.000Z", retiredNotFoundInXero: false };
    mocks.listCardRefundVoidsToAnswer.mockResolvedValue([
      { ...row, linkId: "link-1", creditNoteNumber: "CN-0456", heldCents: 4_000, noteAmountCents: 4_000 },
      { ...row, linkId: "link-2", creditNoteNumber: "CN-0457", heldCents: 3_000, noteAmountCents: 8_000 },
      { ...row, linkId: "link-3", creditNoteNumber: null, heldCents: 2_000, noteAmountCents: null },
      { ...row, linkId: "link-4", creditNoteNumber: "CN-0461", heldCents: 1_000, noteAmountCents: 1_000, retiredNotFoundInXero: true },
    ]);
    render(await AdminStuckStatesPage());

    expect(screen.getByText("Voided or retired card refund notes to answer")).toBeInTheDocument();
    const rows = screen.getByRole("list", { name: "Voided or retired card refund notes to answer" }).children;
    expect(rows[0]).toHaveTextContent("Booking B-123: $40.00");
    expect(rows[0]).toHaveTextContent("Xero credit note CN-0456 was found voided on 30 Jun 2026.");
    expect(rows[1]).toHaveTextContent("The note was for $80.00. $30.00 of this payment's refunds now has no credit note.");
    expect(rows[2]).toHaveTextContent("Xero credit note (no number)");
    expect(rows[2]).toHaveTextContent("The app cannot read the note's own amount");
    // #5678: a note Xero does not hold is never asked to be raised again.
    expect(rows[3]).toHaveTextContent("Do not raise another credit note for it");
    expect(screen.getAllByRole("button", { name: /^Answer the (voided|retired) card refund note/ })).toHaveLength(4);
    // #5535: the matches sit straight after the card refunds Stripe gave up on, which their Undo sends an officer to; the notes come last.
    cleanup();
    mocks.listDashboardRefundMatches.mockResolvedValue([MATCH]);
    render(await AdminStuckStatesPage());
    const page = document.body.textContent ?? "";
    const titles = ["Card refunds Stripe gave up on", "Refunds matched automatically", "Card refunds paid back twice", "Voided or retired card refund notes to answer"];
    const at = titles.map((title) => page.search(new RegExp(`${title}(?!")`)));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });
});
