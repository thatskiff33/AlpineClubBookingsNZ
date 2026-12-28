/**
 * ALP-1223 (`INV-PAY-188`): the reading a close as "The money never arrived" stores,
 * finished later by a run no officer is waiting on. Xero's answer did not give the
 * invoice's cash in full, so nothing was decided and nothing reads it again: the
 * finance admins are told once for each event. Never when the officer was told
 * already, and never for a reading in full.
 *
 * The inbound cron's own pass and the door run here for real, over in-memory rows.
 * The job that finishes the event, and the officer's answer around it, are proved on
 * PostgreSQL in `late-cash-never-arrived.realdb.test.ts`.
 */
import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { matchesWhere } from "./support/prisma-where";

type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({
  events: [] as Record<string, unknown>[],
  operations: [] as Record<string, unknown>[],
  cooldowns: new Map<string, Record<string, unknown>>(),
}));
const mocks = vi.hoisted(() => ({ send: vi.fn(), processStored: vi.fn(), paymentFind: vi.fn(), cooldownCreate: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    bookingEvent: { findMany: async () => [] },
    payment: { findUnique: mocks.paymentFind },
    xeroInboundEvent: {
      findMany: async ({ where }: { where: Row }) => db.events.filter((row) => matchesWhere(row, where)),
      findUnique: async ({ where }: { where: { id: string } }) => db.events.find((row) => row.id === where.id) ?? null,
    },
    xeroSyncOperation: {
      findFirst: async ({ where }: { where: Row }) => db.operations.filter((row) => matchesWhere(row, where)).at(-1) ?? null,
    },
    alertCooldown: {
      findMany: async ({ where }: { where: Row }) => [...db.cooldowns.values()].filter((row) => matchesWhere(row, where)),
      create: mocks.cooldownCreate,
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const rows = [...db.cooldowns.values()].filter((row) => matchesWhere(row, where));
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      },
      deleteMany: async ({ where }: { where: Row }) => {
        const rows = [...db.cooldowns.values()].filter((row) => matchesWhere(row, where));
        for (const row of rows) db.cooldowns.delete(row.key as string);
        return { count: rows.length };
      },
    },
  },
}));
vi.mock("@/lib/logger", () => ({ default: { warn: mocks.warn, error: mocks.error, info: vi.fn() } }));
vi.mock("@/lib/email", () => ({ sendAdminXeroSyncErrorAlert: mocks.send }));
vi.mock("@/lib/xero-inbound/event-processing", () => ({ processStoredXeroInboundEvents: mocks.processStored }));
vi.mock("@/lib/xero-inbound/kept-settle-floor-alert", () => ({ sendOwedKeptFloorAlerts: async () => 0 }));
vi.mock("@/lib/xero-inbound/late-cash-notice", () => ({ sendOwedLateCashNotices: async () => 0 }));

import { NEVER_ARRIVED_REREAD_SOURCE, neverArrivedRereadToldKey, rereadInvoiceOfNeverArrivedTask } from "@/lib/late-cash-reread";
import { retryCashSettlementAlerts } from "@/lib/xero-inbound/cash-settlement-alert-retry";

const NOW = new Date("2026-07-01T00:00:00Z");
const MINUTE = 60_000;
const DAY = 86_400_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const QUEUED = { taskId: "task-1", eventId: "event-1" };
const DELIVERED = { deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0, failedBeforeLogged: 0 };
const NOBODY = { ...DELIVERED, recipients: 0, sent: 0 };

/** The stored reading of one close, as the inbound job leaves it once finished. */
function finishedEvent(overrides: Row = {}): Row {
  const id = (overrides.id as string) ?? "event-1";
  return {
    id, source: NEVER_ARRIVED_REREAD_SOURCE, status: "PROCESSED", correlationKey: `key-${id}`, resourceId: "xero-invoice-1",
    payload: { manualRefundTaskId: "task-1", paymentId: "payment-1" }, processedAt: ago(20 * MINUTE), ...overrides,
  };
}

