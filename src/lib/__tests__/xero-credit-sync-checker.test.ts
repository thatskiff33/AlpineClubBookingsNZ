import { beforeEach, describe, expect, it, vi } from "vitest";

// The checker injects db / readInvoiceCreditAllocation / sendAlert, so these
// module mocks exist only to satisfy imports without pulling the real Prisma
// client, email stack, or Xero HTTP client into the unit test.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/email", () => ({ sendAdminCreditSyncDriftAlert: vi.fn() }));
vi.mock("@/lib/xero-api-client", () => ({
  callXeroApi: vi.fn(),
  getAuthenticatedXeroClient: vi.fn(),
}));
vi.mock("@/lib/xero-links", () => ({
  buildXeroInvoiceUrl: (invoiceId: string) => `https://xero.test/invoice/${invoiceId}`,
}));
vi.mock("@/lib/logger", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  reconcileXeroCreditSync,
  type CreditSyncInvoiceRead,
} from "@/lib/xero-credit-sync-checker";
import {
  type CreditSyncDriftReportEmail,
} from "@/lib/email-templates/admin-xero-reports";
import type { ClubFormat } from "@/lib/club-format";
import { oweCancelledCreditChange } from "@/lib/xero-cancelled-credit-told";
import { createAlertCooldownFake } from "./helpers/alert-cooldown-fake";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

/** What is owed and what was told of cancelled bookings (ALP-1408). */
const cooldown = createAlertCooldownFake();
beforeEach(() => cooldown.reset());

interface FakeDbState {
  cronJobRun: unknown;
  /**
   * bookingId -> the Xero credit-note ids of its STAMPED BOOKING_APPLIED rows.
   * Defines the checker's population AND scopes the Xero-side comparison to the
   * member-account credit notes (a modification/reprice note on the same invoice
   * is deliberately absent here — see the Finding #2501-1 test).
   */
  stampedCreditNoteIdsByBooking: Record<string, string[]>;
  /** Net applied credit (positive cents) — the checker's PRE-LOOP bulk snapshot. */
  netCentsByBooking: Record<string, number>;
  /**
   * Optional FRESH per-booking net re-read (Finding #2501-2). When a concurrent
   * allocation/deallocation lands between the bulk snapshot and the Xero read,
   * this is what the checker's aligned re-read returns. Falls back to the
   * snapshot when unset.
   */
  netCentsByBookingFresh?: Record<string, number>;
  bookings: Array<{
    id: string;
    member: { firstName: string; lastName: string };
    payment: { id: string | null; xeroInvoiceId: string | null } | null;
    status?: string;
  }>;
  /** ALP-1408: the note allocations recorded on the (one) cancelled booking, in cents by note. */
  slices?: Record<string, number>;
  /** ALP-1408: what the cancellation gave back, one value a read; the last repeats. */
  restoredCents?: number[];
  /** ALP-1408: what an overpayment holds of the applied credit. */
  overpaymentCents?: number;
  inFlightOpBookingPaymentIds: Set<string>;
}

