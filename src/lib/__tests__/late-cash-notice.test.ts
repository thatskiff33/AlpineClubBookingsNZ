/**
 * The officers' notice of bank-transfer money the app cannot place on a
 * cancelled booking's invoice (ALP-1131, `INV-PAY-184`): what it asks for, and
 * that it is claimed before it is sent, sent once, and still owed when the send
 * fails or reaches nobody, up to a cap. Its words are pinned in
 * `email-sender-composed-note-binding.test.ts`.
 * When it is written is pinned in `later-cash-hand-back.test.ts`; the whole
 * path runs on PostgreSQL in `late-cash-paid-before-cancel.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const mocks = vi.hoisted(() => ({ findMany: vi.fn(), updateMany: vi.fn(), booking: vi.fn(), send: vi.fn(), loggerError: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { bookingEvent: { findMany: mocks.findMany, updateMany: mocks.updateMany }, booking: { findUniqueOrThrow: mocks.booking } } }));
vi.mock("@/lib/email", () => ({ sendAdminLateCashAfterCancelAlert: mocks.send }));
vi.mock("@/lib/logger", () => ({ default: { error: mocks.loggerError, warn: vi.fn(), info: vi.fn() } }));

import { CASH_SETTLEMENT_ALERT_MAX_UNDELIVERED, IB_LATE_CASH_UNPROVED_EVENT_KIND, type IbLateCashUnprovedEventSnapshot } from "@/lib/manual-settlement-reversal-event";
import { lateCashNewMoneyCents, sendOwedLateCashNotices } from "@/lib/xero-inbound/late-cash-notice";

const CHECK_IN = new Date("2026-08-01T00:00:00.000Z");
const CHECK_OUT = new Date("2026-08-02T00:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(new Date().getTime() - minutes * 60_000).toISOString();
let snapshot: IbLateCashUnprovedEventSnapshot;

const sendOwed = () => sendOwedLateCashNotices({ paymentId: "payment-1" }, CLUB_FORMAT_TEST);

beforeEach(() => {
  vi.resetAllMocks();
  snapshot = { kind: IB_LATE_CASH_UNPROVED_EVENT_KIND, paymentId: "payment-1", invoiceId: "invoice-1", invoiceNumber: "INV-1", invoiceCashCents: 40_000, receiptCents: 30_000, toldOfCents: null, justRecordedCents: 0, otherInvoice: false, sharedInvoice: false, closedTask: null, alertClaimedAt: null, alertSentAt: null };
  mocks.findMany.mockImplementation(async () => (snapshot.alertSentAt ? [] : [{ id: "marker-1", bookingId: "booking-1", snapshot: { ...snapshot } }]));
  // The database's own rule: the write lands only on the marker exactly as the sender last saw it.
  mocks.updateMany.mockImplementation(async ({ where, data }) => {
    if (JSON.stringify(where.snapshot.equals) !== JSON.stringify(snapshot)) return { count: 0 };
    snapshot = data.snapshot;
    return { count: 1 };
  });
  mocks.booking.mockResolvedValue({ checkIn: CHECK_IN, checkOut: CHECK_OUT, member: { firstName: "Pat", lastName: "Tester" }, organisation: null });
  mocks.send.mockResolvedValue("sent");
});

describe("the late-cash notice (ALP-1131)", () => {
  it.each([
    ["the first notice: above the receipts", { invoiceCashCents: 15_000, receiptCents: 10_000, toldOfCents: null }, 5_000],
    ["a second one: above what the first named", { invoiceCashCents: 17_000, receiptCents: 10_000, toldOfCents: 15_000 }, 2_000],
    ["receipts that hold more than the first named: still all that is new since it", { invoiceCashCents: 35_000, receiptCents: 30_000, toldOfCents: 20_000 }, 15_000],
    ["a marker written before the told total was kept", { invoiceCashCents: 15_000, receiptCents: 10_000 }, 5_000],
  ])("MUTATION: asks for the new money only, %s", (_name, figures, expected) => {
    expect(lateCashNewMoneyCents(figures)).toBe(expected);
  });

  it("goes to the officers with the booking, its owner, the invoice and the figures, and is recorded sent", async () => {
    snapshot = { ...snapshot, toldOfCents: 35_000, justRecordedCents: 2_000, otherInvoice: true, sharedInvoice: true, refundedByNoteCents: 1_000 };
    await expect(sendOwed()).resolves.toBe(1);
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
      {
        memberName: "Pat Tester", checkIn: CHECK_IN, checkOut: CHECK_OUT, bookingId: "booking-1",
        invoiceCashCents: 40_000, receiptCents: 30_000, toldOfCents: 35_000, justRecordedCents: 2_000, newMoneyCents: 5_000, otherInvoice: true, sharedInvoice: true, closedTask: null, refundedByNoteCents: 1_000,
        xeroInvoiceNumber: "INV-1", xeroInvoiceUrl: expect.stringContaining("invoice-1"),
      },
      CLUB_FORMAT_TEST,
    );
    expect(snapshot.alertSentAt).toEqual(expect.any(String));
    await expect(sendOwed()).resolves.toBe(0);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("MUTATION: a marker written before those figures were kept still goes out, as a first notice", async () => {
    snapshot = { kind: IB_LATE_CASH_UNPROVED_EVENT_KIND, paymentId: "payment-1", invoiceId: "invoice-1", invoiceNumber: null, invoiceCashCents: 40_000, receiptCents: 30_000, alertClaimedAt: null, alertSentAt: null };
    await expect(sendOwed()).resolves.toBe(1);
    expect(mocks.send.mock.calls[0][0]).toMatchObject({ toldOfCents: null, justRecordedCents: 0, newMoneyCents: 10_000, otherInvoice: false, sharedInvoice: false, closedTask: null, xeroInvoiceNumber: null });
    expect(snapshot.alertSentAt).toEqual(expect.any(String));
  });

  it("MUTATION: one about closed tasks asks for the money that rests on them, whatever the receipts or an earlier notice say (ALP-1136)", async () => {
    snapshot = { ...snapshot, toldOfCents: 40_000, closedTask: { taskIds: ["task-1", "task-2"], taskCents: 18_000, restingCents: 15_000, raisedCents: 2_000, toldPaymentGone: true, listedIds: ["payment-a"] } };
    await expect(sendOwed()).resolves.toBe(1);
    expect(mocks.send.mock.calls[0][0]).toMatchObject({ newMoneyCents: 15_000, toldOfCents: 40_000, closedTask: { count: 2, cents: 18_000, raisedCents: 2_000, toldPaymentGone: true } });
  });

  it("MUTATION: one beside a refund only its Xero note records asks for what was left off, less what was asked before (ALP-1245)", async () => {
    snapshot = { ...snapshot, noteRefund: { reason: "above-cash", cents: 10_000, askedCents: 5_000, raisedCents: 3_000 } };
    await expect(sendOwed()).resolves.toBe(1);
    expect(mocks.send.mock.calls[0][0]).toMatchObject({ newMoneyCents: 5_000, noteRefund: { reason: "above-cash", raisedCents: 3_000 }, closedTask: null });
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
    ["it reached nobody", () => mocks.send.mockResolvedValueOnce("undelivered")],
    ["the booking cannot be read", () => mocks.booking.mockRejectedValueOnce(new Error("db down"))],
  ])("MUTATION: still owed when %s, and the first sender after its claim ages out sends it", async (_name, fail) => {
    fail();
    await expect(sendOwed()).resolves.toBe(0);
    expect(snapshot).toMatchObject({ alertClaimedAt: expect.any(String), alertSentAt: null, alertUndeliveredCount: 1 });
    expect(mocks.loggerError).toHaveBeenCalled();
    snapshot = { ...snapshot, alertClaimedAt: minutesAgo(11) };
    await expect(sendOwed()).resolves.toBe(1);
    expect(snapshot.alertSentAt).toEqual(expect.any(String));
  });

  it("MUTATION: a copy the email retry cron holds is that job's to send, so the notice is recorded sent", async () => {
    mocks.send.mockResolvedValue("queued-for-retry");
    await expect(sendOwed()).resolves.toBe(1);
    expect(snapshot.alertSentAt).toEqual(expect.any(String));
  });

  it("MUTATION: after three sends that reached nobody no more are tried, and the marker keeps the count Stuck states reads", async () => {
    mocks.send.mockResolvedValue("undelivered");
    for (let run = 0; run < CASH_SETTLEMENT_ALERT_MAX_UNDELIVERED + 2; run += 1) {
      await expect(sendOwed()).resolves.toBe(0);
      snapshot = { ...snapshot, alertClaimedAt: minutesAgo(11) };
    }
    expect(mocks.send).toHaveBeenCalledTimes(3);
    expect(snapshot).toMatchObject({ alertSentAt: null, alertUndeliveredCount: 3 });
  });

  it("MUTATION: a burst of deliveries while mail is down uses one try, so the notice still goes out once mail is back", async () => {
    mocks.send.mockResolvedValueOnce("undelivered").mockResolvedValueOnce("undelivered").mockResolvedValueOnce("undelivered");
    for (let delivery = 0; delivery < CASH_SETTLEMENT_ALERT_MAX_UNDELIVERED; delivery += 1) await expect(sendOwed()).resolves.toBe(0);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    mocks.send.mockReset().mockResolvedValue("sent");
    snapshot = { ...snapshot, alertClaimedAt: minutesAgo(11) };
    await expect(sendOwed()).resolves.toBe(1);
  });

  it("reads only its own kind of marker, still owed, on that payment", async () => {
    await sendOwed();
    expect(mocks.findMany.mock.calls[0][0].where).toMatchObject({ type: "CANCELLED", snapshot: { path: ["kind"], equals: IB_LATE_CASH_UNPROVED_EVENT_KIND } });
    expect(JSON.stringify(mocks.findMany.mock.calls[0][0].where)).toContain("payment-1");
  });
});
