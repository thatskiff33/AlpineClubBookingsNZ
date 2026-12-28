import { beforeEach, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { matchesWhere } from "./support/prisma-where";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import {
  IB_SETTLEMENT_FIGURE_CHECK_EVENT_KIND,
  IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON,
  IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON,
  type IbSettlementFigureCheckEventSnapshot,
} from "@/lib/manual-settlement-reversal-event";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn(), count: vi.fn(),
  cooldownUpdate: vi.fn(), cooldownCreate: vi.fn(), send: vi.fn(), recheck: vi.fn(), readings: vi.fn(), answer: vi.fn(), inboundCycle: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {
  bookingEvent: { findMany: mocks.findMany, findUnique: mocks.findUnique, update: mocks.update, updateMany: mocks.updateMany, count: mocks.count },
  alertCooldown: { updateMany: mocks.cooldownUpdate, create: mocks.cooldownCreate, findMany: async () => [] },
  xeroInboundEvent: { findMany: mocks.readings }, // ALP-1223's readings: `late-cash-reread-alert.test.ts`
  xeroSyncOperation: { findFirst: mocks.answer },
} }));
// The recheck itself is proven in `uncounted-note-excess.test.ts` and against real PostgreSQL; here, what the sender does with it.
vi.mock("@/lib/xero-inbound/uncounted-note-excess", () => ({ recheckUncountedNoteExcess: mocks.recheck }));
vi.mock("@/lib/email", () => ({ sendAdminBankTransferSettlementFigureAlert: mocks.send }));
vi.mock("@/lib/logger", () => ({ default: { warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/club-format-server", () => ({ clubFormatValues: async () => CLUB_FORMAT_TEST }));
vi.mock("@/lib/xero-hardening", () => ({}));
vi.mock("@/lib/xero-operation-outbox", () => ({}));
vi.mock("@/lib/xero-operation-queue", () => ({}));
vi.mock("@/lib/xero-inbound-reconciliation", () => ({}));
vi.mock("@/lib/xero-membership-sync", () => ({}));
// #4432: the inbound cycle now runs under a database run claim, proven against
// real PostgreSQL in `xero-inbound-run-claim.realdb.test.ts`; here it passes through.
vi.mock("@/lib/cron-run-claim", () => ({
  withCronRunClaim: vi.fn(async (_name: string, work: (assertOwned: () => Promise<void>) => Promise<unknown>) => ({ claimed: true, result: await work(async () => {}) })),
}));
import { raiseCashSettlementAlert } from "@/lib/xero-inbound/settle-from-cash-notice";
import { countExhaustedCashSettlementAlerts, listExhaustedCashSettlementAlerts, retryCashSettlementAlerts } from "@/lib/xero-inbound/cash-settlement-alert-retry";
import { runXeroCronTaskList } from "@/lib/xero-cron-runner";

const booking = {
  checkIn: new Date("2026-07-10T00:00:00Z"), checkOut: new Date("2026-07-12T00:00:00Z"),
  member: { firstName: "Test", lastName: "Member" }, organisation: null,
};
let snapshot: IbSettlementFigureCheckEventSnapshot;
let cooldown: { key: string; lastAlertedAt: Date } | null;
const row = () => ({ id: "marker", bookingId: "booking", snapshot: { ...snapshot }, booking });
const delivery = () => raiseCashSettlementAlert({
  marker: { id: "marker", snapshot: { ...snapshot } }, payment: { id: "payment", bookingId: "booking", booking },
  memberName: "Test Member", invoiceId: "invoice", format: CLUB_FORMAT_TEST,
});
const cron = () => runXeroCronTaskList(["inbound"], {
  isModuleEnabled: async () => true, isConnected: async () => true, recordCronRun: vi.fn(),
  tasks: { runXeroInboundReconciliationCycle: mocks.inboundCycle },
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.setSystemTime(new Date("2026-07-01T00:00:00Z"));
  snapshot = {
    kind: IB_SETTLEMENT_FIGURE_CHECK_EVENT_KIND, invoiceId: "invoice", invoiceNumber: "INV-TEST",
    refusal: "folded-refund", recordedCents: 10000, cashCents: 12000, cashComplete: true,
    owedCents: null, hasSupplementaryInvoice: false, alertSentAt: null,
  };
  cooldown = null;
  mocks.findMany.mockImplementation(async () => [row()]);
  mocks.findUnique.mockImplementation(async () => ({ snapshot: { ...snapshot } }));
  mocks.update.mockImplementation(async ({ data }) => { snapshot = data.snapshot; return {}; });
  mocks.cooldownUpdate.mockImplementation(async ({ where, data }) => {
    if (!cooldown || !matchesWhere(cooldown, where)) return { count: 0 };
    cooldown = { ...cooldown, ...data };
    return { count: 1 };
  });
  mocks.cooldownCreate.mockImplementation(async ({ data }) => {
    if (cooldown) throw new Prisma.PrismaClientKnownRequestError("duplicate", { code: "P2002", clientVersion: "test" });
    cooldown = { ...data };
    return cooldown;
  });
  mocks.updateMany.mockImplementation(async ({ where, data }) => {
    if (JSON.stringify(where.snapshot.equals) !== JSON.stringify(snapshot)) return { count: 0 };
    snapshot = data.snapshot;
    return { count: 1 };
  });
  mocks.send.mockResolvedValue("sent");
  mocks.readings.mockResolvedValue([]);
  mocks.inboundCycle.mockResolvedValue({});
  mocks.recheck.mockImplementation(async (marker) => marker.snapshot);
});

it("the existing inbound cron retries a failed delivery without another invoice delivery", async () => {
  mocks.send.mockRejectedValueOnce(new Error("mail unavailable"));
  await delivery();
  expect(snapshot).toMatchObject({ alertSentAt: null, alertUndeliveredCount: 1 });
  vi.setSystemTime(new Date("2026-07-01T00:11:00Z"));
  await cron();
  expect(mocks.send).toHaveBeenCalledTimes(2);
  expect(snapshot.alertSentAt).toBe("2026-07-01T00:11:00.000Z");
  await cron();
  expect(mocks.send).toHaveBeenCalledTimes(2);
});

it.each<[string, () => void]>([
  ["the finished readings cannot be listed", () => mocks.readings.mockRejectedValue(new Error("connection dropped"))],
  ["one reading's answer cannot be read", () => {
    mocks.readings.mockResolvedValue([{ id: "event-1", correlationKey: "key-1", resourceId: "invoice-1", payload: {}, processedAt: new Date("2026-06-30T23:00:00Z") }]);
    mocks.answer.mockRejectedValue(new Error("connection dropped"));
  }],
])("MUTATION (ALP-1223): %s: the settlement-figure alert still goes, before that pass, and the inbound cycle still runs", async (_name, breakPass) => {
  breakPass();
  await cron();
  expect(mocks.send).toHaveBeenCalledTimes(1);
  expect(snapshot.alertSentAt).not.toBeNull();
  expect(mocks.send.mock.invocationCallOrder[0]).toBeLessThan(mocks.readings.mock.invocationCallOrder[0]!);
  expect(mocks.inboundCycle).toHaveBeenCalledTimes(1);
});

it("selects only unsent settlement markers older than the in-flight window", async () => {
  // Query-boundary contract: the database returns no rows for a recent marker.
  mocks.findMany.mockResolvedValue([]);
  await retryCashSettlementAlerts(CLUB_FORMAT_TEST);
  expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
    type: "CANCELLED",
    reason: { not: IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON },
    snapshot: { path: ["kind"], equals: IB_SETTLEMENT_FIGURE_CHECK_EVENT_KIND },
    AND: [{ snapshot: { path: ["alertSentAt"], equals: Prisma.JsonNull } }],
    createdAt: { lt: new Date("2026-06-30T23:50:00Z") },
  } }));
  expect(mocks.send).not.toHaveBeenCalled();
});