function makeDb(state: FakeDbState) {
  return {
    cronJobRun: {
      findFirst: vi.fn(async () => state.cronJobRun),
    },
    memberCredit: {
      // Population query: one row per (booking, stamped credit-note id). The
      // checker keeps the credit-note ids so it can restrict the Xero-side sum
      // to the member's own notes (Finding #2501-1).
      findMany: vi.fn(async ({ where }: { where: { OR?: unknown } }) => {
        // The cancellation's restore rows (`cancellationCreditRestoreWhere`).
        if (where.OR) {
          const [now = 0, ...later] = state.restoredCents ?? [];
          if (later.length > 0) state.restoredCents = later;
          return now ? [{ amountCents: now }] : [];
        }
        const rows: Array<{
          appliedToBookingId: string;
          xeroCreditNoteId: string;
        }> = [];
        for (const [bookingId, ids] of Object.entries(
          state.stampedCreditNoteIdsByBooking
        )) {
          for (const id of ids) {
            rows.push({ appliedToBookingId: bookingId, xeroCreditNoteId: id });
          }
        }
        return rows;
      }),
      // Pre-loop bulk-snapshot net metric over ALL BOOKING_APPLIED rows.
      groupBy: vi.fn(async () =>
        Object.entries(state.netCentsByBooking).map(([id, cents]) => ({
          appliedToBookingId: id,
          _sum: { amountCents: -cents },
        }))
      ),
      // Fresh per-booking net re-read, aligned with the Xero read (Finding #2501-2).
      aggregate: vi.fn(
        async ({ where }: { where: { appliedToBookingId: string } }) => {
          const fresh = state.netCentsByBookingFresh ?? state.netCentsByBooking;
          const cents = fresh[where.appliedToBookingId] ?? 0;
          return { _sum: { amountCents: -cents } };
        }
      ),
    },
    booking: {
      findMany: vi.fn(async () => state.bookings),
      findUnique: vi.fn(async () => state.bookings[0]),
    },
    memberCreditNoteAllocation: {
      findMany: vi.fn(async () => Object.entries(state.slices ?? {}).map(([xeroCreditNoteId, amountCents]) => ({ xeroCreditNoteId, amountCents }))),
      aggregate: vi.fn(async () => ({ _sum: { amountCents: Object.values(state.slices ?? {}).reduce((sum, cents) => sum + cents, 0) } })),
    },
    memberCreditCashAllocation: { aggregate: vi.fn(async () => ({ _sum: { heldCents: state.overpaymentCents ?? 0 } })) },
    alertCooldown: cooldown.delegate,
    xeroSyncOperation: {
      findFirst: vi.fn(async ({ where }: { where: { localId: string } }) =>
        state.inFlightOpBookingPaymentIds.has(where.localId) ? { id: "op_1" } : null
      ),
    },
  } as unknown as typeof import("@/lib/prisma").prisma;
}

function bookingRow(
  id: string,
  xeroInvoiceId: string | null,
  first = "Ada",
  last = "Lovelace"
) {
  return {
    id,
    member: { firstName: first, lastName: last },
    payment: { id: `pay_${id}`, xeroInvoiceId },
  };
}

/** A stamped member credit-note allocation line on the invoice. */
function stampedNote(
  appliedCents: number,
  creditNoteId = "cn_1",
  creditNoteNumber = "CN-9"
): CreditSyncInvoiceRead["notes"][number] {
  return { creditNoteId, creditNoteNumber, appliedCents };
}

function invoiceRead(
  amountCreditedCents: number | null,
  notes: CreditSyncInvoiceRead["notes"] = []
): CreditSyncInvoiceRead {
  return {
    found: amountCreditedCents !== null,
    amountCreditedCents,
    invoiceNumber: "INV-001",
    notes,
  };
}