/** What the settle answered, on the event's operation row. */
function answered(internetBankingPaymentSync: Row, overrides: Row = {}): Row {
  return {
    direction: "INBOUND", operationType: "WEBHOOK_RECONCILE", status: "SUCCEEDED", correlationKey: "key-event-1",
    responsePayload: { invoiceNumber: "INV-0042", internetBankingPaymentSync }, ...overrides,
  };
}
const IN_PART = { invoiceCashIncomplete: true };
const IN_FULL = { invoiceCashIncomplete: false };
const cron = () => retryCashSettlementAlerts(CLUB_FORMAT_TEST);

beforeEach(() => {
  vi.resetAllMocks();
  vi.setSystemTime(NOW);
  db.events = [finishedEvent()];
  db.operations = [answered(IN_PART)];
  db.cooldowns.clear();
  mocks.send.mockResolvedValue(DELIVERED);
  mocks.paymentFind.mockResolvedValue({ bookingId: "booking-1" });
  mocks.cooldownCreate.mockImplementation(async ({ data }: { data: Row }) => {
    if (db.cooldowns.has(data.key as string)) throw new Prisma.PrismaClientKnownRequestError("duplicate", { code: "P2002", clientVersion: "test" });
    db.cooldowns.set(data.key as string, { awaitingSendSince: null, ...data });
  });
});

describe("a stored reading a later run finished", () => {
  it("MUTATION: read only in part: the finance admins are told once to check the invoice and sync the booking", async () => {
    await expect(cron()).resolves.toBe(1);
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith({
      errorType: "LATE_TRANSFER_INVOICE_READ_IN_PART",
      operation: expect.stringContaining("INV-0042"),
      errorMessage: expect.stringMatching(/Check the invoice in Xero, then open the booking \(https?:\S+\/bookings\/booking-1\) and choose "Sync from Xero now"\./),
      timestamp: ago(20 * MINUTE),
    });
    await expect(cron()).resolves.toBe(0);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    // The next run finds it told before reading anything about it.
    expect(mocks.paymentFind).toHaveBeenCalledExactlyOnceWith({ where: { id: "payment-1" }, select: { bookingId: true } });
  });

  it.each<[string, Row[]]>([
    ["read in full", [answered(IN_FULL)]],
    ["an older server's answer, without the field", [answered({ matchedInternetBankingPayments: 1 })]],
    ["an answer with no bank transfer settle in it", [answered({}, { responsePayload: { handled: false } })]],
    ["read in part, then in full by an officer's Replay", [answered(IN_PART), answered(IN_FULL)]],
  ])("MUTATION: %s: nobody is told", async (_name, operations) => {
    db.operations = operations;
    await expect(cron()).resolves.toBe(0);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(db.cooldowns.size).toBe(0);
  });

  it.each<[string, Row[]]>([
    ["no stored answer", []],
    ["only a failed attempt's", [answered(IN_FULL, { status: "FAILED" })]],
  ])("MUTATION: finished with %s, so never read: the alert goes, by the invoice's Xero id", async (_name, operations) => {
    db.operations = operations;
    await expect(cron()).resolves.toBe(1);
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ errorMessage: expect.stringMatching(/check of invoice xero-invoice-1 did not get all the money/) }));
  });

  it.each<[string, Row]>([
    ["another source's event", { source: "webhook" }],
    ["one still to be read", { status: "FAILED", processedAt: null }],
    ["one taken again by an officer's Replay", { status: "PROCESSING" }],
    ["one finished ten minutes ago, still the door's", { processedAt: ago(10 * MINUTE) }],
    ["one finished more than a week ago", { processedAt: ago(7 * DAY + 1) }],
  ])("MUTATION: %s is left alone", async (_name, overrides) => {
    db.events = [finishedEvent(overrides)];
    await cron();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it.each([["just past ten minutes", 10 * MINUTE + 1], ["a week", 7 * DAY]])("MUTATION: one finished %s ago is told", async (_name, age) => {
    db.events = [finishedEvent({ processedAt: ago(age) })];
    await cron();
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("MUTATION: two cron runs at once send one alert", async () => {
    const [first, second] = await Promise.all([cron(), cron()]);
    expect(first + second).toBe(1);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("MUTATION: two closes' readings are two events, each told of on its own", async () => {
    db.events = [finishedEvent(), finishedEvent({ id: "event-2" })];
    db.operations = [answered(IN_PART), answered(IN_PART, { correlationKey: "key-event-2" })];
    await expect(cron()).resolves.toBe(2);
    await cron();
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });

  it("MUTATION: a send that fails is tried again by the next run", async () => {
    mocks.send.mockRejectedValueOnce(new Error("mail unavailable"));
    await expect(cron()).resolves.toBe(0);
    await expect(cron()).resolves.toBe(1);
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });

  it("MUTATION: one reading that cannot be looked up is logged, the next is still told of, and the next run tells of the first", async () => {
    db.events = [finishedEvent({ payload: { paymentId: "payment-broken" } }), finishedEvent({ id: "event-2" })];
    db.operations = [answered(IN_PART), answered(IN_PART, { correlationKey: "key-event-2" })];
    mocks.paymentFind.mockRejectedValueOnce(new Error("connection dropped"));
    await expect(cron()).resolves.toBe(1);
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ inboundEventId: "event-1" }), expect.any(String));
    expect([...db.cooldowns.keys()]).toEqual([neverArrivedRereadToldKey("event-2")]);
    await expect(cron()).resolves.toBe(1);
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });

  it("nobody can receive it: tried again a day later, not every run", async () => {
    mocks.send.mockResolvedValueOnce(NOBODY);
    await cron();
    await cron();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date(NOW.getTime() + DAY + 1));
    await expect(cron()).resolves.toBe(1);
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });

  it.each<[string, unknown, unknown]>([
    ["the payment is gone", { paymentId: "payment-1" }, null],
    ["the event names no payment", {}, { bookingId: "booking-1" }],
  ])("%s, and Xero gave no invoice number: still told, by the invoice's Xero id", async (_name, payload, payment) => {
    db.events = [finishedEvent({ payload })];
    db.operations = [answered({}, { responsePayload: { invoiceNumber: null, internetBankingPaymentSync: IN_PART } })];
    mocks.paymentFind.mockResolvedValue(payment);
    await cron();
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ errorMessage: expect.stringMatching(/check of invoice xero-invoice-1 did .* open the booking it is for and choose/) }));
  });
});