/** #5561 (`INV-PAY-180`): what a credit note that stopped counting leaves, as its writer records it. */
const uncountedNoteSnapshot = (invoiceId: string | null): IbSettlementFigureCheckEventSnapshot => ({
  ...snapshot, invoiceId, refusal: null, recordedCents: 30000, cashCents: null, cashComplete: false, owedCents: 20000,
  uncountedNote: { creditNoteId: "cn-1", stoppedCents: 10000, excessCents: 10000, withEarlierAlertsCents: null },
});

it.each([["invoice"], [null]])("MUTATION (#5561): the sweep is what sends an uncounted note's marker, once, naming its excess (invoice %s)", async (invoiceId) => {
  snapshot = uncountedNoteSnapshot(invoiceId);
  await cron();
  await cron();
  expect(mocks.send).toHaveBeenCalledTimes(1);
  expect(mocks.send.mock.calls[0]?.[0]).toMatchObject({
    keptReason: null, owed: null, recordedCents: 30000, cashCents: null, owedCents: 20000, uncountedExcessCents: 10000, uncountedWithEarlierAlertsCents: null, uncountedKeptAboveCents: null,
    xeroInvoiceUrl: invoiceId ? expect.stringContaining(invoiceId) : null,
  });
  expect(snapshot.alertSentAt).toBe("2026-07-01T00:00:00.000Z");
});