describe("reconcileXeroCreditSync", () => {
  let sendAlert: ReturnType<
    typeof vi.fn<(report: CreditSyncDriftReportEmail, format: ClubFormat) => Promise<void>>
  >;

  beforeEach(() => {
    sendAlert = vi.fn<(report: CreditSyncDriftReportEmail, format: ClubFormat) => Promise<void>>(
      async () => {}
    );
  });

  it("reports no drift and sends no email when BookingApp and Xero agree", async () => {
    const db = makeDb({
      cronJobRun: null,
      stampedCreditNoteIdsByBooking: { bk_1: ["cn_1"] },
      netCentsByBooking: { bk_1: 12000 },
      bookings: [bookingRow("bk_1", "inv_1")],
      inFlightOpBookingPaymentIds: new Set(),
    });

    const result = await reconcileXeroCreditSync(CLUB_FORMAT_TEST, {
      db,
      minRecheckIntervalMs: 0,
      readInvoiceCreditAllocation: async () =>
        invoiceRead(12000, [stampedNote(12000, "cn_1")]),
      sendAlert,
    });

    expect(result).toMatchObject({
      skipped: false,
      scannedBookings: 1,
      checkedBookings: 1,
      deferredBookings: 0,
      driftBookings: 0,
      totalDriftCents: 0,
      completePass: true,
      emailSent: false,
    });
    expect(sendAlert).not.toHaveBeenCalled();
  });

  it("reconciles clean when a MODIFICATION credit note also sits on the invoice (Finding #2501-1)", async () => {
    // The invoice carries TWO credit notes: the member's stamped BOOKING_APPLIED
    // note ($100) AND a downward-reprice modification credit note ($50), so
    // Xero's invoice.amountCredited is $150. Only the member note is a
    // BOOKING_APPLIED row, so localCents = $100. Comparing against the STAMPED
    // note's applied amount ($100) reconciles clean; comparing against the
    // invoice-wide $150 would raise a permanent false `excess_in_xero`.
    const db = makeDb({
      cronJobRun: null,
      stampedCreditNoteIdsByBooking: { bk_1: ["cn_member"] },
      netCentsByBooking: { bk_1: 10000 },
      bookings: [bookingRow("bk_1", "inv_1")],
      inFlightOpBookingPaymentIds: new Set(),
    });

    const result = await reconcileXeroCreditSync(CLUB_FORMAT_TEST, {
      db,
      minRecheckIntervalMs: 0,
      readInvoiceCreditAllocation: async () =>
        invoiceRead(15000, [
          stampedNote(10000, "cn_member", "CN-MEMBER"),
          // A modification/reprice credit note — NOT a BOOKING_APPLIED row.
          { creditNoteId: "cn_mod", creditNoteNumber: "CN-MOD", appliedCents: 5000 },
        ]),
      sendAlert,
    });

    expect(result.driftBookings).toBe(0);
    expect(result.checkedBookings).toBe(1);
    expect(result.emailSent).toBe(false);
    expect(sendAlert).not.toHaveBeenCalled();
  });

  it("does NOT warn when the local net changes between the snapshot and the Xero read (Finding #2501-2)", async () => {
    // The pre-loop bulk snapshot recorded $120, but a concurrent deallocation
    // dropped the live net to $80 before the Xero read — which now shows $80.
    // Comparing the STALE $120 against $80 would warn; the aligned fresh re-read
    // ($80) matches Xero, so the skew resolves with no warning.
    const db = makeDb({
      cronJobRun: null,
      stampedCreditNoteIdsByBooking: { bk_1: ["cn_1"] },
      netCentsByBooking: { bk_1: 12000 },
      netCentsByBookingFresh: { bk_1: 8000 },
      bookings: [bookingRow("bk_1", "inv_1")],
      inFlightOpBookingPaymentIds: new Set(),
    });

    const result = await reconcileXeroCreditSync(CLUB_FORMAT_TEST, {
      db,
      minRecheckIntervalMs: 0,
      readInvoiceCreditAllocation: async () =>
        invoiceRead(8000, [stampedNote(8000, "cn_1")]),
      sendAlert,
    });

    expect(result.driftBookings).toBe(0);
    expect(result.checkedBookings).toBe(1);
    expect(result.deferredBookings).toBe(0);
    expect(result.emailSent).toBe(false);
    expect(sendAlert).not.toHaveBeenCalled();
  });

  it("reconciles a COMPLETED clamp deallocation via the net-of-all metric (no false drift)", async () => {
    // Stamped rows still sum to -$120, but the #1887 clamp appended an unstamped
    // +$20 offset and the deallocation reduced the invoice to $100. Netting all
    // rows gives $100, which matches Xero — summing stamped rows alone would
    // have falsely reported $20 of drift.
    const db = makeDb({
      cronJobRun: null,
      stampedCreditNoteIdsByBooking: { bk_1: ["cn_1"] },
      netCentsByBooking: { bk_1: 10000 },
      bookings: [bookingRow("bk_1", "inv_1")],
      inFlightOpBookingPaymentIds: new Set(),
    });

    const result = await reconcileXeroCreditSync(CLUB_FORMAT_TEST, {
      db,
      minRecheckIntervalMs: 0,
      readInvoiceCreditAllocation: async () =>
        invoiceRead(10000, [stampedNote(10000, "cn_1")]),
      sendAlert,
    });

    expect(result.driftBookings).toBe(0);
    expect(result.checkedBookings).toBe(1);
    expect(sendAlert).not.toHaveBeenCalled();
  });

  it("warns with the EXACT shortfall when Xero has less allocated than BookingApp recorded", async () => {
    const db = makeDb({
      cronJobRun: null,
      stampedCreditNoteIdsByBooking: { bk_1: ["cn_1"] },
      netCentsByBooking: { bk_1: 12000 },
      bookings: [bookingRow("bk_1", "inv_1")],
      inFlightOpBookingPaymentIds: new Set(),
    });

    const result = await reconcileXeroCreditSync(CLUB_FORMAT_TEST, {
      db,
      minRecheckIntervalMs: 0,
      // Xero shows only $30 allocated where BookingApp believes $120.
      readInvoiceCreditAllocation: async () =>
        invoiceRead(3000, [
          { creditNoteId: "cn_1", creditNoteNumber: "CN-9", appliedCents: 3000 },
        ]),
      sendAlert,
    });

    expect(result.driftBookings).toBe(1);
    expect(result.totalDriftCents).toBe(9000);
    expect(result.emailSent).toBe(true);
    expect(sendAlert).toHaveBeenCalledTimes(1);

    const report = sendAlert.mock.calls[0][0] as CreditSyncDriftReportEmail;
    expect(report.drifts).toEqual([
      {
        kind: "missing_in_xero",
        bookingId: "bk_1",
        memberName: "Ada Lovelace",
        invoiceId: "inv_1",
        invoiceNumber: "INV-001",
        invoiceUrl: "https://xero.test/invoice/inv_1",
        localCents: 12000,
        xeroCents: 3000,
        deltaCents: 9000,
        notes: [{ creditNoteId: "cn_1", creditNoteNumber: "CN-9", appliedCents: 3000 }],
      },
    ]);
  });

  it("warns with the EXACT excess when Xero has more allocated than BookingApp recorded", async () => {
    const db = makeDb({
      cronJobRun: null,
      stampedCreditNoteIdsByBooking: { bk_1: ["cn_1"] },
      netCentsByBooking: { bk_1: 5000 },
      bookings: [bookingRow("bk_1", "inv_1")],
      inFlightOpBookingPaymentIds: new Set(),
    });

    const result = await reconcileXeroCreditSync(CLUB_FORMAT_TEST, {
      db,
      minRecheckIntervalMs: 0,
      readInvoiceCreditAllocation: async () =>
        invoiceRead(8000, [stampedNote(8000, "cn_1")]),
      sendAlert,
    });

    expect(result.driftBookings).toBe(1);
    expect(result.totalDriftCents).toBe(3000);
    const report = sendAlert.mock.calls[0][0] as CreditSyncDriftReportEmail;
    expect(report.drifts[0]).toMatchObject({
      kind: "excess_in_xero",
      localCents: 5000,
      xeroCents: 8000,
      deltaCents: 3000,
    });
  });

  // ALP-1408: a cancelled booking's applied rows stay as they are whatever Xero does, and only being TOLD quiets the check.
  describe("a cancelled booking is compared with its applied rows, and is quiet only where officers were told", () => {
    type Alert = "sent" | "owed";
    /** The changes the inbound sync recorded, in order: from and to, and what became of each one's alert. */
    async function recorded(changes: Array<{ from: number; to: number; alert: Alert }>, appliedCents: number) {
      for (const { from, to, alert } of changes) {
        const { changeId } = await oweCancelledCreditChange(cooldown.store, { bookingId: "bk_1", appliedCents, beforeCents: from, allocatedCents: to, creditNoteId: "cn_1", errorMessage: "changed" });
        if (alert === "sent") cooldown.rows.set(`cancelled-booking-credit-change:bk_1:${changeId}`, { key: `cancelled-booking-credit-change:bk_1:${changeId}`, lastAlertedAt: new Date(), awaitingSendSince: null, replayAlert: null });
      }
    }
    async function check(notes: CreditSyncInvoiceRead["notes"], { changes = [], applied = 5_000, ...state }: Partial<FakeDbState> & { status?: string; invoiceId?: string | null; applied?: number; changes?: Parameters<typeof recorded>[0] } = {}) {
      await recorded(changes, applied);
      const db = makeDb({
        cronJobRun: null,
        stampedCreditNoteIdsByBooking: applied ? { bk_1: ["cn_1"] } : {},
        netCentsByBooking: applied ? { bk_1: applied } : {},
        bookings: [{ ...bookingRow("bk_1", state.invoiceId === undefined ? "inv_1" : state.invoiceId), status: state.status ?? "CANCELLED" }],
        inFlightOpBookingPaymentIds: new Set(),
        ...state,
      });
      const result = await reconcileXeroCreditSync(CLUB_FORMAT_TEST, {
        db,
        minRecheckIntervalMs: 0,
        readInvoiceCreditAllocation: async () => invoiceRead(notes.reduce((sum, note) => sum + note.appliedCents, 0), notes),
        sendAlert,
      });
      return { drift: sendAlert.mock.calls.flatMap(([report]) => report.drifts.map((drift) => `${drift.kind} ${drift.deltaCents}`)), checked: result.checkedBookings };
    }

    it.each([
      { name: "a removal officers were told of", changes: [{ from: 5_000, to: 0, alert: "sent" as const }], notes: [], drift: [] },
      { name: "a removal recorded, its alert still owed", changes: [{ from: 5_000, to: 0, alert: "owed" as const }], notes: [], drift: ["missing_in_xero 5000"] },
      { name: "a removal nobody recorded", changes: [], notes: [], drift: ["missing_in_xero 5000"] },
      { name: "a cut to 30 dollars nobody was told of, then a told removal", changes: [{ from: 3_000, to: 0, alert: "sent" as const }], notes: [], drift: ["missing_in_xero 5000"] },
      { name: "a further cut after a told one", changes: [{ from: 5_000, to: 3_000, alert: "sent" as const }], notes: [stampedNote(1_000)], drift: ["missing_in_xero 4000"] },
      { name: "a told removal put back", changes: [{ from: 5_000, to: 0, alert: "sent" as const }], notes: [stampedNote(5_000)], drift: [] },
      { name: "a told removal put back, then removed again and never synced", changes: [{ from: 5_000, to: 0, alert: "sent" as const }], slices: { cn_1: 5_000 } as Record<string, number>, notes: [], drift: ["missing_in_xero 5000"] },
      { name: "a told rise on a second note, which stamped no applied row", changes: [{ from: 5_000, to: 8_000, alert: "sent" as const }], slices: { cn_1: 5_000, cn_2: 3_000 } as Record<string, number>, notes: [stampedNote(5_000), stampedNote(3_000, "cn_2")], drift: [] },
    ])("$name: $drift", async ({ changes, slices, notes, drift }) => {
      expect(await check(notes, { changes, slices })).toEqual({ drift, checked: 1 });
    });

    it("80 dollars applied and 50 in Xero is still reported once the booking is cancelled", async () => {
      expect(await check([stampedNote(5_000)], { applied: 8_000, slices: { cn_1: 5_000 } })).toEqual({ drift: ["missing_in_xero 3000"], checked: 1 });
    });

    it("a live booking is never quieted by what was told", async () => {
      expect(await check([], { status: "PAID", changes: [{ from: 5_000, to: 0, alert: "sent" }] })).toEqual({ drift: ["missing_in_xero 5000"], checked: 1 });
    });

    it("a give-back that finishes while the check runs is no drift: the applied rows are read again after Xero", async () => {
      expect(await check([stampedNote(3_000)], { netCentsByBookingFresh: { bk_1: 3_000 }, slices: { cn_1: 3_000 } })).toEqual({ drift: [], checked: 1 });
    });

    it.each([
      { name: "its alert is owed: reported", alert: "owed" as const, drift: ["excess_in_xero 5000"], checked: 1 },
      { name: "its alert was sent: not even read", alert: "sent" as const, drift: [], checked: 0 },
    ])("a booking that used no credit of its own, which has no applied row to be found by; $name", async ({ alert, drift, checked }) => {
      expect(await check([stampedNote(5_000)], { applied: 0, slices: { cn_1: 5_000 }, changes: [{ from: 0, to: 5_000, alert }] })).toEqual({ drift, checked });
    });

    describe("200 dollars applied and no stamped row: its notes were allocated after the cancel, so only what the club kept is expected", () => {
      const after = (cents: number, state: Parameters<typeof check>[1] = {}) =>
        check([stampedNote(cents)], { applied: 20_000, stampedCreditNoteIdsByBooking: {}, slices: { cn_1: cents }, restoredCents: [10_000], changes: [{ from: 0, to: cents, alert: "owed" }], ...state });

      it.each([
        { name: "the 100 kept", cents: 10_000, drift: [] },
        { name: "a dollar more", cents: 10_100, drift: ["excess_in_xero 100"] },
        { name: "40 dollars less", cents: 6_000, drift: ["missing_in_xero 4000"] },
        { name: "with nothing returned, 100 of the 200", cents: 10_000, restoredCents: [0], drift: ["missing_in_xero 10000"] },
        { name: "with more returned than applied, never below nothing", cents: 100, restoredCents: [30_000], drift: ["excess_in_xero 100"] },
        { name: "with 30 dollars of the kept 100 held by an overpayment, 70", cents: 7_000, overpaymentCents: 3_000, drift: [] },
        { name: "a credit restored while the check runs, read again after Xero", cents: 10_000, restoredCents: [0, 10_000], drift: [] },
      ])("$name: $drift", async ({ cents, drift, ...state }) => {
        expect(await after(cents, state)).toEqual({ drift, checked: 1 });
      });

      it("where the position was told, the applied credit in full is what the record is matched on", async () => {
        const told = await after(0, { slices: {}, changes: [{ from: 0, to: 5_000, alert: "owed" }, { from: 20_000, to: 0, alert: "sent" }] });
        expect(told).toEqual({ drift: [], checked: 1 });
      });

      it("a booking with a stamped row was allocated before the cancel, so all 200 is still expected", async () => {
        expect(await after(10_000, { stampedCreditNoteIdsByBooking: { bk_1: ["cn_1"] } })).toEqual({ drift: ["missing_in_xero 10000"], checked: 1 });
      });

      it("with no invoice left, the kept 100 is what has none", async () => {
        expect(await after(0, { invoiceId: null })).toEqual({ drift: ["no_invoice 10000"], checked: 1 });
      });
    });

    it("the same booking with no invoice left expects nothing in Xero, so nothing is out of step", async () => {
      expect(await check([], { applied: 0, invoiceId: null, changes: [{ from: 0, to: 5_000, alert: "owed" }] })).toEqual({ drift: [], checked: 1 });
    });
  });

  it("flags applied credit that has no linked Xero invoice", async () => {
    const db = makeDb({
      cronJobRun: null,
      stampedCreditNoteIdsByBooking: { bk_1: ["cn_1"] },
      netCentsByBooking: { bk_1: 4200 },
      bookings: [bookingRow("bk_1", null, "Grace", "Hopper")],
      inFlightOpBookingPaymentIds: new Set(),
    });

    const readInvoice = vi.fn(async () => invoiceRead(0));
    const result = await reconcileXeroCreditSync(CLUB_FORMAT_TEST, {
      db,
      minRecheckIntervalMs: 0,
      readInvoiceCreditAllocation: readInvoice,
      sendAlert,
    });

    expect(readInvoice).not.toHaveBeenCalled();
    expect(result.driftBookings).toBe(1);
    const report = sendAlert.mock.calls[0][0] as CreditSyncDriftReportEmail;
    expect(report.drifts[0]).toMatchObject({
      kind: "no_invoice",
      localCents: 4200,
      xeroCents: 0,
      deltaCents: 4200,
      invoiceId: null,
      invoiceUrl: null,
    });
  });

  it("DEFERS (no false warning) when the Xero read fails — fail-safe", async () => {
    const db = makeDb({
      cronJobRun: null,
      stampedCreditNoteIdsByBooking: { bk_1: ["cn_1"] },
      netCentsByBooking: { bk_1: 12000 },
      bookings: [bookingRow("bk_1", "inv_1")],
      inFlightOpBookingPaymentIds: new Set(),
    });

    const result = await reconcileXeroCreditSync(CLUB_FORMAT_TEST, {
      db,
      minRecheckIntervalMs: 0,
      readInvoiceCreditAllocation: async () => {
        throw new Error("Xero temporarily unavailable");
      },
      sendAlert,
    });

    expect(result.deferredBookings).toBe(1);
    expect(result.checkedBookings).toBe(0);
    expect(result.driftBookings).toBe(0);
    expect(result.completePass).toBe(false);
    expect(result.emailSent).toBe(false);
    expect(sendAlert).not.toHaveBeenCalled();
  });

  it("DEFERS a booking whose allocation is still in flight (not drift)", async () => {
    const db = makeDb({
      cronJobRun: null,
      stampedCreditNoteIdsByBooking: { bk_1: ["cn_1"] },
      netCentsByBooking: { bk_1: 12000 },
      bookings: [bookingRow("bk_1", "inv_1")],
      inFlightOpBookingPaymentIds: new Set(["pay_bk_1"]),
    });

    const readInvoice = vi.fn(async () => invoiceRead(0));
    const result = await reconcileXeroCreditSync(CLUB_FORMAT_TEST, {
      db,
      minRecheckIntervalMs: 0,
      readInvoiceCreditAllocation: readInvoice,
      sendAlert,
    });

    expect(readInvoice).not.toHaveBeenCalled();
    expect(result.deferredBookings).toBe(1);
    expect(result.driftBookings).toBe(0);
    expect(result.completePass).toBe(false);
    expect(sendAlert).not.toHaveBeenCalled();
  });

  it("DEFERS on a degraded payload with an unreadable amountCredited", async () => {
    const db = makeDb({
      cronJobRun: null,
      stampedCreditNoteIdsByBooking: { bk_1: ["cn_1"] },
      netCentsByBooking: { bk_1: 12000 },
      bookings: [bookingRow("bk_1", "inv_1")],
      inFlightOpBookingPaymentIds: new Set(),
    });

    const result = await reconcileXeroCreditSync(CLUB_FORMAT_TEST, {
      db,
      minRecheckIntervalMs: 0,
      readInvoiceCreditAllocation: async () => ({
        found: true,
        amountCreditedCents: null,
        invoiceNumber: null,
        notes: [],
      }),
      sendAlert,
    });

    expect(result.deferredBookings).toBe(1);
    expect(result.driftBookings).toBe(0);
    expect(sendAlert).not.toHaveBeenCalled();
  });

  it("is idempotent: a re-run over an in-sync ledger reports the same zero drift", async () => {
    const state: FakeDbState = {
      cronJobRun: null,
      stampedCreditNoteIdsByBooking: { bk_1: ["cn_1"] },
      netCentsByBooking: { bk_1: 7500 },
      bookings: [bookingRow("bk_1", "inv_1")],
      inFlightOpBookingPaymentIds: new Set(),
    };
    const read = async () => invoiceRead(7500, [stampedNote(7500, "cn_1")]);

    const first = await reconcileXeroCreditSync(CLUB_FORMAT_TEST, {
      db: makeDb(state),
      minRecheckIntervalMs: 0,
      readInvoiceCreditAllocation: read,
      sendAlert,
    });
    const second = await reconcileXeroCreditSync(CLUB_FORMAT_TEST, {
      db: makeDb(state),
      minRecheckIntervalMs: 0,
      readInvoiceCreditAllocation: read,
      sendAlert,
    });

    expect(first).toEqual(second);
    expect(first.driftBookings).toBe(0);
    expect(sendAlert).not.toHaveBeenCalled();
  });

  it("throttles: a complete pass within the recheck interval skips real Xero work", async () => {
    const readInvoice = vi.fn(async () => invoiceRead(0));
    const db = makeDb({
      cronJobRun: {
        startedAt: new Date(),
        resultSummary: { completePass: true },
      },
      stampedCreditNoteIdsByBooking: { bk_1: ["cn_1"] },
      netCentsByBooking: { bk_1: 12000 },
      bookings: [],
      inFlightOpBookingPaymentIds: new Set(),
    });

    const result = await reconcileXeroCreditSync(CLUB_FORMAT_TEST, {
      db,
      minRecheckIntervalMs: 20 * 60 * 60 * 1000,
      readInvoiceCreditAllocation: readInvoice,
      sendAlert,
    });

    expect(result.skipped).toBe(true);
    expect(result.reason).toMatch(/throttled/i);
    expect(readInvoice).not.toHaveBeenCalled();
    expect(sendAlert).not.toHaveBeenCalled();
  });

  it("does NOT throttle when the last pass was incomplete (e.g. a prior Xero outage)", async () => {
    const readInvoice = vi.fn(async () =>
      invoiceRead(12000, [stampedNote(12000, "cn_1")])
    );
    const db = makeDb({
      cronJobRun: {
        startedAt: new Date(),
        resultSummary: { completePass: false },
      },
      stampedCreditNoteIdsByBooking: { bk_1: ["cn_1"] },
      netCentsByBooking: { bk_1: 12000 },
      bookings: [bookingRow("bk_1", "inv_1")],
      inFlightOpBookingPaymentIds: new Set(),
    });

    const result = await reconcileXeroCreditSync(CLUB_FORMAT_TEST, {
      db,
      minRecheckIntervalMs: 20 * 60 * 60 * 1000,
      readInvoiceCreditAllocation: readInvoice,
      sendAlert,
    });

    expect(result.skipped).toBe(false);
    expect(readInvoice).toHaveBeenCalledTimes(1);
    expect(result.checkedBookings).toBe(1);
  });

  it("ignores population bookings whose net applied credit is zero (fully clamped)", async () => {
    const readInvoice = vi.fn(async () => invoiceRead(0));
    const db = makeDb({
      cronJobRun: null,
      // A stamped booking whose negative applied row is fully offset by the
      // #1887 positive clamp offset — net zero, no live credit to reconcile.
      stampedCreditNoteIdsByBooking: { bk_1: ["cn_1"] },
      netCentsByBooking: { bk_1: 0 },
      bookings: [],
      inFlightOpBookingPaymentIds: new Set(),
    });

    const result = await reconcileXeroCreditSync(CLUB_FORMAT_TEST, {
      db,
      minRecheckIntervalMs: 0,
      readInvoiceCreditAllocation: readInvoice,
      sendAlert,
    });

    expect(result.scannedBookings).toBe(0);
    expect(result.completePass).toBe(true);
    expect(readInvoice).not.toHaveBeenCalled();
    expect(sendAlert).not.toHaveBeenCalled();
  });
});
