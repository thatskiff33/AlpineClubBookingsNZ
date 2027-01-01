import { beforeEach, describe, expect, it, vi } from "vitest";

// #4449 (`INV-SSOT`): the one step after the shared refunded-total decision
// that the inbound recount, the kept settle and the allocation write all take.
// Each caller's own suite pins that it calls this; this pins the step itself.

const mocks = vi.hoisted(() => ({ floor: vi.fn(), rows: vi.fn(), cap: vi.fn(), warn: vi.fn(), error: vi.fn(), notify: vi.fn(), sendBank: vi.fn(), format: vi.fn() }));
vi.mock("@/lib/xero-inbound/note-only-beside-rows", async () => (await import("./support/no-note-beside-rows")).noNoteBesideRows());
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/xero-inbound/credit-note-bank-transfer-floor", () => ({ bankTransferFloorCents: mocks.floor, sendBankTransferFloorAlert: mocks.sendBank }));
vi.mock("@/lib/club-format-settings", () => ({ getClubFormat: mocks.format }));
vi.mock("@/lib/organiser-child-refund", () => ({ capCardRefundedTotalAtStripeRefunds: mocks.cap }));
vi.mock("@/lib/logger", () => ({ default: { warn: mocks.warn, info: vi.fn(), error: mocks.error, debug: vi.fn() } }));
vi.mock("@/lib/xero-error-alert", () => ({ notifyXeroSyncError: mocks.notify }));
// The status rule is the real one (`refundedTotalStatus`), reading the payment's rows on the caller's client.

import { decideXeroRefundedColumns, sendCardLedgerFloorAlert, sendLastDecisionFloorAlerts } from "@/lib/xero-inbound/xero-refunded-columns";
import { PAID_STATUS_UNCONFIRMED_ERROR_TYPE, type PaidStatusUnconfirmedAlert } from "@/lib/xero-inbound/unproven-unrefund";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";

const store = { paymentTransaction: { findMany: mocks.rows } } as never;
const pendingPrimary = [{ kind: "PRIMARY", status: "PENDING", createdAt: new Date("2026-06-01T00:00:00.000Z"), insertionSeq: 1 }];
const payment = (overrides: Record<string, unknown> = {}) => ({
  id: "pay-1",
  bookingId: "booking-1",
  source: "INTERNET_BANKING" as const,
  amountCents: 30_000,
  refundedAmountCents: 5_000,
  status: "PARTIALLY_REFUNDED" as const,
  booking: { organiserSettled: false },
  ...overrides,
});

