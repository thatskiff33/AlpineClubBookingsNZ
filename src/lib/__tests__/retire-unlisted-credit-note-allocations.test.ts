/**
 * #4447: a live credit note's inbound sync turns off allocation links for
 * invoices Xero no longer lists, and leaves the ones it still lists active.
 * The refunded-total recount sums active links, so a removed allocation that
 * stays active is still counted. #4449: a modification note's allocation write
 * decides its bank-transfer payment's refunded total under the Payment row.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NOTE_ALLOCATION_ROLE, ROLELESS_ALLOCATION_ROLE } from "@/lib/xero-clearing-allocations";

const mocks = vi.hoisted(() => ({
  createMany: vi.fn(),
  findMany: vi.fn(),
  findUnique: vi.fn(),
  lock: vi.fn(),
  transaction: vi.fn(),
  upsert: vi.fn(),
  decideLinked: vi.fn(),
  floor: vi.fn(),
  sendFloorAlert: vi.fn(),
  recordExcess: vi.fn(),
  refundedTotalStatus: vi.fn(),
  paymentsOfInvoices: vi.fn(),
  cardPayments: vi.fn(),
}));

// ALP-1230: no credit note to check here; `bank-refund-beside-its-note.realdb.test.ts` proves those.
vi.mock("@/lib/xero-inbound/note-only-beside-rows", async () => (await import("@/lib/__tests__/support/no-note-beside-rows")).noNoteBesideRows());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    xeroObjectLink: { findMany: mocks.findMany },
    $transaction: mocks.transaction,
  },
}));

vi.mock("@/lib/xero-sync", () => ({
  upsertXeroObjectLink: mocks.upsert,
}));

// #4449: the whole-total decision and its floor are pinned in their own suites.
vi.mock("@/lib/xero-inbound/linked-refunded-total", () => ({ decideLinkedRefundedTotalCents: mocks.decideLinked }));
vi.mock("@/lib/xero-inbound/credit-note-bank-transfer-floor", () => ({
  bankTransferFloorCents: mocks.floor,
  sendBankTransferFloorAlert: mocks.sendFloorAlert,
}));
// #5289 C: the one payment of an invoice is the settle's rule, pinned in bank-transfer-payment-of-invoice.test.ts;
// the note's links come through it as the store holds them, each with the payment its invoice names.
vi.mock("@/lib/xero-inbound/bank-transfer-payment-of-invoice", () => ({
  bankTransferPaymentIdsOfInvoices: mocks.paymentsOfInvoices,
  bankTransferPaymentsOfNoteAllocations: async (creditNoteId: string) => {
    const links: Array<{ metadata: { creditNoteId?: string; invoiceId?: string } }> = await mocks.findMany({ where: { xeroObjectType: "ALLOCATION", creditNoteId } });
    const withInvoice = links.flatMap((link) =>
      link.metadata.creditNoteId === creditNoteId && link.metadata.invoiceId ? [{ link, invoiceId: link.metadata.invoiceId }] : [],
    );
    const paymentIds: Map<string, string> = (await mocks.paymentsOfInvoices(withInvoice.map((entry) => entry.invoiceId))) ?? new Map();
    return withInvoice.map((entry) => ({ ...entry, paymentId: paymentIds.get(entry.invoiceId) ?? null }));
  },
}));
// #5562: the payments a note's allocations reach, on or off, pinned against PostgreSQL in voided-modification-note-card-recount.
vi.mock("@/lib/xero-inbound/shared-note-owner", () => ({ readCardPaymentsCountingNoteAllocations: mocks.cardPayments }));
// The one status rule (`refundedTotalStatus`) is pinned in xero-refunded-columns.test.ts and the recount's suite.
vi.mock("@/lib/xero-inbound/modification-note-refunds", () => ({ refundedTotalStatus: mocks.refundedTotalStatus }));
// #5561: what a lowered total leaves above the booking is pinned in uncounted-note-excess.test.ts.
vi.mock("@/lib/xero-inbound/uncounted-note-excess", () => ({ recordUncountedNoteExcess: mocks.recordExcess }));
vi.mock("@/lib/club-format-settings", () => ({ getClubFormat: vi.fn(async () => ({ timeZone: "Pacific/Auckland" })) }));

import {
  decideBankTransferRefundedTotal,
  directRecountPaymentIds,
  retireUnlistedCreditNoteAllocations,
  writeCurrentCreditNoteAllocation,
  writeCurrentCreditNoteAllocations,
  withHeldFloorAlerts,
} from "@/lib/xero-inbound/retire-unlisted-credit-note-allocations";
import { xeroCreditNoteSnapshotMetadata } from "@/lib/xero-refund-note-status";
import { getNextRefundedPaymentStatus } from "@/lib/xero-inbound/amounts";

const NOTE = "cn-removed-allocation";
const EARLY = "2026-06-30T11:00:00.000Z";
const LATE = "2026-06-30T12:00:00.000Z";

function snapshot(status: string, at: string) {
  return xeroCreditNoteSnapshotMetadata({ status, updatedDateUTC: new Date(at), total: 100 });
}

function allocation(invoiceId: string, amountCents: number, role: string, localModel = "Payment") {
  return {
    localModel,
    localId: localModel === "Payment" ? "pay-1" : "mod-1",
    xeroObjectType: "ALLOCATION",
    xeroObjectId: `alloc-${role}-${invoiceId}-${amountCents}`,
    xeroObjectNumber: null,
    xeroObjectUrl: `https://example.test/invoices/${invoiceId}`,
    role,
    metadata: { creditNoteId: NOTE, invoiceId, amountCents },
  };
}

describe("retireUnlistedCreditNoteAllocations (#4447)", () => {
  const kept = allocation("inv-1", 6_000, NOTE_ALLOCATION_ROLE);
  const removed = allocation("inv-2", 4_000, NOTE_ALLOCATION_ROLE);
  const removedRoleless = allocation("inv-2", 4_000, ROLELESS_ALLOCATION_ROLE, "BookingModification");

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<boolean>) =>
      fn({
        $executeRaw: mocks.lock,
        xeroObjectLink: { findUnique: mocks.findUnique },
      }),
    );
    mocks.findUnique.mockImplementation(async ({ where }: { where: { localModel_localId_xeroObjectType_xeroObjectId_role: { xeroObjectId: string } } }) => {
      const id = where.localModel_localId_xeroObjectType_xeroObjectId_role.xeroObjectId;
      const link = [kept, removed, removedRoleless].find((candidate) => candidate.xeroObjectId === id);
      return link ? { active: true, metadata: link.metadata } : null;
    });
    mocks.upsert.mockResolvedValue({});
    mocks.paymentsOfInvoices.mockResolvedValue(new Map());
  });

  function liveReading(at = LATE) {
    return { status: "AUTHORISED", readingMetadata: snapshot("AUTHORISED", at) };
  }

  async function retire(options: {
    status?: string;
    readingMetadata?: unknown;
    priorSnapshots?: unknown[];
    currentSnapshots?: unknown[];
    links?: unknown[];
    listed?: string[];
  }) {
    mocks.findMany.mockImplementation(async ({ where }: { where: { xeroObjectType?: string } }) => {
      if (where.xeroObjectType === "CREDIT_NOTE") return (options.currentSnapshots ?? []).map((metadata) => ({ metadata }));
      return options.links ?? [kept, removed, removedRoleless];
    });
    const { retired } = await retireUnlistedCreditNoteAllocations({
      creditNoteId: NOTE,
      isModificationNote: false,
      status: options.status ?? "AUTHORISED",
      readingMetadata: options.readingMetadata ?? snapshot("AUTHORISED", LATE),
      priorSnapshots: options.priorSnapshots ?? [],
      listedInvoiceIds: new Set(options.listed ?? ["inv-1"]),
    });
    return retired;
  }

  it("turns off the removed invoice's links and leaves the one Xero still lists", async () => {
    const otherNote = { ...removed, xeroObjectId: "alloc-other-note", metadata: { creditNoteId: "cn-other", invoiceId: "inv-2", amountCents: 4_000 } };
    await expect(retire({ links: [kept, removed, removedRoleless, otherNote] })).resolves.toBe(2);
    const retiredIds = mocks.upsert.mock.calls.map((call) => call[0].xeroObjectId);
    expect(retiredIds).toEqual([removed.xeroObjectId, removedRoleless.xeroObjectId]);
    for (const [link, options] of mocks.upsert.mock.calls) {
      expect(link).toMatchObject({ active: false, mergeMetadata: true, xeroObjectType: "ALLOCATION" });
      expect(link.metadata).toEqual({ providerUpdatedAt: LATE });
      expect(options).toEqual({ store: expect.anything() });
    }
    expect(mocks.lock).toHaveBeenCalledTimes(2);
  });

  it("keeps an older amount on an invoice the reading still lists", async () => {
    const olderAmount = allocation("inv-1", 1_000, NOTE_ALLOCATION_ROLE);
    await expect(retire({ links: [kept, olderAmount, removed], listed: ["inv-1"] })).resolves.toBe(1);
    expect(mocks.upsert.mock.calls.map((call) => call[0].xeroObjectId)).toEqual([removed.xeroObjectId]);
  });

  it.each(["VOIDED", "DELETED"])("a %s reading of a note that is not a modification note turns nothing off", async (status) => {
    await expect(retire({ status, links: [removed] })).resolves.toBe(0);
    expect(mocks.findMany).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("a live reading a stored void already beat turns nothing off", async () => {
    await expect(retire({ priorSnapshots: [snapshot("VOIDED", LATE)], readingMetadata: snapshot("AUTHORISED", EARLY) })).resolves.toBe(0);
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.findMany.mock.calls.some((call) => call[0].where.xeroObjectType === "ALLOCATION")).toBe(false);
  });

  it("a live reading older than the stored snapshot turns nothing off", async () => {
    await expect(
      retire({ priorSnapshots: [snapshot("PAID", LATE)], readingMetadata: snapshot("AUTHORISED", EARLY), links: [removed] }),
    ).resolves.toBe(0);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("a link a newer reading already stamped is left active", async () => {
    mocks.findUnique.mockResolvedValue({ active: true, metadata: { ...removed.metadata, providerUpdatedAt: LATE } });
    await expect(retire({ ...liveReading(EARLY), links: [removed], listed: [] })).resolves.toBe(0);
    expect(mocks.lock).toHaveBeenCalledTimes(1);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("an older stamp on the removed invoice is turned off", async () => {
    mocks.findUnique.mockResolvedValue({ active: true, metadata: { ...removed.metadata, providerUpdatedAt: EARLY } });
    await expect(retire({ ...liveReading(LATE), links: [removed], listed: [] })).resolves.toBe(1);
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ xeroObjectId: removed.xeroObjectId, active: false, mergeMetadata: true }),
      expect.objectContaining({ store: expect.anything() }),
    );
  });

  it("an equal stamp still turns the removed invoice off", async () => {
    mocks.findUnique.mockResolvedValue({ active: true, metadata: { ...removed.metadata, providerUpdatedAt: LATE } });
    await expect(retire({ ...liveReading(LATE), links: [removed], listed: [] })).resolves.toBe(1);
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
  });
});

describe("writeCurrentCreditNoteAllocation (#4447)", () => {
  const removed = allocation("inv-2", 4_000, NOTE_ALLOCATION_ROLE);

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createMany.mockResolvedValue({ count: 0 });
    mocks.upsert.mockResolvedValue({});
    mocks.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<boolean>) =>
      fn({
        $executeRaw: mocks.lock,
        xeroObjectLink: { findUnique: mocks.findUnique, createMany: mocks.createMany },
      }),
    );
  });

  it("does not turn a removed allocation back on when this reading is older", async () => {
    mocks.findUnique.mockResolvedValue({
      active: false,
      metadata: { ...removed.metadata, providerUpdatedAt: LATE },
    });
    await expect(
      writeCurrentCreditNoteAllocation({
        ...removed,
        metadata: { ...removed.metadata, providerUpdatedAt: EARLY },
      }),
    ).resolves.toEqual({ written: false, floorAlert: null, leftUnproven: false });
    expect(mocks.createMany).toHaveBeenCalledTimes(1);
    expect(mocks.lock).toHaveBeenCalledTimes(1);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("records the allocation again when this reading is the newer one", async () => {
    mocks.findUnique.mockResolvedValue({
      active: false,
      metadata: { ...removed.metadata, providerUpdatedAt: EARLY },
    });
    const link = { ...removed, metadata: { ...removed.metadata, providerUpdatedAt: LATE } };
    await expect(writeCurrentCreditNoteAllocation(link)).resolves.toEqual({ written: true, floorAlert: null, leftUnproven: false });
    expect(mocks.upsert).toHaveBeenCalledWith(link, { store: expect.anything() });
  });
});

describe("the allocation write decides its bank-transfer payment's refunded total under the Payment row (#4449)", () => {
  const link = allocation("inv-1", 10_000, NOTE_ALLOCATION_ROLE, "BookingModification");
  const steps: string[] = [];
  // The guarded claim (`updateMany` on the row as re-read under its lock).
  const paymentUpdate = vi.fn();
  const paymentFindUnique = vi.fn();
  const STORED_AT = new Date("2026-06-30T00:00:00.000Z");
  const payment = {
    id: "pay-1",
    bookingId: "booking-1",
    amountCents: 30_000,
    refundedAmountCents: 5_000,
    status: "PARTIALLY_REFUNDED",
    source: "INTERNET_BANKING",
    xeroInvoiceId: "inv-1",
    updatedAt: STORED_AT,
    booking: { organiserSettled: false },
  };
  const target = { payment: { id: "pay-1", invoiceId: "inv-1", creditNoteId: NOTE } };
  const asRead = { id: "pay-1", status: "PARTIALLY_REFUNDED", refundedAmountCents: 5_000, updatedAt: STORED_AT };
  const movedOn = () => (paymentUpdate.mock.calls[0]?.[0] as { data: { updatedAt: Date } }).data.updatedAt;

  beforeEach(() => {
    vi.clearAllMocks();
    steps.length = 0;
    mocks.lock.mockImplementation(async (sql: TemplateStringsArray) => {
      steps.push(sql.join("?").includes('FROM "Payment"') ? "lock Payment" : "lock allocation");
      return 1;
    });
    mocks.createMany.mockImplementation(async () => {
      steps.push("reserve allocation");
      return { count: 0 };
    });
    mocks.findUnique.mockResolvedValue(null);
    mocks.upsert.mockImplementation(async () => {
      steps.push("write allocation");
      return {};
    });
    paymentFindUnique.mockResolvedValue(payment);
    mocks.paymentsOfInvoices.mockResolvedValue(new Map([["inv-1", "pay-1"]]));
    paymentUpdate.mockResolvedValue({ count: 1 });
    mocks.decideLinked.mockImplementation(async () => {
      steps.push("decide");
      return new Map([["pay-1", { cents: 15_000, correctionCents: 0 }]]);
    });
    mocks.floor.mockImplementation(async (_tx: unknown, input: { xeroDerivedCents: number }) => ({ cents: input.xeroDerivedCents, alert: null }));
    mocks.refundedTotalStatus.mockImplementation(async (row: { status: string; amountCents: number }, cents: number) => ({
      status: getNextRefundedPaymentStatus(row.status, row.amountCents, cents),
      unprovenUnrefund: null,
    }));
    mocks.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        $executeRaw: mocks.lock,
        xeroObjectLink: { findUnique: mocks.findUnique, createMany: mocks.createMany },
        payment: { findUnique: paymentFindUnique, updateMany: paymentUpdate },
      }),
    );
  });

  it("MUTATION (INV-LOCK-002): locks the Payment row before the allocation row, and decides the total after the write", async () => {
    await expect(writeCurrentCreditNoteAllocation(link, target)).resolves.toEqual({ written: true, floorAlert: null, leftUnproven: false });
    expect(steps).toEqual(["lock Payment", "reserve allocation", "lock allocation", "write allocation", "decide"]);
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ maxWait: expect.any(Number) }));
  });

  it("MUTATION: sets the whole total its links decide, never an increment on the stored one", async () => {
    await writeCurrentCreditNoteAllocation(link, target);
    expect(mocks.decideLinked).toHaveBeenCalledWith(expect.anything(), [payment]);
    expect(paymentUpdate).toHaveBeenCalledWith({ where: asRead, data: { refundedAmountCents: 15_000, updatedAt: expect.any(Date) } });
  });

  it("MUTATION (#4449 item 5): a written link with the total unchanged still moves updatedAt, so a recount that read the links before it loses its claim", async () => {
    mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 5_000, correctionCents: 0 }]]));
    await writeCurrentCreditNoteAllocation(link, target);
    expect(paymentUpdate).toHaveBeenCalledWith({ where: asRead, data: { updatedAt: expect.any(Date) } });
    // Forward, even on the frozen test clock that stamped the row.
    expect(movedOn().getTime()).toBeGreaterThan(STORED_AT.getTime());
  });

  it("writes nothing to the payment when the link was not written and the total and status stand", async () => {
    mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 5_000, correctionCents: 0 }]]));
    // A newer stamp already on the row: this reading writes no link.
    mocks.findUnique.mockResolvedValue({ active: true, metadata: snapshot("AUTHORISED", "2099-01-01T00:00:00.000Z") });
    await expect(writeCurrentCreditNoteAllocation({ ...link, metadata: { ...link.metadata, ...snapshot("AUTHORISED", EARLY) } }, target)).resolves.toEqual({ written: false, floorAlert: null, leftUnproven: false });
    expect(paymentUpdate).not.toHaveBeenCalled();
  });

  it("returns the floor's alert for the caller to send after the commit (INV-ADDPAY-021)", async () => {
    const alert = { paymentId: "pay-1", bookingId: "booking-1", creditNoteId: NOTE, creditNoteNumber: null, xeroDerivedCents: 15_000, floorCents: 20_000 };
    mocks.floor.mockResolvedValue({ cents: 20_000, alert });
    await expect(writeCurrentCreditNoteAllocation(link, target)).resolves.toEqual({ written: true, floorAlert: alert, leftUnproven: false });
    expect(mocks.floor).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ creditNoteId: NOTE, xeroDerivedCents: 15_000 }));
    expect(mocks.sendFloorAlert).not.toHaveBeenCalled();
  });

  it("MUTATION (#4449 verify, low 2): a write held at the floor returns its alert whether or not it moves the total", async () => {
    // $50 recorded on the payment, its note still in the outbox: the stored total and the detail are $50, Xero shows $0.
    const alert = { paymentId: "pay-1", bookingId: "booking-1", creditNoteId: NOTE, creditNoteNumber: null, xeroDerivedCents: 0, floorCents: 5_000 };
    mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 0, correctionCents: 0 }]]));
    mocks.floor.mockResolvedValue({ cents: 5_000, alert });
    await expect(writeCurrentCreditNoteAllocation(link, target)).resolves.toEqual({ written: true, floorAlert: alert, leftUnproven: false });
  });

  it("the sync's writes hold their alerts for after its recount, which sends only those for payments it did not decide", async () => {
    const alert = { paymentId: "pay-1", bookingId: "booking-1", creditNoteId: NOTE, creditNoteNumber: null, xeroDerivedCents: 0, floorCents: 5_000 };
    mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 0, correctionCents: 0 }]]));
    mocks.floor.mockResolvedValue({ cents: 5_000, alert });
    // The recount decided pay-1 and alerted it: nothing more.
    await withHeldFloorAlerts(async (held) => {
      await writeCurrentCreditNoteAllocations([link], { isModificationNote: true, heldFloorAlerts: held.alerts });
      expect(held.alerts).toEqual([alert]);
      held.recountedPaymentIds = new Set(["pay-1"]);
    });
    expect(mocks.sendFloorAlert).not.toHaveBeenCalled();
    // A payment the recount did not decide: the write's alert, once.
    await withHeldFloorAlerts(async (held) => {
      await writeCurrentCreditNoteAllocations([link], { isModificationNote: true, heldFloorAlerts: held.alerts });
      held.recountedPaymentIds = new Set(["pay-other"]);
    });
    expect(mocks.sendFloorAlert).toHaveBeenCalledTimes(1);
    expect(mocks.sendFloorAlert).toHaveBeenCalledWith(alert, expect.anything());
  });

  it("MUTATION (#3911): a write that left its payment with no proof of capture hands it to the sync's recount; one that decided a status does not", async () => {
    mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 0, correctionCents: 0 }]]));
    mocks.refundedTotalStatus.mockResolvedValueOnce({ status: null, unprovenUnrefund: "no-payment-records" });
    const unproven: string[] = [];
    await writeCurrentCreditNoteAllocations([link], { isModificationNote: true, unprovenPaymentIds: unproven });
    expect(unproven).toEqual(["pay-1"]);

    const proven: string[] = [];
    await writeCurrentCreditNoteAllocations([link], { isModificationNote: true, unprovenPaymentIds: proven });
    expect(proven).toEqual([]);
  });

  it("MUTATION (#4449 verify 3): a sync that throws still sends its held alerts, and the send never masks the error", async () => {
    const alert = { paymentId: "pay-1", bookingId: "booking-1", creditNoteId: NOTE, creditNoteNumber: null, xeroDerivedCents: 0, floorCents: 5_000 };
    mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 0, correctionCents: 0 }]]));
    mocks.floor.mockResolvedValue({ cents: 5_000, alert });
    const failure = new Error("the recount failed");
    await expect(
      withHeldFloorAlerts(async (held) => {
        await writeCurrentCreditNoteAllocations([link], { isModificationNote: true, heldFloorAlerts: held.alerts });
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(mocks.sendFloorAlert).toHaveBeenCalledTimes(1);
    // A send that itself fails is logged, and the sync's own error still propagates.
    mocks.sendFloorAlert.mockRejectedValueOnce(new Error("mail down"));
    await expect(
      withHeldFloorAlerts(async (held) => {
        await writeCurrentCreditNoteAllocations([link], { isModificationNote: true, heldFloorAlerts: held.alerts });
        throw failure;
      }),
    ).rejects.toBe(failure);
  });

  it("MUTATION (#5251 one alert per payment): alerts held before the sync's writes join them, and a payment held twice is alerted once, with the last", async () => {
    const early = { paymentId: "pay-1", bookingId: "booking-1", creditNoteId: NOTE, creditNoteNumber: null, xeroDerivedCents: 0, floorCents: 9_000 };
    const other = { ...early, paymentId: "pay-2" };
    const alert = { ...early, floorCents: 5_000 };
    mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 0, correctionCents: 0 }]]));
    mocks.floor.mockResolvedValue({ cents: 5_000, alert });
    // The note's status writes held `early` and `other` before the allocation writes ran.
    await withHeldFloorAlerts(async (held) => {
      await writeCurrentCreditNoteAllocations([link], { isModificationNote: true, heldFloorAlerts: held.alerts });
    }, [early, other]);
    expect(mocks.sendFloorAlert.mock.calls.map(([sent]) => sent)).toEqual([alert, other]);
  });

  it("MUTATION (removed payments recounted, #5289 A): a cancelled reading hands the recount the payments its removal decided; a live one does not", () => {
    const input = { linkedPaymentIds: ["pay-linked"], voidedMirrorPaymentIds: ["pay-mirror", "pay-linked"], removedPaymentIds: ["pay-removed", "pay-mirror"] };
    expect(directRecountPaymentIds({ ...input, status: "VOIDED" })).toEqual(["pay-linked", "pay-mirror", "pay-removed"]);
    expect(directRecountPaymentIds({ ...input, status: "DELETED" })).toEqual(["pay-linked", "pay-mirror", "pay-removed"]);
    // A live removal's payment is found by the note's own allocations (`resolveModificationRefundAmountsByPaymentId`).
    expect(directRecountPaymentIds({ ...input, status: "AUTHORISED" })).toEqual(["pay-linked", "pay-mirror"]);
    // The note links no payment: the removal's are the only ids the recount is given.
    expect(directRecountPaymentIds({ linkedPaymentIds: [], voidedMirrorPaymentIds: [], removedPaymentIds: ["pay-removed"], status: "VOIDED" })).toEqual(["pay-removed"]);
  });

  it("MUTATION (#3911): a removal that left a payment with no proof of capture hands it to the recount, live reading or not", () => {
    const input = { linkedPaymentIds: ["pay-linked"], voidedMirrorPaymentIds: [], removedPaymentIds: ["pay-removed"], unprovenPaymentIds: ["pay-removed"] };
    expect(directRecountPaymentIds({ ...input, status: "AUTHORISED" })).toEqual(["pay-linked", "pay-removed"]);
    expect(directRecountPaymentIds({ ...input, status: "VOIDED" })).toEqual(["pay-linked", "pay-removed"]);
  });

  it("with no holder, a write held at the floor sends its alert itself, once", async () => {
    const alert = { paymentId: "pay-1", bookingId: "booking-1", creditNoteId: NOTE, creditNoteNumber: null, xeroDerivedCents: 0, floorCents: 2_000 };
    mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 0, correctionCents: 0 }]]));
    mocks.floor.mockResolvedValue({ cents: 2_000, alert });
    await writeCurrentCreditNoteAllocations([link], { isModificationNote: true });
    expect(mocks.sendFloorAlert).toHaveBeenCalledTimes(1);
    expect(mocks.sendFloorAlert).toHaveBeenCalledWith(alert, expect.anything());
  });

  it("a total falling to nothing on a payment never captured returns it to its uncaptured state", async () => {
    mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 0, correctionCents: 0 }]]));
    mocks.refundedTotalStatus.mockResolvedValue({ status: "PENDING", unprovenUnrefund: null });
    await writeCurrentCreditNoteAllocation(link, target);
    expect(mocks.refundedTotalStatus).toHaveBeenCalledWith(payment, 0, expect.anything());
    expect(paymentUpdate).toHaveBeenCalledWith({ where: asRead, data: { refundedAmountCents: 0, status: "PENDING", updatedAt: expect.any(Date) } });
  });

  // #3911: this write holds the Payment row, so it cannot take lock(1) to ask the organiser's settlement. It never guesses.
  it.each(["organiser-settled-child", "no-payment-records"] as const)(
    "MUTATION (#3911): a total falling to nothing with no proof of capture (%s) writes the figure and leaves the status to the recount",
    async (unprovenUnrefund) => {
      mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 0, correctionCents: 0 }]]));
      mocks.refundedTotalStatus.mockResolvedValue({ status: null, unprovenUnrefund });
      await expect(writeCurrentCreditNoteAllocation(link, target)).resolves.toEqual({ written: true, floorAlert: null, leftUnproven: true });
      expect(paymentUpdate).toHaveBeenCalledWith({ where: asRead, data: { refundedAmountCents: 0, updatedAt: expect.any(Date) } });
    },
  );

  it("MUTATION (guarded claim): a claim lost under the Payment row lock throws, rolling the allocation write back with it", async () => {
    paymentUpdate.mockResolvedValue({ count: 0 });
    await expect(writeCurrentCreditNoteAllocation(link, target)).rejects.toThrow(/claim lost/);
    expect(mocks.recordExcess).not.toHaveBeenCalled();
  });

  it("MUTATION (#5561, INV-PAY-180): a won claim hands the payment as read, the total decided and the note to the excess marker, in the same transaction", async () => {
    mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 0, correctionCents: 0 }]]));
    await writeCurrentCreditNoteAllocation(link, target);
    expect(mocks.recordExcess).toHaveBeenCalledTimes(1);
    expect(mocks.recordExcess).toHaveBeenCalledWith(expect.objectContaining({ $executeRaw: mocks.lock }), {
      payment,
      decided: expect.objectContaining({ refundedAmountCents: 0, unprovenUnrefund: null }),
      creditNoteId: NOTE,
    });
  });

  it("decides nothing for a payment that is not a bank transfer", async () => {
    paymentFindUnique.mockResolvedValue({ ...payment, source: "STRIPE" });
    await writeCurrentCreditNoteAllocation(link, target);
    expect(mocks.decideLinked).not.toHaveBeenCalled();
    expect(paymentUpdate).not.toHaveBeenCalled();
  });

  it("MUTATION (#4449 item 6, #5289 C): decides nothing once the invoice no longer names this one payment by the settle's rule, re-read under the lock", async () => {
    // A second payment now matches the invoice, or the payment's invoice moved: the rule names none, or another.
    mocks.paymentsOfInvoices.mockResolvedValue(new Map());
    await writeCurrentCreditNoteAllocation(link, target);
    expect(mocks.paymentsOfInvoices).toHaveBeenCalledWith(["inv-1"], expect.objectContaining({ payment: expect.anything() }));
    mocks.paymentsOfInvoices.mockResolvedValue(new Map([["inv-1", "pay-other"]]));
    await writeCurrentCreditNoteAllocation(link, target);
    expect(mocks.decideLinked).not.toHaveBeenCalled();
    expect(paymentUpdate).not.toHaveBeenCalled();
  });

  it("MUTATION (#5289 C): decides a payment named only by its invoice link, with no invoice id of its own stamped", async () => {
    paymentFindUnique.mockResolvedValue({ ...payment, xeroInvoiceId: null });
    await writeCurrentCreditNoteAllocation(link, target);
    expect(mocks.decideLinked).toHaveBeenCalledWith(expect.anything(), [{ ...payment, xeroInvoiceId: null }]);
    expect(paymentUpdate).toHaveBeenCalledWith({ where: asRead, data: { refundedAmountCents: 15_000, updatedAt: expect.any(Date) } });
  });

  describe("a payment the note's own refund link names (#5678, INV-PAY-189)", () => {
    const tx = { payment: { findUnique: paymentFindUnique, updateMany: paymentUpdate } } as unknown as Parameters<typeof decideBankTransferRefundedTotal>[0];
    const named = { id: "pay-1", invoiceId: null, creditNoteId: NOTE };

    it("MUTATION: is decided though no invoice names it, and no invoice is asked about", async () => {
      paymentFindUnique.mockResolvedValue({ ...payment, xeroInvoiceId: null });
      mocks.paymentsOfInvoices.mockResolvedValue(new Map());
      await decideBankTransferRefundedTotal(tx, named, true);
      expect(mocks.paymentsOfInvoices).not.toHaveBeenCalled();
      expect(paymentUpdate).toHaveBeenCalledWith({ where: asRead, data: { refundedAmountCents: 15_000, updatedAt: expect.any(Date) } });
    });

    it("is left alone when it was paid by card: a note never moves a card payment's total", async () => {
      paymentFindUnique.mockResolvedValue({ ...payment, source: "STRIPE" });
      await decideBankTransferRefundedTotal(tx, named, true);
      expect(mocks.decideLinked).not.toHaveBeenCalled();
      expect(paymentUpdate).not.toHaveBeenCalled();
    });
  });

  it("with no payment named, locks no Payment row and decides nothing", async () => {
    await writeCurrentCreditNoteAllocation(link);
    expect(steps).toEqual(["reserve allocation", "lock allocation", "write allocation"]);
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), undefined);
  });

  describe("writeCurrentCreditNoteAllocations", () => {
    it("MUTATION: names the one bank-transfer payment of a modification note's invoice, and sends the floor alerts after the writes", async () => {
      const alert = { paymentId: "pay-1", bookingId: "booking-1", creditNoteId: NOTE, creditNoteNumber: null, xeroDerivedCents: 15_000, floorCents: 20_000 };
      mocks.floor.mockResolvedValue({ cents: 20_000, alert });
        await writeCurrentCreditNoteAllocations([link], { isModificationNote: true });
      expect(mocks.paymentsOfInvoices).toHaveBeenCalledWith(["inv-1"]);
      expect(steps[0]).toBe("lock Payment");
      expect(mocks.sendFloorAlert).toHaveBeenCalledWith(alert, expect.anything());
    });

    it("names none on an invoice the settle's rule names no single bank-transfer payment for", async () => {
      mocks.paymentsOfInvoices.mockResolvedValue(new Map());
      await writeCurrentCreditNoteAllocations([link], { isModificationNote: true });
      expect(steps).not.toContain("lock Payment");
    });

    it("names none for a note that is not a modification note, and does not ask", async () => {
      await writeCurrentCreditNoteAllocations([link], { isModificationNote: false });
      expect(mocks.paymentsOfInvoices).not.toHaveBeenCalled();
      expect(steps).not.toContain("lock Payment");
      expect(mocks.sendFloorAlert).not.toHaveBeenCalled();
    });
  });

  describe("retireUnlistedCreditNoteAllocations (#4449 item 4)", () => {
    const removedLink = allocation("inv-1", 10_000, NOTE_ALLOCATION_ROLE, "BookingModification");
    /** `status: null` is a reading that carries none. */
    function retireRemoved(isModificationNote: boolean, status: string | null = "AUTHORISED") {
      mocks.findMany.mockImplementation(async ({ where }: { where: { xeroObjectType?: string } }) =>
        where.xeroObjectType === "CREDIT_NOTE" ? [] : [removedLink],
      );
      mocks.findUnique.mockResolvedValue({ active: true, metadata: removedLink.metadata });
      return retireUnlistedCreditNoteAllocations({
        creditNoteId: NOTE,
        isModificationNote,
        status: status ?? undefined,
        readingMetadata: xeroCreditNoteSnapshotMetadata({ status: status ?? undefined, updatedDateUTC: new Date(LATE), total: 100 }),
        priorSnapshots: [],
        listedInvoiceIds: new Set(status === "AUTHORISED" ? [] : ["inv-1"]),
      });
    }

    it("MUTATION: a modification note's removal takes the Payment row first and decides the total, as its write does", async () => {
      mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 0, correctionCents: 0 }]]));
      await expect(retireRemoved(true)).resolves.toEqual({ retired: 1, decidedPaymentIds: ["pay-1"], cardPaymentIds: [], unprovenPaymentIds: [] });
      expect(steps).toEqual(["lock Payment", "lock allocation", "write allocation"]);
      expect(paymentUpdate).toHaveBeenCalledWith({ where: asRead, data: { refundedAmountCents: 0, status: "SUCCEEDED", updatedAt: expect.any(Date) } });
      // A live reading hands the recount no allocated payment: the note still counts where it is allocated.
      expect(mocks.cardPayments).not.toHaveBeenCalled();
    });

    it("#4449 verify, nit 3: a removal's floor alert names its note, read from the link before the removal rewrites it", async () => {
      mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 0, correctionCents: 0 }]]));
      mocks.floor.mockImplementation(async (_tx: unknown, input: { creditNoteId: string | null; xeroDerivedCents: number }) => ({
        cents: 2_000,
        alert: { paymentId: "pay-1", bookingId: "booking-1", creditNoteId: input.creditNoteId, creditNoteNumber: null, xeroDerivedCents: input.xeroDerivedCents, floorCents: 2_000 },
      }));
      await expect(retireRemoved(true)).resolves.toMatchObject({ retired: 1 });
      expect(mocks.floor).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ creditNoteId: NOTE }));
      expect(mocks.sendFloorAlert).toHaveBeenCalledWith(expect.objectContaining({ creditNoteId: NOTE }), expect.anything());
    });

    it("MUTATION (#3911): a live reading's removal that left its payment with no proof of capture returns it for the recount to decide", async () => {
      mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 0, correctionCents: 0 }]]));
      mocks.refundedTotalStatus.mockResolvedValue({ status: null, unprovenUnrefund: "organiser-settled-child" });
      await expect(retireRemoved(true)).resolves.toEqual({ retired: 1, decidedPaymentIds: ["pay-1"], cardPaymentIds: [], unprovenPaymentIds: ["pay-1"] });
      expect(paymentUpdate).toHaveBeenCalledWith({ where: asRead, data: { refundedAmountCents: 0, updatedAt: expect.any(Date) } });
    });

    it("any other note's removal takes the allocation row only", async () => {
      await expect(retireRemoved(false)).resolves.toEqual({ retired: 1, decidedPaymentIds: [], cardPaymentIds: [], unprovenPaymentIds: [] });
      expect(steps).toEqual(["lock allocation", "write allocation"]);
      expect(paymentUpdate).not.toHaveBeenCalled();
    });

    it.each(["VOIDED", "DELETED"])("MUTATION (#5289 A, D1): a %s reading of a modification note lists nothing: every active link goes off under its payment's Payment row, the total decided", async (status) => {
      mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 0, correctionCents: 0 }]]));
      // #5562: every card payment the note's allocations reached, read after the removal.
      mocks.cardPayments.mockImplementationOnce(async () => {
        steps.push("read card payments");
        return ["pay-card"];
      });
      // Even an invoice the cancelled reading still named stays listed for nothing.
      await expect(retireRemoved(true, status)).resolves.toEqual({ retired: 1, decidedPaymentIds: ["pay-1"], cardPaymentIds: ["pay-card"], unprovenPaymentIds: [] });
      expect(mocks.cardPayments).toHaveBeenCalledWith(NOTE, expect.anything());
      expect(steps).toEqual(["lock Payment", "lock allocation", "write allocation", "read card payments"]);
      expect(mocks.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ xeroObjectId: removedLink.xeroObjectId, active: false, metadata: { providerUpdatedAt: LATE }, mergeMetadata: true }),
        { store: expect.anything() },
      );
      expect(paymentUpdate).toHaveBeenCalledWith({ where: asRead, data: { refundedAmountCents: 0, status: "SUCCEEDED", updatedAt: expect.any(Date) } });
    });

    it("MUTATION (#5289 A): a reading with no status is not a cancelled one: it turns nothing off and decides no total", async () => {
      await expect(retireRemoved(true, null)).resolves.toEqual({ retired: 0, decidedPaymentIds: [], cardPaymentIds: [], unprovenPaymentIds: [] });
      expect(mocks.findMany).not.toHaveBeenCalled();
      expect(steps).toEqual([]);
      expect(mocks.upsert).not.toHaveBeenCalled();
      expect(paymentUpdate).not.toHaveBeenCalled();
    });
  });
});
