import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const mocks = vi.hoisted(() => ({
  reportCronError: vi.fn(),
  prisma: {},
  censusBookingLedgerProjection: vi.fn(),
  censusBookingMoneyReconciliation: vi.fn(),
  getClubFormat: vi.fn(),
}));

// Every dependency is injected or stood in for, so no test here reaches a database.
vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/booking-ledger-projection-census-store", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/booking-ledger-projection-census-store")),
  censusBookingLedgerProjection: mocks.censusBookingLedgerProjection,
}));
vi.mock("@/lib/booking-money-reconciliation-store", () => ({
  censusBookingMoneyReconciliation: mocks.censusBookingMoneyReconciliation,
}));
vi.mock("@/lib/club-format-settings", () => ({ getClubFormat: mocks.getClubFormat }));
vi.mock("@/lib/logger", () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/observability-bridge", () => ({ reportCronError: mocks.reportCronError }));

import {
  summarizeBookingLedgerCensus,
  type BookingLedgerCensusReport,
} from "@/lib/booking-ledger-projection-census-report";
import { CENSUS_PAGE_SIZE } from "@/lib/booking-ledger-projection-census-store";
import {
  BOOKING_MONEY_CENSUS_IDS_PER_CLASS,
  bookingMoneyCensusClassAction,
  bookingMoneyCensusClassLine,
  listBookingMoneyCensusFindings,
  parseBookingMoneyCensusSummary,
} from "@/lib/booking-money-census-summary";
import {
  BOOKING_MONEY_RECONCILIATION_REASON_ORDER,
  type BookingMoneyReconciliationSummary,
} from "@/lib/booking-money-reconciliation";
import { requireClubTimeZone } from "@/lib/club-time";
import { HELD_KEY_READ_SIZE, runBookingMoneyCensus, type BookingMoneyCensusDependencies } from "@/lib/cron-booking-money-census";

const ZONE = requireClubTimeZone("Pacific/Auckland");
const NOW = new Date("2026-07-01T00:00:00.000Z");
const DELIVERED = { deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0, failedBeforeLogged: 0 };

/** A census report with nothing wrong, as the real summariser builds it for no bookings. */
function cleanReport(): BookingLedgerCensusReport {
  return summarizeBookingLedgerCensus([], null);
}

/** A report holding one finding of each kind: a disagreement, a coverage gap, an integrity finding and a known class. */
function driftReport(): BookingLedgerCensusReport {
  const report = cleanReport();
  report.population.bookings = 7;
  report.disagreements.push({ bookingId: "bk-captured", identity: "CAPTURED", columnCents: 5000, ledgerCents: 4000, deltaCents: 1000 });
  report.coverage.NO_LINES.push("bk-no-lines");
  report.integrity.findings.push({ bookingId: "bk-drift", lineId: "line-1", kind: "SOURCE_DRIFT", detail: "moved" });
  report.classes.NOTHING_CAPTURED.instances.push({ bookingId: "bk-known", identity: "CAPTURED", cents: 300, acknowledged: false });
  report.unacknowledgedClassInstances = 1;
  report.verdict = "GATE_CLOSED";
  return report;
}

function moneyTotals(unreconciled = 0): BookingMoneyReconciliationSummary {
  const byReason = Object.fromEntries(BOOKING_MONEY_RECONCILIATION_REASON_ORDER.map((reason) => [reason, 0])) as BookingMoneyReconciliationSummary["byReason"];
  byReason.HEADLINE_TOTAL_MISMATCH = unreconciled;
  return { totalBookings: 7, byState: { RECONCILED: 7 - unreconciled, UNRECONCILED: unreconciled }, byReason };
}

type MockedDependencies = {
  [K in keyof BookingMoneyCensusDependencies]: Mock<BookingMoneyCensusDependencies[K]>;
};

function buildDeps(overrides: Partial<MockedDependencies> = {}): MockedDependencies {
  return {
    readZone: vi.fn(async () => ZONE),
    readJournalInactive: vi.fn(async () => null),
    censusLedger: vi.fn(async () => cleanReport()),
    censusMoney: vi.fn(async () => moneyTotals()),
    findHeldKeys: vi.fn(async () => new Set<string>()),
    readClaimState: vi.fn(async () => "none" as const),
    // Like the real helper: claims, runs the send, and keeps the claim when someone was sent it.
    sendOnceEver: vi.fn(async ({ send }) => {
      await send();
      return true;
    }),
    sendAlert: vi.fn(async () => DELIVERED),
    stampSent: vi.fn(async () => undefined),
    // No other instance holds the alert step.
    claimAlertStep: vi.fn(async () => true),
    releaseAlertStep: vi.fn(async () => undefined),
    now: vi.fn(() => NOW),
    ...overrides,
  };
}

/** The drift findings' keys: the known class `NOTHING_CAPTURED` is never emailed, so never stamped. */
const DRIFT_KEYS = [
  "booking-money-census:coverage:NO_LINES:bk-no-lines",
  "booking-money-census:disagreement:CAPTURED:bk-captured",
  "booking-money-census:integrity:SOURCE_DRIFT:bk-drift",
];

beforeEach(() => {
  mocks.reportCronError.mockReset();
});

describe("#4910 runBookingMoneyCensus: the nightly booking money check", () => {
  it("records a clean summary and sends nothing when the records agree", async () => {
    const deps = buildDeps();

    const summary = await runBookingMoneyCensus(deps);

    expect(summary).toMatchObject({
      verdict: "GATE_OPEN",
      findings: 0,
      drift: 0,
      unacknowledgedClassInstances: 0,
      classes: [],
      alert: { newFindings: 0, sent: false, failed: false },
    });
    expect(deps.claimAlertStep).not.toHaveBeenCalled();
    expect(deps.sendOnceEver).not.toHaveBeenCalled();
    expect(deps.sendAlert).not.toHaveBeenCalled();
    expect(deps.stampSent).not.toHaveBeenCalled();
  });

  it("reads the zone and the journal state first, and hands each census what the operator command hands it", async () => {
    const deps = buildDeps({ readJournalInactive: vi.fn(async () => "currency cannot be charged by card") });

    await runBookingMoneyCensus(deps);

    expect(deps.censusLedger).toHaveBeenCalledWith({ journalInactive: "currency cannot be charged by card", pageSize: CENSUS_PAGE_SIZE });
    expect(deps.censusMoney).toHaveBeenCalledWith(ZONE);
    expect(deps.readZone.mock.invocationCallOrder[0]).toBeLessThan(deps.censusLedger.mock.invocationCallOrder[0]);
    expect(deps.readJournalInactive.mock.invocationCallOrder[0]).toBeLessThan(deps.censusLedger.mock.invocationCallOrder[0]);
  });

  it("left to its own reads, runs both censuses on the database with no acknowledgements and the club's journal state", async () => {
    mocks.getClubFormat.mockResolvedValue({ currencyCode: "NZD", locale: "en-NZ", unusableStoredCurrency: "XAU" });
    mocks.censusBookingLedgerProjection.mockResolvedValue(cleanReport());
    mocks.censusBookingMoneyReconciliation.mockResolvedValue(moneyTotals());
    const { readJournalInactive, censusLedger, censusMoney, now, ...injected } = buildDeps();

    const summary = await runBookingMoneyCensus(injected);

    // No `acknowledgements`: the server holds no owner file, so every finding is reported.
    expect(mocks.censusBookingLedgerProjection).toHaveBeenCalledWith(mocks.prisma, {
      journalInactive: expect.stringContaining("XAU"),
      pageSize: CENSUS_PAGE_SIZE,
    });
    expect(mocks.censusBookingMoneyReconciliation).toHaveBeenCalledWith(mocks.prisma, ZONE);
    expect(summary).toMatchObject({ verdict: "GATE_OPEN", findings: 0 });
    for (const unused of [readJournalInactive, censusLedger, censusMoney, now]) expect(unused).not.toHaveBeenCalled();
  });

  it("alerts once for a night's new drift, names it by class and booking, stamps each, and leaves the known class out", async () => {
    const deps = buildDeps({ censusLedger: vi.fn(async () => driftReport()), censusMoney: vi.fn(async () => moneyTotals(2)) });

    const summary = await runBookingMoneyCensus(deps);

    expect(deps.sendOnceEver).toHaveBeenCalledTimes(1);
    expect(deps.sendOnceEver.mock.calls[0][0]).toMatchObject({ key: expect.stringMatching(/^booking-money-census:digest:[0-9a-f]{32}$/) });
    expect(deps.sendAlert).toHaveBeenCalledWith({
      newFindings: 3,
      classes: [
        { class: "disagreement:CAPTURED", group: "disagreement", count: 1, bookingIds: ["bk-captured"] },
        { class: "coverage:NO_LINES", group: "coverage", count: 1, bookingIds: ["bk-no-lines"] },
        { class: "integrity:SOURCE_DRIFT", group: "integrity", count: 1, bookingIds: ["bk-drift"] },
      ],
    });
    expect(deps.stampSent.mock.calls.map(([key]) => key)).toEqual(DRIFT_KEYS);
    expect(summary).toMatchObject({
      verdict: "GATE_CLOSED",
      bookingsChecked: 7,
      findings: 4,
      // The known class awaits the owner; it is not drift.
      drift: 3,
      unacknowledgedClassInstances: 1,
      reconciliation: { totalBookings: 7, reconciled: 5, unreconciled: 2, byReason: { HEADLINE_TOTAL_MISMATCH: 2 } },
      alert: { newFindings: 3, sent: true, failed: false },
    });
    // The known class is still in the summary, for the Stuck States info item.
    expect(summary.classes.map((entry) => entry.class)).toContain("class:NOTHING_CAPTURED");
  });

  it("stores a summary the dashboard's reader accepts after the JSON round trip the scheduler makes", async () => {
    const deps = buildDeps({ censusLedger: vi.fn(async () => driftReport()), censusMoney: vi.fn(async () => moneyTotals(2)) });

    const summary = await runBookingMoneyCensus(deps);

    expect(parseBookingMoneyCensusSummary(JSON.parse(JSON.stringify(summary)))).toEqual(summary);
  });

  it("leaves out a finding already alerted, and sends nothing once every drift finding was alerted", async () => {
    const heldOne = buildDeps({
      censusLedger: vi.fn(async () => driftReport()),
      findHeldKeys: vi.fn(async () => new Set(["booking-money-census:disagreement:CAPTURED:bk-captured"])),
    });

    const partly = await runBookingMoneyCensus(heldOne);

    expect(heldOne.sendAlert.mock.calls[0][0].classes.map((entry) => entry.class)).toEqual([
      "coverage:NO_LINES",
      "integrity:SOURCE_DRIFT",
    ]);
    expect(heldOne.stampSent.mock.calls.map(([key]) => key)).not.toContain("booking-money-census:disagreement:CAPTURED:bk-captured");
    // The summary still reports every finding; only the alert is once-only.
    expect(partly).toMatchObject({ findings: 4, alert: { newFindings: 2, sent: true } });

    const heldAll = buildDeps({
      censusLedger: vi.fn(async () => driftReport()),
      findHeldKeys: vi.fn(async (keys: readonly string[]) => new Set(keys)),
    });

    const quiet = await runBookingMoneyCensus(heldAll);

    expect(heldAll.sendOnceEver).not.toHaveBeenCalled();
    expect(heldAll.stampSent).not.toHaveBeenCalled();
    expect(quiet).toMatchObject({ findings: 4, alert: { newFindings: 0, sent: false, failed: false } });
  });

  it.each([
    ["the send failed and the claim was given back", "none"],
    ["no admin can receive it and the claim is held for a day", "deferred"],
  ] as const)("stamps nothing and warns on Background Jobs when %s", async (_case, claimState) => {
    const deps = buildDeps({
      censusLedger: vi.fn(async () => driftReport()),
      // The real helper never throws: a send that reached nobody is only a false.
      sendOnceEver: vi.fn(async () => false),
      readClaimState: vi.fn(async () => claimState),
    });

    const summary = await runBookingMoneyCensus(deps);

    // Nothing stamped, so a later night tries again.
    expect(deps.stampSent).not.toHaveBeenCalled();
    expect(summary.alert).toEqual({ newFindings: 3, sent: false, failed: true });
    expect(summary.warning).toContain("could not be sent");
    expect(summary).toMatchObject({ findings: 4, drift: 3 });
  });

  it("neither stamps nor warns while another instance is sending the same night's email", async () => {
    const deps = buildDeps({
      censusLedger: vi.fn(async () => driftReport()),
      sendOnceEver: vi.fn(async () => false),
      readClaimState: vi.fn(async () => "awaiting-send" as const),
    });

    const summary = await runBookingMoneyCensus(deps);

    expect(deps.stampSent).not.toHaveBeenCalled();
    expect(summary.alert).toEqual({ newFindings: 3, sent: false, failed: false });
    expect(summary.warning).toBeUndefined();
  });

  it("holds the alert step from before it reads the held keys until it has stamped, and gives it back under its own stamp", async () => {
    const deps = buildDeps({ censusLedger: vi.fn(async () => driftReport()) });

    await runBookingMoneyCensus(deps);

    expect(deps.claimAlertStep).toHaveBeenCalledExactlyOnceWith(NOW);
    expect(deps.releaseAlertStep).toHaveBeenCalledExactlyOnceWith(NOW);
    expect(deps.claimAlertStep.mock.invocationCallOrder[0]).toBeLessThan(deps.findHeldKeys.mock.invocationCallOrder[0]);
    expect(deps.releaseAlertStep.mock.invocationCallOrder[0]).toBeGreaterThan(deps.stampSent.mock.invocationCallOrder.at(-1) ?? Infinity);
  });

  it("skips the alert step while another instance holds it, and does not give back a step it never took", async () => {
    const deps = buildDeps({ censusLedger: vi.fn(async () => driftReport()), claimAlertStep: vi.fn(async () => false) });

    const summary = await runBookingMoneyCensus(deps);

    expect(deps.findHeldKeys).not.toHaveBeenCalled();
    expect(deps.sendOnceEver).not.toHaveBeenCalled();
    expect(deps.stampSent).not.toHaveBeenCalled();
    expect(deps.releaseAlertStep).not.toHaveBeenCalled();
    // The findings are still recorded for Stuck States; the holder's run does the alerting.
    expect(summary).toMatchObject({ findings: 4, drift: 3, alert: { newFindings: 0, sent: false, failed: false } });
    expect(summary.warning).toBeUndefined();
  });

  it("names a finding once when two instances overlap and one saw a finding the other did not", async () => {
    const reportNaming = (bookingIds: string[]) => {
      const report = cleanReport();
      report.coverage.NO_LINES.push(...bookingIds);
      report.verdict = "GATE_CLOSED";
      return report;
    };
    // One alert store and one alert step, shared by both instances as the database shares them.
    const held = new Set<string>();
    let stepHeld = false;
    const instance = (bookingIds: string[]) =>
      buildDeps({
        censusLedger: vi.fn(async () => reportNaming(bookingIds)),
        findHeldKeys: vi.fn(async (keys: readonly string[]) => new Set(keys.filter((key) => held.has(key)))),
        stampSent: vi.fn(async (key: string) => void held.add(key)),
        claimAlertStep: vi.fn(async () => (stepHeld ? false : (stepHeld = true))),
        releaseAlertStep: vi.fn(async () => void (stepHeld = false)),
      });
    const named = (...all: MockedDependencies[]) =>
      all.flatMap((deps) => deps.sendAlert.mock.calls.flatMap(([data]) => data.classes.flatMap((entry) => entry.bookingIds)));
    // A finding landed between their reads: the second instance saw `bk-b`, the first did not.
    const first = instance(["bk-a"]);
    const second = instance(["bk-a", "bk-b"]);

    await Promise.all([runBookingMoneyCensus(first), runBookingMoneyCensus(second)]);

    expect(named(first, second)).toEqual(["bk-a"]);

    // The next night alerts what only the second instance saw, and not the first finding again.
    const nextNight = instance(["bk-a", "bk-b"]);
    await runBookingMoneyCensus(nextNight);
    expect(named(nextNight)).toEqual(["bk-b"]);
  });

  it("keeps the alert's outcome when giving the alert step back fails, and gives it back when the step throws", async () => {
    const deps = buildDeps({
      censusLedger: vi.fn(async () => driftReport()),
      releaseAlertStep: vi.fn(async () => Promise.reject(new Error("alert store down"))),
    });

    const summary = await runBookingMoneyCensus(deps);

    expect(summary.alert).toEqual({ newFindings: 3, sent: true, failed: false });
    expect(summary.warning).toBeUndefined();

    const throwing = buildDeps({
      censusLedger: vi.fn(async () => driftReport()),
      findHeldKeys: vi.fn(async () => Promise.reject(new Error("alert store down"))),
    });
    await runBookingMoneyCensus(throwing);
    expect(throwing.releaseAlertStep).toHaveBeenCalledExactlyOnceWith(NOW);
  });

  it("stamps without sending again when an earlier night's email for the same findings was kept", async () => {
    const deps = buildDeps({
      censusLedger: vi.fn(async () => driftReport()),
      // The claim is already held, so the helper sends nothing.
      sendOnceEver: vi.fn(async () => false),
      readClaimState: vi.fn(async () => "kept" as const),
    });

    const summary = await runBookingMoneyCensus(deps);

    expect(deps.sendAlert).not.toHaveBeenCalled();
    expect(deps.stampSent.mock.calls.map(([key]) => key)).toEqual(DRIFT_KEYS);
    expect(summary.alert).toEqual({ newFindings: 3, sent: false, failed: false });
    expect(summary.warning).toBeUndefined();
  });

  it("sends no email on a night whose only findings are known classes, the first night included", async () => {
    const report = cleanReport();
    // Known classes that follow ordinary cancellations: never emailed (owner decision, 28 Nov 2026).
    report.classes.IN_FLIGHT_REFUND.instances.push({ bookingId: "bk-refund", identity: "CAPTURED", cents: 500, acknowledged: false });
    report.classes.IN_FLIGHT_HAND_BACK.instances.push({ bookingId: "bk-hand-back", identity: "CAPTURED", cents: 700, acknowledged: false });
    report.unacknowledgedClassInstances = 2;
    report.verdict = "GATE_CLOSED";
    const deps = buildDeps({ censusLedger: vi.fn(async () => report) });

    const summary = await runBookingMoneyCensus(deps);

    expect(deps.claimAlertStep).not.toHaveBeenCalled();
    expect(deps.findHeldKeys).not.toHaveBeenCalled();
    expect(deps.sendOnceEver).not.toHaveBeenCalled();
    expect(deps.sendAlert).not.toHaveBeenCalled();
    expect(deps.stampSent).not.toHaveBeenCalled();
    // Still reported, for the Stuck States info item.
    expect(summary).toMatchObject({ findings: 2, drift: 0, unacknowledgedClassInstances: 2, alert: { newFindings: 0, sent: false, failed: false } });
    expect(summary.classes.map((entry) => entry.group)).toEqual(["class", "class"]);
  });

  it("asks the alert store in chunks of HELD_KEY_READ_SIZE and drops a held key from either side of a chunk edge", async () => {
    const report = cleanReport();
    const total = HELD_KEY_READ_SIZE + 1;
    for (let index = 0; index < total; index += 1) report.coverage.UNPOSTED_EDIT.push(`bk-${String(index).padStart(4, "0")}`);
    report.verdict = "GATE_CLOSED";
    const keyOf = (index: number) => `booking-money-census:coverage:UNPOSTED_EDIT:bk-${String(index).padStart(4, "0")}`;
    // Held: the last key of the first chunk and the only key of the second.
    const held = new Set([keyOf(HELD_KEY_READ_SIZE - 1), keyOf(HELD_KEY_READ_SIZE)]);
    const deps = buildDeps({
      censusLedger: vi.fn(async () => report),
      findHeldKeys: vi.fn(async (keys: readonly string[]) => new Set(keys.filter((key) => held.has(key)))),
    });

    const summary = await runBookingMoneyCensus(deps);

    expect(deps.findHeldKeys.mock.calls.map(([keys]) => keys.length)).toEqual([HELD_KEY_READ_SIZE, 1]);
    expect(deps.findHeldKeys.mock.calls.flatMap(([keys]) => keys)).toEqual(Array.from({ length: total }, (_, index) => keyOf(index)));
    expect(summary.alert).toEqual({ newFindings: total - 2, sent: true, failed: false });
    expect(deps.stampSent).toHaveBeenCalledTimes(total - 2);
    const stamped = new Set(deps.stampSent.mock.calls.map(([key]) => key));
    for (const key of held) expect(stamped.has(key)).toBe(false);
  });

  it("turns a closed gate with no other finding into drift that carries the census's reasons", async () => {
    const report = cleanReport();
    report.verdict = "GATE_CLOSED";
    report.gateClosedBecause = ["2 stale acknowledgement(s): the figure moved since it was signed off"];
    const deps = buildDeps({ censusLedger: vi.fn(async () => report) });

    const summary = await runBookingMoneyCensus(deps);

    expect(summary).toMatchObject({ verdict: "GATE_CLOSED", findings: 1, drift: 1 });
    expect(summary.classes).toEqual([
      { class: "gate:2 stale acknowledgement(s): the figure moved since it was signed off", group: "gate", count: 1, bookingIds: [] },
    ]);
    expect(deps.sendAlert).toHaveBeenCalledTimes(1);
    expect(parseBookingMoneyCensusSummary(JSON.parse(JSON.stringify(summary)))).toEqual(summary);
  });

  it("finds nothing exactly when the census's verdict is open: a finding never stands beside an open gate, nor a gate reason beside a finding", () => {
    expect(listBookingMoneyCensusFindings(cleanReport())).toEqual([]);
    const withDrift = driftReport();
    withDrift.gateClosedBecause = ["1 unclassified disagreement(s)"];
    expect(listBookingMoneyCensusFindings(withDrift).map((finding) => finding.group)).not.toContain("gate");
  });

  it("names at most twenty bookings per class in the summary and the alert, with the full count", async () => {
    const report = cleanReport();
    for (let index = 0; index < 25; index += 1) report.coverage.UNPOSTED_EDIT.push(`bk-${String(index).padStart(2, "0")}`);
    const deps = buildDeps({ censusLedger: vi.fn(async () => report) });

    const summary = await runBookingMoneyCensus(deps);

    expect(summary.classes).toHaveLength(1);
    expect(summary.classes[0]).toMatchObject({ class: "coverage:UNPOSTED_EDIT", count: 25 });
    expect(summary.classes[0].bookingIds).toHaveLength(BOOKING_MONEY_CENSUS_IDS_PER_CLASS);
    expect(deps.sendAlert.mock.calls[0][0].classes[0].bookingIds).toHaveLength(BOOKING_MONEY_CENSUS_IDS_PER_CLASS);
    // Every finding is stamped, named in the email or not: the email gave its count.
    expect(deps.stampSent).toHaveBeenCalledTimes(25);
  });

  it("reports a booking once per class, and never a class the census only lists", async () => {
    const report = cleanReport();
    // Two lines of one booking in one integrity kind; two instances of one known class on one booking.
    report.integrity.findings.push(
      { bookingId: "bk-1", lineId: "line-1", kind: "SOURCE_DRIFT", detail: "a" },
      { bookingId: "bk-1", lineId: "line-2", kind: "SOURCE_DRIFT", detail: "b" },
    );
    report.classes.NOTHING_CAPTURED.instances.push(
      { bookingId: "bk-2", identity: "CAPTURED", cents: 100, acknowledged: false },
      { bookingId: "bk-2", identity: "OWED", cents: 100, acknowledged: false },
    );
    // `GROUP_SETTLEMENT_OFF_LEDGER` is listed only: it never holds the census's gate.
    report.classes.GROUP_SETTLEMENT_OFF_LEDGER.instances.push({ bookingId: "bk-3", identity: null, cents: 0, acknowledged: false });
    // The journal-inactive finding is about the club, not a booking.
    report.integrity.findings.push({ bookingId: "", lineId: "", kind: "JOURNAL_INACTIVE", detail: "currency" });
    const deps = buildDeps({ censusLedger: vi.fn(async () => report) });

    const summary = await runBookingMoneyCensus(deps);

    expect(summary.classes).toEqual([
      { class: "integrity:SOURCE_DRIFT", group: "integrity", count: 1, bookingIds: ["bk-1"] },
      { class: "integrity:JOURNAL_INACTIVE", group: "integrity", count: 1, bookingIds: [] },
      { class: "class:NOTHING_CAPTURED", group: "class", count: 1, bookingIds: ["bk-2"] },
    ]);
    expect(deps.stampSent.mock.calls.map(([key]) => key)).toContain("booking-money-census:integrity:JOURNAL_INACTIVE:club");
  });

  describe("#5668: a refund debt out of balance between its members", () => {
    const UNBALANCED = "integrity:REFUND_PAYABLE_UNBALANCED";
    const rootOf = (name: string) => `refund-obligation|cancellation|${name}`;
    /** As the ledger census reports one unbalanced family on one booking. */
    const unbalanced = (bookingId: string, root: string, repairable: boolean): BookingLedgerCensusReport["integrity"]["findings"][number] => ({
      bookingId, lineId: rootOf(root), kind: "REFUND_PAYABLE_UNBALANCED", detail: "synthetic", cents: 3_000, repairable,
      nets: [{ obligationKey: rootOf(root), memberId: "member-secret", cents: -3_000 }],
    });
    const reportOf = (...findings: BookingLedgerCensusReport["integrity"]["findings"]) => {
      const report = cleanReport();
      report.integrity.findings.push(...findings);
      report.verdict = "GATE_CLOSED";
      return report;
    };
    /** Nights over one alert store: what one night stamps, the next finds held. */
    function nights() {
      const held = new Set<string>();
      return async (report: BookingLedgerCensusReport) => {
        const deps = buildDeps({
          censusLedger: vi.fn(async () => report),
          findHeldKeys: vi.fn(async (keys: readonly string[]) => new Set(keys.filter((key) => held.has(key)))),
          stampSent: vi.fn(async (key: string) => void held.add(key)),
        });
        const summary = await runBookingMoneyCensus(deps);
        return { summary, sent: deps.sendAlert.mock.calls.map(([alert]) => alert), stamped: deps.stampSent.mock.calls.map(([key]) => key) };
      };
    }

    it("MUTATION: alerts whether or not it can be repaired, each said apart, with what to do and no member named", async () => {
      const { summary, sent } = await nights()(reportOf(unbalanced("bk-1", "one", true), unbalanced("bk-2", "two", false)));

      const [canRepair, needsPerson] = sent[0].classes;
      expect(sent).toHaveLength(1);
      expect(sent[0]).toEqual({ newFindings: 2, classes: [
        { class: UNBALANCED, group: "integrity", repairable: true, count: 1, bookingIds: ["bk-1"] },
        { class: UNBALANCED, group: "integrity", repairable: false, count: 1, bookingIds: ["bk-2"] },
      ] });
      expect(bookingMoneyCensusClassLine(canRepair)).toBe("REFUND_PAYABLE_UNBALANCED that can be repaired: 1 (bk-1)");
      expect(bookingMoneyCensusClassLine(needsPerson)).toBe("REFUND_PAYABLE_UNBALANCED that needs a person: 1 (bk-2)");
      expect(bookingMoneyCensusClassAction(canRepair)).toContain("--repair-refund-families");
      expect(bookingMoneyCensusClassAction(needsPerson)).toMatch(/^Needs a person: .*cannot close it/);
      expect(bookingMoneyCensusClassAction(needsPerson)).not.toContain("--repair-refund-families");
      // The nightly summary is stored, logged and shown: it holds no member and no debt's amount.
      expect(JSON.stringify(summary)).not.toMatch(/member-secret|3000/);
      expect(parseBookingMoneyCensusSummary(JSON.parse(JSON.stringify(summary)))).toEqual(summary);
    });

    it("MUTATION: one debt seen from two bookings alerts once, and two debts on one booking are two findings", async () => {
      const twoBookings = await nights()(reportOf(unbalanced("bk-1", "shared", true), unbalanced("bk-2", "shared", true)));
      expect(twoBookings.stamped).toEqual([`booking-money-census:${UNBALANCED}:${rootOf("shared")}`]);
      expect(twoBookings.sent[0]).toMatchObject({ newFindings: 1, classes: [{ count: 1, bookingIds: ["bk-1"] }] });

      const twoDebts = await nights()(reportOf(unbalanced("bk-1", "one", true), unbalanced("bk-1", "two", true)));
      expect(twoDebts.stamped).toHaveLength(2);
      expect(twoDebts.sent[0]).toMatchObject({ newFindings: 2, classes: [{ count: 2, bookingIds: ["bk-1"] }] });
      // One booking, named once: there is no other to look for.
      expect(bookingMoneyCensusClassLine(twoDebts.sent[0].classes[0])).toBe("REFUND_PAYABLE_UNBALANCED that can be repaired: 2 (bk-1)");
    });

    it("MUTATION: past the ids it names, says it is debts that are left over, not bookings", async () => {
      const bookings = Array.from({ length: BOOKING_MONEY_CENSUS_IDS_PER_CLASS }, (_, n) => unbalanced(`bk-${n}`, `debt-${n}`, true));
      const { sent } = await nights()(reportOf(...bookings, unbalanced("bk-0", "second-debt", true)));
      expect(bookingMoneyCensusClassLine(sent[0].classes[0])).toMatch(/: 21 \(bk-0, .*, bk-19, and 1 more refund debt\)$/);
    });

    it("MUTATION: is quiet on the next night, whatever booking it is then seen from and whether it can still be repaired, and alerts a new debt", async () => {
      const night = nights();
      expect((await night(reportOf(unbalanced("bk-1", "one", true)))).sent).toHaveLength(1);

      const second = await night(reportOf(unbalanced("bk-1", "one", true)));
      expect([second.sent, second.stamped, second.summary.drift]).toEqual([[], [], 1]);
      expect((await night(reportOf(unbalanced("bk-2", "one", false)))).sent).toEqual([]);

      const another = await night(reportOf(unbalanced("bk-1", "one", true), unbalanced("bk-1", "two", false)));
      expect(another.stamped).toEqual([`booking-money-census:${UNBALANCED}:${rootOf("two")}`]);
      expect(another.sent[0].classes.map((entry) => entry.repairable)).toEqual([false]);
    });

    it("leaves every other class keyed by its booking and without advice, and reads a summary stored before this class", async () => {
      const { summary, stamped } = await nights()(driftReport());
      expect(stamped).toEqual(DRIFT_KEYS);
      expect(summary.classes.map((entry) => [entry.repairable, bookingMoneyCensusClassAction(entry)])).toEqual(summary.classes.map(() => [undefined, null]));
      expect(JSON.stringify(summary)).not.toContain("repairable");
      expect(parseBookingMoneyCensusSummary(JSON.parse(JSON.stringify(summary)))).toEqual(summary);
    });
  });

  it("fails the run when a census throws, so the scheduler records FAILURE", async () => {
    const deps = buildDeps({ censusLedger: vi.fn(async () => Promise.reject(new Error("snapshot timed out"))) });

    await expect(runBookingMoneyCensus(deps)).rejects.toThrow("snapshot timed out");
    expect(deps.sendOnceEver).not.toHaveBeenCalled();

    const moneyFails = buildDeps({ censusMoney: vi.fn(async () => Promise.reject(new Error("money census failed"))) });
    await expect(runBookingMoneyCensus(moneyFails)).rejects.toThrow("money census failed");
  });

  it("keeps the summary and reports the fault when only the alert step fails", async () => {
    const deps = buildDeps({
      censusLedger: vi.fn(async () => driftReport()),
      findHeldKeys: vi.fn(async () => Promise.reject(new Error("alert store down"))),
    });

    const summary = await runBookingMoneyCensus(deps);

    expect(summary).toMatchObject({ findings: 4, drift: 3, alert: { newFindings: 0, sent: false, failed: true } });
    // The warning is what admin cron health reads to show the run as not healthy.
    expect(summary.warning).toContain("could not be sent");
    expect(parseBookingMoneyCensusSummary(JSON.parse(JSON.stringify(summary)))).toEqual(summary);
    expect(deps.sendOnceEver).not.toHaveBeenCalled();
    expect(mocks.reportCronError).toHaveBeenCalledTimes(1);
  });
});