function decide(decidedCents: number, overrides: Record<string, unknown> = {}, organiserSettled = false) {
  return decideXeroRefundedColumns(store, {
    payment: { ...payment(overrides), booking: { organiserSettled } } as never,
    decidedCents,
    creditNoteId: "cn-1",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  // Stripe backs whatever is proposed unless a case says otherwise.
  mocks.cap.mockImplementation(async (_store: unknown, _payment: unknown, proposedCents: number) => proposedCents);
  mocks.floor.mockImplementation(async (_store: unknown, input: { xeroDerivedCents: number }) => ({ cents: input.xeroDerivedCents, alert: null }));
  // A captured receipt: a total falling to nothing returns the payment to SUCCEEDED.
  mocks.rows.mockResolvedValue([{ ...pendingPrimary[0], status: "SUCCEEDED" }]);
  mocks.format.mockResolvedValue(CLUB_FORMAT_TEST);
});

describe("decideXeroRefundedColumns (#4449)", () => {
  it("MUTATION (clamp): clamps to 0 and to the payment's amount before the floor", async () => {
    await expect(decide(-8_000)).resolves.toMatchObject({ refundedAmountCents: 0 });
    expect(mocks.floor).toHaveBeenLastCalledWith(store, expect.objectContaining({ xeroDerivedCents: 0, creditNoteId: "cn-1" }));
    await expect(decide(45_000)).resolves.toMatchObject({ refundedAmountCents: 30_000, status: "REFUNDED" });
  });

  it("MUTATION (floor): the bank-transfer floor's figure and alert are what it returns, on the caller's client", async () => {
    const alert = { paymentId: "pay-1", bookingId: "booking-1", creditNoteId: "cn-1", creditNoteNumber: null, xeroDerivedCents: 1_000, floorCents: 4_000 };
    mocks.floor.mockResolvedValueOnce({ cents: 4_000, alert });
    await expect(decide(1_000)).resolves.toEqual({ refundedAmountCents: 4_000, status: "PARTIALLY_REFUNDED", unprovenUnrefund: null, floorAlert: alert, cardFloorAlert: null });
  });

  it("ALP-1068: a recount's silent decision asks the floor to log nothing", async () => {
    await decideXeroRefundedColumns(store, { payment: payment() as never, decidedCents: 1_000, creditNoteId: null, quiet: true });
    expect(mocks.floor).toHaveBeenLastCalledWith(store, expect.objectContaining({ quiet: true }));
  });

  it("the status the total implies, from the status the writer leaves", async () => {
    await expect(decide(10_000, { status: "SUCCEEDED" })).resolves.toMatchObject({ status: "PARTIALLY_REFUNDED" });
    // Nothing refunded on a payment the writer leaves captured: no change.
    await expect(decide(0, { status: "SUCCEEDED", refundedAmountCents: 0 })).resolves.toMatchObject({ status: null });
  });

  it("MUTATION (#3979): a total falling to nothing on a payment never captured returns it to its uncaptured state", async () => {
    mocks.rows.mockResolvedValue(pendingPrimary);
    await expect(decide(0)).resolves.toMatchObject({ refundedAmountCents: 0, status: "PENDING", unprovenUnrefund: null });
    expect(mocks.rows).toHaveBeenCalledWith(expect.objectContaining({ where: { paymentId: "pay-1" } }));
  });

  it.each(["PROCESSING", "FAILED"] as const)("#3979: a latest PRIMARY row left %s gives that status back", async (status) => {
    mocks.rows.mockResolvedValue([pendingPrimary[0], { ...pendingPrimary[0], status, insertionSeq: 2 }]);
    await expect(decide(0)).resolves.toMatchObject({ refundedAmountCents: 0, status, unprovenUnrefund: null });
  });

  it("#3979: a captured row still un-refunds to SUCCEEDED", async () => {
    await expect(decide(0)).resolves.toMatchObject({ refundedAmountCents: 0, status: "SUCCEEDED", unprovenUnrefund: null });
  });

  // #3911 (owner decision 11 Nov 2026): this step proves no capture for these two, so it names no status.
  it("MUTATION (#3911): an organiser-settled child is never SUCCEEDED here; the figure is decided, the status left, the reason returned", async () => {
    mocks.rows.mockResolvedValue(pendingPrimary);
    await expect(decide(0, {}, true)).resolves.toMatchObject({ refundedAmountCents: 0, status: null, unprovenUnrefund: "organiser-settled-child" });
    expect(mocks.rows).not.toHaveBeenCalled();
  });

  it("MUTATION (#3911): a payment with no payment records is never SUCCEEDED or PENDING by guess", async () => {
    mocks.rows.mockResolvedValue([]);
    await expect(decide(0)).resolves.toMatchObject({ refundedAmountCents: 0, status: null, unprovenUnrefund: "no-payment-records" });
  });

  it("#3911: rows that neither captured nor give a PRIMARY status prove nothing either", async () => {
    mocks.rows.mockResolvedValue([{ ...pendingPrimary[0], kind: "ADDITIONAL" }]); // an unpaid top-up on a payment with no PRIMARY row
    await expect(decide(0)).resolves.toMatchObject({ status: null, unprovenUnrefund: "no-payment-records" });
  });

  it("#3911: only a total falling to nothing on a refunded payment is in question", async () => {
    mocks.rows.mockResolvedValue([]);
    await expect(decide(10_000, {}, true)).resolves.toMatchObject({ status: "PARTIALLY_REFUNDED", unprovenUnrefund: null });
    await expect(decide(0, { status: "PENDING", refundedAmountCents: 0 })).resolves.toMatchObject({ status: null, unprovenUnrefund: null });
    expect(mocks.rows).not.toHaveBeenCalled();
  });

  it("MUTATION (F5, #1353): never un-refunds a card payment", async () => {
    // A refunded status with nothing on the ledger: the raise-only floor keeps nothing, and the status stays.
    await expect(decide(0, { source: "STRIPE", refundedAmountCents: 0 })).resolves.toMatchObject({ refundedAmountCents: 0, status: null });
    expect(mocks.rows).not.toHaveBeenCalled();
  });

  describe("a card ledger is never lowered (#5289 E, owner decision D3, F5 #1353)", () => {
    const card = { source: "STRIPE", amountCents: 10_000, refundedAmountCents: 15_000, status: "REFUNDED" };

    it("MUTATION (clamp only Xero's figure): a card total stored above the amount stays, its divergence logged and its alert returned", async () => {
      const decided = await decide(15_000, card);
      expect(decided).toEqual({
        refundedAmountCents: 15_000,
        status: "REFUNDED",
        unprovenUnrefund: null,
        floorAlert: null,
        cardFloorAlert: { paymentId: "pay-1", creditNoteId: "cn-1", xeroDerivedCents: 10_000, ledgerCents: 15_000 },
      });
      expect(mocks.warn).toHaveBeenCalledWith(
        expect.objectContaining({ paymentId: "pay-1", localRefundedAmountCents: 15_000, xeroDerivedRefundedTotalCents: 10_000 }),
        expect.stringContaining("raise-only floor"),
      );
      // Returned, never sent here: the writer sends it after its commit.
      expect(mocks.notify).not.toHaveBeenCalled();
    });

    it("MUTATION (raise-only): a lower Xero figure keeps the card ledger; a higher one raises it, with no alert", async () => {
      await expect(decide(2_000, { ...card, amountCents: 30_000, refundedAmountCents: 5_000, status: "PARTIALLY_REFUNDED" })).resolves.toMatchObject({ refundedAmountCents: 5_000, cardFloorAlert: { xeroDerivedCents: 2_000, ledgerCents: 5_000 } });
      await expect(decide(8_000, { ...card, amountCents: 30_000, refundedAmountCents: 5_000, status: "PARTIALLY_REFUNDED" })).resolves.toMatchObject({ refundedAmountCents: 8_000, cardFloorAlert: null });
    });

    it("MUTATION (#3653, #4444): any card total is capped at Stripe's refunds after the floor; a bank transfer is not", async () => {
      mocks.cap.mockResolvedValue(3_000);
      await expect(decide(8_000, { ...card, amountCents: 30_000, refundedAmountCents: 1_000, status: "PARTIALLY_REFUNDED" })).resolves.toMatchObject({ refundedAmountCents: 3_000 });
      expect(mocks.cap).toHaveBeenCalledWith(store, expect.objectContaining({ id: "pay-1" }), 8_000);
      mocks.cap.mockClear();
      await expect(decide(8_000)).resolves.toMatchObject({ refundedAmountCents: 8_000 });
      expect(mocks.cap).not.toHaveBeenCalled();
    });

    it("the floor's alert, sent by the writer, names the payment, both figures and #1353", async () => {
      await sendCardLedgerFloorAlert({ paymentId: "pay-1", creditNoteId: null, xeroDerivedCents: 10_000, ledgerCents: 15_000 }, CLUB_FORMAT_TEST);
      expect(mocks.notify).toHaveBeenCalledWith({
        errorType: "refund-ledger-divergence",
        operation: "inbound-credit-note-repair:recount:pay-1",
        errorMessage: expect.stringMatching(/payment pay-1 .*raise-only floor, #1353/),
      });
    });
  });
});

describe("sendLastDecisionFloorAlerts (#5714): each payment's floor alerts once, from its LAST decision", () => {
  const card = (paymentId: string, xeroDerivedCents: number) => ({ paymentId, creditNoteId: null, xeroDerivedCents, ledgerCents: 6_000 });
  const bank = (paymentId: string, xeroDerivedCents: number) => ({ paymentId, bookingId: `booking-${paymentId}`, creditNoteId: null, creditNoteNumber: null, xeroDerivedCents, floorCents: 6_000 });
  const decision = (paymentId: string, alerts: { cardFloorAlert?: ReturnType<typeof card>; floorAlert?: ReturnType<typeof bank> } = {}) => ({
    paymentId,
    cardFloorAlert: alerts.cardFloorAlert ?? null,
    floorAlert: alerts.floorAlert ?? null,
  });
  const sentCardMessages = () => mocks.notify.mock.calls.map(([alert]) => alert.errorMessage as string);

  it("MUTATION (last, then filter): an alerting decision followed by a clean one sends nothing", async () => {
    // Filtering for alerts before taking the last would send the stale first-pass alert here.
    await sendLastDecisionFloorAlerts([decision("B", { cardFloorAlert: card("B", 1_000) }), decision("B")]);
    await sendLastDecisionFloorAlerts([decision("B", { floorAlert: bank("B", 1_000) }), decision("B")]);
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.sendBank).not.toHaveBeenCalled();
    expect(mocks.format).not.toHaveBeenCalled();
  });

  it("a clean decision followed by an alerting one sends that one alert", async () => {
    await sendLastDecisionFloorAlerts([decision("B"), decision("B", { cardFloorAlert: card("B", 1_000) })]);
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(sentCardMessages()[0]).toMatch(/payment B /);
  });

  it("MUTATION (last, not first): two alerting decisions send only the last one's alert", async () => {
    await sendLastDecisionFloorAlerts([decision("B", { cardFloorAlert: card("B", 1_000) }), decision("B", { cardFloorAlert: card("B", 2_000) })]);
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(sentCardMessages()[0]).toContain("20.00");
    expect(sentCardMessages()[0]).not.toContain("10.00");
    mocks.notify.mockClear();
    await sendLastDecisionFloorAlerts([decision("B", { floorAlert: bank("B", 1_000) }), decision("B", { floorAlert: bank("B", 2_000) })]);
    expect(mocks.sendBank).toHaveBeenCalledTimes(1);
    expect(mocks.sendBank).toHaveBeenCalledWith(bank("B", 2_000), CLUB_FORMAT_TEST);
  });

  it("two payments each send their own last decision's alert", async () => {
    await sendLastDecisionFloorAlerts([
      decision("A", { cardFloorAlert: card("A", 1_000) }),
      decision("B", { floorAlert: bank("B", 1_000) }),
      decision("A", { cardFloorAlert: card("A", 3_000) }),
    ]);
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(sentCardMessages()[0]).toMatch(/payment A .*30\.00|30\.00.*payment A /);
    expect(mocks.sendBank).toHaveBeenCalledTimes(1);
    expect(mocks.sendBank).toHaveBeenCalledWith(bank("B", 1_000), CLUB_FORMAT_TEST);
  });

  it("MUTATION (#5779, every decision's paid status): a later decision without the paid-status alert does not drop it, and floors stay last-only", async () => {
    const paidStatusAlert: PaidStatusUnconfirmedAlert = {
      paymentId: "B", bookingId: "booking-B", creditNoteId: null, creditNoteNumber: null, reason: "no-payment-records", statusLeft: "PARTIALLY_REFUNDED",
    };
    await sendLastDecisionFloorAlerts([{ ...decision("B", { floorAlert: bank("B", 1_000), cardFloorAlert: card("B", 1_000) }), paidStatusAlert }, { ...decision("B"), paidStatusAlert: null }]);
    // The one email is the paid-status one: the first decision's floor alerts are still dropped.
    expect(mocks.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ errorType: PAID_STATUS_UNCONFIRMED_ERROR_TYPE, operation: "inbound-credit-note-repair:recount:B" }));
    expect(mocks.sendBank).not.toHaveBeenCalled();
  });

  it("the stated limit: a club format that cannot be read drops the alerts, logged, never thrown", async () => {
    mocks.format.mockRejectedValueOnce(new Error("settings unreadable"));
    await expect(sendLastDecisionFloorAlerts([decision("B", { cardFloorAlert: card("B", 1_000) })])).resolves.toBeUndefined();
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.error).toHaveBeenCalledWith(expect.objectContaining({ paymentIds: ["B"] }), expect.stringContaining("#5714"));
  });
});