it("MUTATION (#5561): a marker the recheck closed sends nothing and records nothing sent", async () => {
  snapshot = uncountedNoteSnapshot("invoice");
  mocks.recheck.mockResolvedValue(null);
  await cron();
  expect(mocks.recheck).toHaveBeenCalledWith({ id: "marker", bookingId: "booking", snapshot });
  expect(mocks.send).not.toHaveBeenCalled();
  expect(mocks.update).not.toHaveBeenCalled();
  expect(snapshot.alertSentAt).toBeNull();
});

it("MUTATION (#5561): a marker another run closed is not rechecked or sent", async () => {
  snapshot = uncountedNoteSnapshot("invoice");
  mocks.findUnique.mockImplementation(async () => ({ snapshot: { ...snapshot }, reason: IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON }));
  await cron();
  expect(mocks.findUnique).toHaveBeenCalledWith(expect.objectContaining({ select: { snapshot: true, reason: true } }));
  expect(mocks.recheck).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
});

it("MUTATION (#5561): sends and records the rechecked figures, and a failed send keeps the ones recorded for the next recheck", async () => {
  snapshot = uncountedNoteSnapshot("invoice");
  mocks.recheck.mockImplementation(async (marker) => ({ ...marker.snapshot, uncountedNote: { ...marker.snapshot.uncountedNote, excessCents: 6000 } }));
  mocks.send.mockRejectedValueOnce(new Error("mail unavailable"));
  await cron();
  expect(snapshot).toMatchObject({ alertSentAt: null, alertUndeliveredCount: 1, uncountedNote: { excessCents: 10000 } });
  vi.setSystemTime(new Date("2026-07-01T00:11:00Z"));
  await cron();
  expect(mocks.send.mock.lastCall?.[0]).toMatchObject({ uncountedExcessCents: 6000 });
  expect(snapshot).toMatchObject({ alertSentAt: "2026-07-01T00:11:00.000Z", uncountedNote: { excessCents: 6000 } });
  // A cancel that closed it while this send was under way must not leave "No email was sent" on a sent alert.
  expect(mocks.update).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ amountCents: 6000, reason: IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON }) }));
});

it("MUTATION (#5561): the total an earlier alert may share reaches the email", async () => {
  const shared = uncountedNoteSnapshot("invoice");
  snapshot = { ...shared, uncountedNote: { ...shared.uncountedNote!, withEarlierAlertsCents: 12000 } } as IbSettlementFigureCheckEventSnapshot;
  await cron();
  expect(mocks.send.mock.calls[0]?.[0]).toMatchObject({ uncountedExcessCents: 10000, uncountedWithEarlierAlertsCents: 12000 });
});

it("MUTATION (#5561): all the cancel kept above the price reaches the email of an ask it wrote, and a settle's own marker has none", async () => {
  const live = uncountedNoteSnapshot("invoice");
  const settles = snapshot;
  snapshot = { ...live, uncountedNote: { ...live.uncountedNote!, keptAboveCents: 15000 } } as IbSettlementFigureCheckEventSnapshot;
  await cron();
  expect(mocks.send.mock.calls[0]?.[0]).toMatchObject({ uncountedExcessCents: 10000, uncountedKeptAboveCents: 15000 });
  snapshot = settles;
  // Past the cooldown the first send took on the marker's id.
  vi.setSystemTime(new Date("2026-07-01T00:11:00Z"));
  await cron();
  expect(mocks.send.mock.lastCall?.[0]).toMatchObject({ uncountedExcessCents: null, uncountedKeptAboveCents: null });
});

it("MUTATION (#5561): a settle's own marker is never rechecked, nor its recorded amount rewritten", async () => {
  await cron();
  expect(mocks.recheck).not.toHaveBeenCalled();
  expect(mocks.send).toHaveBeenCalledTimes(1);
  expect(mocks.update.mock.calls[0]?.[0].data).not.toHaveProperty("amountCents");
  expect(mocks.update.mock.calls[0]?.[0].data).not.toHaveProperty("reason");
});

