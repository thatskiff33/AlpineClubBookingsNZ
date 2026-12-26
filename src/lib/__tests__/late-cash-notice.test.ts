/**
 * The officers' notice of bank-transfer money the app cannot place on a
 * cancelled booking's invoice (ALP-1131, `INV-PAY-184`): its words, and that it
 * is claimed before it is sent, sent once, and still owed when the send fails.
 * When it is written is pinned in `later-cash-hand-back.test.ts`; the whole
 * path runs on PostgreSQL in `late-cash-paid-before-cancel.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const mocks = vi.hoisted(() => ({ findMany: vi.fn(), updateMany: vi.fn(), booking: vi.fn(), send: vi.fn(), loggerError: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { bookingEvent: { findMany: mocks.findMany, updateMany: mocks.updateMany }, booking: { findUniqueOrThrow: mocks.booking } } }));
vi.mock("@/lib/email", () => ({ sendAdminPaymentFailureAlert: mocks.send }));
vi.mock("@/lib/logger", () => ({ default: { error: mocks.loggerError, warn: vi.fn(), info: vi.fn() } }));

import { IB_LATE_CASH_UNPROVED_EVENT_KIND, type IbLateCashUnprovedEventSnapshot } from "@/lib/manual-settlement-reversal-event";
import { lateCashNoticeMessage, sendOwedLateCashNotices } from "@/lib/xero-inbound/late-cash-notice";

const DELIVERED = { deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0, failedBeforeLogged: 0 };
const CHECK_IN = new Date("2026-08-01T00:00:00.000Z");
const CHECK_OUT = new Date("2026-08-02T00:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(new Date().getTime() - minutes * 60_000).toISOString();
let snapshot: IbLateCashUnprovedEventSnapshot;

const sendOwed = () => sendOwedLateCashNotices({ paymentId: "payment-1" }, CLUB_FORMAT_TEST);

beforeEach(() => {
  vi.resetAllMocks();
  snapshot = { kind: IB_LATE_CASH_UNPROVED_EVENT_KIND, paymentId: "payment-1", invoiceId: "invoice-1", invoiceNumber: "INV-1", invoiceCashCents: 40_000, receiptCents: 30_000, alertClaimedAt: null, alertSentAt: null };
  mocks.findMany.mockImplementation(async () => (snapshot.alertSentAt ? [] : [{ id: "marker-1", bookingId: "booking-1", snapshot: { ...snapshot } }]));
  // The database's own rule: the write lands only on the marker exactly as the sender last saw it.
  mocks.updateMany.mockImplementation(async ({ where, data }) => {
    if (JSON.stringify(where.snapshot.equals) !== JSON.stringify(snapshot)) return { count: 0 };
    snapshot = data.snapshot;
    return { count: 1 };
  });
  mocks.booking.mockResolvedValue({ checkIn: CHECK_IN, checkOut: CHECK_OUT, member: { firstName: "Pat", lastName: "Tester" }, organisation: null });
  mocks.send.mockResolvedValue(DELIVERED);
});

describe("the late-cash notice (ALP-1131)", () => {
  it("MUTATION: says what the invoice shows, what the receipts hold, and that nothing was raised or credited", () => {
    expect(lateCashNoticeMessage({ invoiceCashCents: 40_000, receiptCents: 30_000 }, CLUB_FORMAT_TEST)).toBe(
      "The invoice of a cancelled booking now shows $400.00 of bank transfer money, and the app's receipts hold $300.00. The app can't tell how much was paid before the cancellation, so it has raised no refund task and credited nothing. Check the invoice in Xero and the bank statement. If money arrived after the cancellation, return it by hand. This is sent once for this amount.",
    );
  });

  it("goes to the officers with the booking, its owner and the difference, and is recorded sent", async () => {
    await expect(sendOwed()).resolves.toBe(1);
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
      { memberName: "Pat Tester", checkIn: CHECK_IN, checkOut: CHECK_OUT, amountCents: 10_000, errorMessage: lateCashNoticeMessage(snapshot, CLUB_FORMAT_TEST), paymentIntentId: "invoice-1" },
      CLUB_FORMAT_TEST,
    );
    expect(snapshot.alertSentAt).toEqual(expect.any(String));
    await expect(sendOwed()).resolves.toBe(0);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("MUTATION: two senders of one notice: only the one whose claim lands sends", async () => {
    await expect(Promise.all([sendOwed(), sendOwed()]).then((sent) => sent.sort())).resolves.toEqual([0, 1]);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("MUTATION: leaves a notice another sender claimed minutes ago, and takes over one claimed long ago", async () => {
    snapshot = { ...snapshot, alertClaimedAt: minutesAgo(1) };
    await expect(sendOwed()).resolves.toBe(0);
    snapshot = { ...snapshot, alertClaimedAt: minutesAgo(60) };
    await expect(sendOwed()).resolves.toBe(1);
  });

  it.each([
    ["the send throws", () => mocks.send.mockRejectedValueOnce(new Error("mail is down"))],
    ["it reached nobody and nothing will send it again", () => mocks.send.mockResolvedValueOnce({ ...DELIVERED, sent: 0, notDelivered: 1, failedBeforeLogged: 1 })],
    ["the booking cannot be read", () => mocks.booking.mockRejectedValueOnce(new Error("db down"))],
  ])("MUTATION: still owed when %s, and the next sender sends it", async (_name, fail) => {
    fail();
    await expect(sendOwed()).resolves.toBe(0);
    expect(snapshot).toMatchObject({ alertClaimedAt: null, alertSentAt: null });
    expect(mocks.loggerError).toHaveBeenCalled();
    await expect(sendOwed()).resolves.toBe(1);
    expect(snapshot.alertSentAt).toEqual(expect.any(String));
  });

  it("reads only its own kind of marker, still owed, on that payment", async () => {
    await sendOwed();
    expect(mocks.findMany.mock.calls[0][0].where).toMatchObject({ type: "CANCELLED", snapshot: { path: ["kind"], equals: IB_LATE_CASH_UNPROVED_EVENT_KIND } });
    expect(JSON.stringify(mocks.findMany.mock.calls[0][0].where)).toContain("payment-1");
  });
});