describe("the door that closed the task, before the cron looks", () => {
  /** The door's run and answer, then a cron run once the event is no longer the door's. */
  async function doorThenCron(): Promise<string> {
    const said = await rereadInvoiceOfNeverArrivedTask(QUEUED);
    await cron();
    return said;
  }

  it("MUTATION: it told the officer to sync: no alert goes", async () => {
    await expect(doorThenCron()).resolves.toBe("not-read");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("MUTATION: it told the officer the app will try again, and the job then read it in part: the alert goes", async () => {
    db.events = [finishedEvent({ status: "FAILED", processedAt: null })];
    await expect(doorThenCron()).resolves.toBe("retrying");
    expect(mocks.send).not.toHaveBeenCalled();
    db.events = [finishedEvent()];
    await cron();
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("MUTATION: it failed although the event was finished, so it promised a retry: the alert goes", async () => {
    mocks.processStored.mockRejectedValue(new Error("connection dropped"));
    await expect(doorThenCron()).resolves.toBe("retrying");
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("MUTATION: read in full: nothing is recorded, and no alert goes", async () => {
    db.operations = [answered(IN_FULL)];
    await expect(doorThenCron()).resolves.toBe("read");
    expect(db.cooldowns.size).toBe(0);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("MUTATION: what it told the officer could not be recorded: the officer's answer stands, it is logged, and the alert goes as well", async () => {
    mocks.cooldownCreate.mockRejectedValueOnce(new Error("connection dropped"));
    await expect(doorThenCron()).resolves.toBe("not-read");
    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskId: "task-1", eventId: "event-1" }), expect.any(String));
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });
});
