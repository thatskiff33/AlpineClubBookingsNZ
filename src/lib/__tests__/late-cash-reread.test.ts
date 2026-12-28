/**
 * The reading of a late bank transfer's invoice after its task is closed as never
 * arrived (ALP-1136, `INV-PAY-188`): stored with the close, then run. What the
 * reading raises, and that a stored one survives a restart, is proved on
 * PostgreSQL in `late-cash-never-arrived.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ paymentFind: vi.fn(), eventCreate: vi.fn(), eventFind: vi.fn(), processStored: vi.fn(), readInFull: vi.fn(), claim: vi.fn(), warn: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { xeroInboundEvent: { findUnique: mocks.eventFind } } }));
vi.mock("@/lib/logger", () => ({ default: { warn: mocks.warn } }));
vi.mock("@/lib/xero-inbound/event-processing", () => ({ processStoredXeroInboundEvents: mocks.processStored }));
vi.mock("@/lib/xero-inbound/reconcile-operation", () => ({ inboundInvoiceCashReadInFull: mocks.readInFull }));
vi.mock("@/lib/alert-cooldown", () => ({ ALERT_ONCE_EVER_WINDOW_MS: 1, claimAlertCooldown: mocks.claim }));

import { NEVER_ARRIVED_REREAD_SOURCE, neverArrivedRereadToldKey, queueNeverArrivedReread, rereadInvoiceOfNeverArrivedTask } from "@/lib/late-cash-reread";
import { HAND_MADE_DOCUMENT_READ } from "@/lib/xero-hand-made-document";

const TASK = { id: "task-1", paymentId: "payment-1", lateCashXeroPaymentIds: ["xero-1", "xero-2"] };
const tx = { payment: { findUnique: mocks.paymentFind }, xeroInboundEvent: { create: mocks.eventCreate } } as never;
const QUEUED = { taskId: "task-1", eventId: "event-1" };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.paymentFind.mockResolvedValue({ xeroInvoiceId: "invoice-1" });
  mocks.eventCreate.mockResolvedValue({ id: "event-1" });
  mocks.processStored.mockResolvedValue({ found: 1, processed: 1, succeeded: 1, failed: 0, skipped: 0 });
  mocks.eventFind.mockResolvedValue({ status: "PROCESSED", correlationKey: "key-1" });
  mocks.readInFull.mockResolvedValue(true);
});

describe("storing the reading with the close", () => {
  it("MUTATION: stores one invoice event for the payment's own invoice, in the close's transaction, for the inbound job to take", async () => {
    await expect(queueNeverArrivedReread(tx, TASK)).resolves.toEqual(QUEUED);
    expect(mocks.paymentFind).toHaveBeenCalledExactlyOnceWith({ where: { id: "payment-1" }, select: { xeroInvoiceId: true } });
    expect(mocks.eventCreate).toHaveBeenCalledExactlyOnceWith({
      data: {
        source: NEVER_ARRIVED_REREAD_SOURCE,
        eventCategory: "INVOICE",
        eventType: "REREAD",
        resourceId: "invoice-1",
        correlationKey: expect.stringMatching(/^late-transfer-never-arrived:task-1:[0-9a-f-]{36}$/),
        payload: { manualRefundTaskId: "task-1", paymentId: "payment-1" },
      },
      select: { id: true },
    });
    // No status: the column's own default, RECEIVED, is what the inbound job selects.
  });

  it("MUTATION: a second close of the same task stores its own reading, never the first one's key", async () => {
    await queueNeverArrivedReread(tx, TASK);
    await queueNeverArrivedReread(tx, TASK);
    const [first, second] = mocks.eventCreate.mock.calls.map(([args]) => args.data.correlationKey);
    expect(first).not.toBe(second);
  });

  it("MUTATION: never for a task that recorded no payments, whose mistake may still be in Xero and would read as new money", async () => {
    await expect(queueNeverArrivedReread(tx, { ...TASK, lateCashXeroPaymentIds: [] })).resolves.toEqual({ taskId: "task-1", eventId: null });
    expect(mocks.eventCreate).not.toHaveBeenCalled();
  });

  it("MUTATION: stores nothing with no payment, or no invoice in Xero", async () => {
    await expect(queueNeverArrivedReread(tx, { ...TASK, paymentId: null })).resolves.toEqual({ taskId: "task-1", eventId: null });
    mocks.paymentFind.mockResolvedValue({ xeroInvoiceId: null });
    await expect(queueNeverArrivedReread(tx, TASK)).resolves.toEqual({ taskId: "task-1", eventId: null });
    expect(mocks.eventCreate).not.toHaveBeenCalled();
  });
});

describe("running the stored reading after the commit", () => {
  it("MUTATION: runs that event alone, asking Xero only as long as an officer can wait", async () => {
    await expect(rereadInvoiceOfNeverArrivedTask(QUEUED)).resolves.toBe("read");
    expect(mocks.processStored).toHaveBeenCalledExactlyOnceWith({ eventIds: ["event-1"], limit: 1, read: HAND_MADE_DOCUMENT_READ });
    expect(mocks.eventFind).toHaveBeenCalledExactlyOnceWith({ where: { id: "event-1" }, select: { status: true, correlationKey: true } });
    expect(mocks.readInFull).toHaveBeenCalledExactlyOnceWith("key-1");
  });

  it("MUTATION: with nothing stored it reads nothing, and says the app cannot", async () => {
    await expect(rereadInvoiceOfNeverArrivedTask({ taskId: "task-1", eventId: null })).resolves.toBe("not-read");
    expect(mocks.processStored).not.toHaveBeenCalled();
  });

  it.each(["FAILED", "RECEIVED", "PROCESSING"])("MUTATION: an event left %s is still to be read, whatever this run counted", async (status) => {
    mocks.eventFind.mockResolvedValue({ status, correlationKey: "key-1" });
    await expect(rereadInvoiceOfNeverArrivedTask(QUEUED)).resolves.toBe("retrying");
    expect(mocks.readInFull).not.toHaveBeenCalled();
  });

  it.each([["this run", 1], ["the inbound job", 0]])("MUTATION: ALP-1202: finished by %s, but Xero's answer did not give the cash in full: the officer is told to sync, as when it was not read", async (_by, found) => {
    mocks.processStored.mockResolvedValue({ found, processed: found, succeeded: found, failed: 0, skipped: 0 });
    mocks.readInFull.mockResolvedValue(false);
    await expect(rereadInvoiceOfNeverArrivedTask(QUEUED)).resolves.toBe("not-read");
    // ALP-1223: recorded, so the cron's email does not tell it again.
    expect(mocks.claim).toHaveBeenCalledExactlyOnceWith({ key: neverArrivedRereadToldKey("event-1"), windowMs: 1 });
  });

  it.each<[string, () => unknown]>([
    ["read in full", () => undefined],
    ["left for the job", () => mocks.eventFind.mockResolvedValue({ status: "FAILED", correlationKey: "key-1" })],
    ["failed", () => mocks.processStored.mockRejectedValue(new Error("Xero is not connected"))],
  ])("MUTATION: ALP-1223: %s: nobody was told to sync, and nothing says they were", async (_how, arrange) => {
    arrange();
    await rereadInvoiceOfNeverArrivedTask(QUEUED);
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("MUTATION: ALP-1202: finished, but its answer can't be looked up: the officer is told to sync, never that the app will try again", async () => {
    mocks.readInFull.mockRejectedValue(new Error("connection dropped"));
    await expect(rereadInvoiceOfNeverArrivedTask(QUEUED)).resolves.toBe("not-read");
    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskId: "task-1", correlationKey: "key-1" }), expect.any(String));
  });

  it("MUTATION: the inbound job took the event first and finished it: it is read", async () => {
    mocks.processStored.mockResolvedValue({ found: 0, processed: 0, succeeded: 0, failed: 0, skipped: 0 });
    await expect(rereadInvoiceOfNeverArrivedTask(QUEUED)).resolves.toBe("read");
  });

  it("MUTATION: the close stands when the reading cannot run: the failure is logged, never thrown, and the event is left for the job", async () => {
    mocks.processStored.mockRejectedValue(new Error("Xero is not connected"));
    await expect(rereadInvoiceOfNeverArrivedTask(QUEUED)).resolves.toBe("retrying");
    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskId: "task-1", eventId: "event-1" }), expect.any(String));
  });
});