it("MUTATION (#5561): a settle's own marker that names no invoice is still never sent", async () => {
  snapshot = { ...snapshot, invoiceId: null };
  await cron();
  expect(mocks.send).not.toHaveBeenCalled();
  expect(snapshot.alertSentAt).toBeNull();
});

it("the real cooldown claim permits one send when a sweep races a delivery", async () => {
  await Promise.all([retryCashSettlementAlerts(CLUB_FORMAT_TEST), delivery()]);
  expect(mocks.send).toHaveBeenCalledTimes(1);
  expect(snapshot.alertSentAt).not.toBeNull();
});

it("stops both delivery and sweep retries at three failures and counts the durable escalation", async () => {
  mocks.send.mockRejectedValue(new Error("mail unavailable"));
  for (const time of ["00:00", "00:11", "00:22", "00:33"]) {
    vi.setSystemTime(new Date(`2026-07-01T${time}:00Z`));
    await cron();
  }
  await delivery();
  expect(mocks.send).toHaveBeenCalledTimes(3);
  expect(snapshot).toMatchObject({ alertSentAt: null, alertUndeliveredCount: 3 });
  mocks.count.mockResolvedValue(1);
  expect(await countExhaustedCashSettlementAlerts()).toBe(1);
  expect(mocks.count).toHaveBeenCalledWith({ where: expect.objectContaining({
    reason: { not: IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON },
    AND: [
      { snapshot: { path: ["alertSentAt"], equals: Prisma.JsonNull } },
      { snapshot: { path: ["alertUndeliveredCount"], gte: 3 } },
    ],
  }) });
});

it("#4959: names the exhausted alerts' bookings with the very where the count reads", async () => {
  mocks.count.mockResolvedValue(1);
  mocks.findMany.mockResolvedValue([]);
  await countExhaustedCashSettlementAlerts();
  await listExhaustedCashSettlementAlerts(50);
  const [listArgs] = mocks.findMany.mock.calls[0] as [{ where: unknown; take: number; select: { booking: unknown } }];
  expect(listArgs.where).toEqual(mocks.count.mock.calls[0]?.[0].where);
  expect(listArgs).toMatchObject({ take: 50, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  // The figures stay Xero's: the row reads the booking, never the snapshot.
  expect(Object.keys(listArgs.select).sort()).toEqual(["booking", "createdAt", "id"]);
});

it("re-reads after claiming, so a stale delivery cannot re-send a recorded alert", async () => {
  snapshot.alertSentAt = "2026-06-30T23:00:00Z";
  // Present the sender with a snapshot taken before the other sender finished.
  await raiseCashSettlementAlert({
    marker: { id: "marker", snapshot: { ...snapshot, alertSentAt: null } },
    payment: { bookingId: "booking", booking }, memberName: "Test Member", invoiceId: "invoice", format: CLUB_FORMAT_TEST,
  });
  expect(mocks.send).not.toHaveBeenCalled();
});


it("retries committed alerts while Xero is disconnected and records that work as SUCCESS", async () => {
  const recordCronRun = vi.fn();
  await runXeroCronTaskList(["inbound"], {
    isModuleEnabled: async () => true, isConnected: async () => false, recordCronRun,
  });
  expect(mocks.send).toHaveBeenCalledTimes(1);
  expect(snapshot.alertSentAt).not.toBeNull();
  expect(recordCronRun).toHaveBeenCalledWith(expect.objectContaining({
    jobName: "xero-inbound-reconcile", status: "SUCCESS",
  }));
});

it("retries a resolved but undelivered send instead of marking it sent", async () => {
  mocks.send.mockResolvedValueOnce("undelivered");
  await delivery();
  expect(snapshot).toMatchObject({ alertSentAt: null, alertUndeliveredCount: 1 });
  vi.setSystemTime(new Date("2026-07-01T00:11:00Z"));
  await cron();
  expect(snapshot.alertSentAt).not.toBeNull();
});

it("a failed sender that outlives its cooldown cannot erase a newer sent stamp", async () => {
  let failFirst!: (error: Error) => void;
  let started!: () => void;
  const sending = new Promise<void>((resolve) => { started = resolve; });
  mocks.send.mockImplementationOnce(() => {
    started();
    return new Promise((_, reject) => { failFirst = reject; });
  });
  const first = delivery();
  await sending;
  vi.setSystemTime(new Date("2026-07-01T00:11:00Z"));
  await cron();
  failFirst(new Error("late failure"));
  await first;
  expect(snapshot.alertSentAt).toBe("2026-07-01T00:11:00.000Z");
  expect(snapshot.alertUndeliveredCount).toBeUndefined();
});
