import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #4449 verify, nit 4: the credit-note allocation write and its removal run
 * through the REAL columns step - the real bank-transfer floor
 * (`bankTransferFloorCents`, `INV-ADDPAY-021`) and the real refunded-total
 * status rule (`refundedTotalStatus`, #3979) - on a faked transaction. Only
 * the links' figure (`decideLinkedRefundedTotalCents`, pinned in its own
 * suites) and the link funnel are stubbed. The real-database removal races
 * are in `kept-settle-queued-cancel.realdb.test.ts`.
 */

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  linkFindMany: vi.fn(),
  upsert: vi.fn(),
  decideLinked: vi.fn(),
  sendFloorAlert: vi.fn(),
}));

vi.mock("@/lib/xero-inbound/note-only-beside-rows", async () => (await import("./support/no-note-beside-rows")).noNoteBesideRows());
vi.mock("@/lib/prisma", () => ({
  prisma: { $transaction: mocks.transaction, xeroObjectLink: { findMany: mocks.linkFindMany } },
}));
vi.mock("@/lib/xero-sync", () => ({ upsertXeroObjectLink: mocks.upsert }));
vi.mock("@/lib/xero-inbound/linked-refunded-total", () => ({ decideLinkedRefundedTotalCents: mocks.decideLinked }));
vi.mock("@/lib/xero-inbound/credit-note-bank-transfer-floor", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-inbound/credit-note-bank-transfer-floor")),
  sendBankTransferFloorAlert: mocks.sendFloorAlert,
}));
// #5289 C: the invoice names pay-1 by the settle's rule (pinned in its own suite), before the lock and under it.
vi.mock("@/lib/xero-inbound/bank-transfer-payment-of-invoice", async (importOriginal) => ({
  // The real one-invoice-per-payment rule, so the shared figure reads as the writers do.
  decisionInvoiceIdsOf: ((await importOriginal()) as typeof import("@/lib/xero-inbound/bank-transfer-payment-of-invoice")).decisionInvoiceIdsOf,
  bankTransferPaymentIdsOfInvoices: async (invoiceIds: string[]) => new Map(invoiceIds.filter((id) => id === "inv-1").map((id) => [id, "pay-1"])),
  // #5466: which payment an invoice names, by the same rule.
  paymentsOfInvoices: async (invoiceIds: string[]) => new Map(invoiceIds.filter((id) => id === "inv-1").map((id) => [id, "pay-1"])),
  bankTransferPaymentsOfNoteAllocations: async () => [{ link: allocation, invoiceId: "inv-1", paymentId: "pay-1" }],
}));
vi.mock("@/lib/club-format-settings", () => ({ getClubFormat: vi.fn(async () => ({ timeZone: "Pacific/Auckland" })) }));
vi.mock("@/lib/logger", () => ({ default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { retireUnlistedCreditNoteAllocations, writeCurrentCreditNoteAllocations } from "@/lib/xero-inbound/retire-unlisted-credit-note-allocations";
import { NOTE_ALLOCATION_ROLE } from "@/lib/xero-clearing-allocations";
import { xeroCreditNoteSnapshotMetadata } from "@/lib/xero-refund-note-status";

const NOTE = "cn-correction";
const STORED_AT = new Date("2026-06-30T00:00:00.000Z");
const allocation = {
  localModel: "BookingModification",
  localId: "mod-1",
  xeroObjectType: "ALLOCATION",
  xeroObjectId: "alloc-1",
  role: NOTE_ALLOCATION_ROLE,
  metadata: { creditNoteId: NOTE, invoiceId: "inv-1", amountCents: 3_000 },
};

/** A bank transfer invoiced at $300 and never paid (its PRIMARY row PENDING), $30 counted refunded by an older fold. */
function arrange(input: { refundedAmountCents: number; status: string; detailCents: number; queuedRefundNote?: boolean }) {
  const payment = {
    id: "pay-1",
    bookingId: "booking-1",
    amountCents: 30_000,
    refundedAmountCents: input.refundedAmountCents,
    status: input.status,
    source: "INTERNET_BANKING",
    xeroInvoiceId: "inv-1",
    updatedAt: STORED_AT,
    booking: { organiserSettled: false },
  };
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const tx = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    xeroObjectLink: {
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
      findUnique: vi.fn().mockResolvedValue({ active: true, metadata: allocation.metadata }),
      // The floor's voided-note check: no refund note on the payment.
      findMany: vi.fn().mockResolvedValue([]),
    },
    payment: {
      findUnique: vi.fn().mockResolvedValue(payment),
      // #5561: the excess marker's own read; the transfer was never captured, so it records nothing.
      findUniqueOrThrow: vi.fn().mockResolvedValue({ changeFeeCents: 0, xeroInvoiceNumber: "INV-1", booking: { status: "PAYMENT_PENDING", finalPriceCents: 20_000 }, transactions: [{ status: "PENDING" }] }),
      updateMany,
    },
    // #5289 D: the floor's queued refund-note check; `queuedRefundNote` names one waiting in the outbox.
    xeroSyncOperation: { findFirst: vi.fn().mockResolvedValue(input.queuedRefundNote ? { id: "op-refund-note" } : null) },
    bookingModification: { findMany: vi.fn().mockResolvedValue([]) }, // ALP-1230: no edit's own note is waiting
    paymentTransaction: {
      aggregate: vi.fn().mockResolvedValue({ _sum: { refundedAmountCents: input.detailCents } }),
      findMany: vi.fn().mockResolvedValue([{ kind: "PRIMARY", status: "PENDING", createdAt: new Date("2026-06-01T00:00:00.000Z"), insertionSeq: 1 }]),
    },
  };
  mocks.transaction.mockImplementation(async (fn: (client: unknown) => Promise<unknown>) => fn(tx));
  mocks.linkFindMany.mockImplementation(async ({ where }: { where: { xeroObjectType?: string } }) =>
    where.xeroObjectType === "CREDIT_NOTE" ? [] : [allocation],
  );
  return { updateMany };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.upsert.mockResolvedValue({});
});

describe("the allocation write and its removal through the real floor and status rule (#4449)", () => {
  it("MUTATION (#3979): removing the correction's allocation returns a never-captured payment to its uncaptured status, total 0", async () => {
    const { updateMany } = arrange({ refundedAmountCents: 3_000, status: "PARTIALLY_REFUNDED", detailCents: 0 });
    mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 0, correctionCents: 0 }]]));

    await expect(
      retireUnlistedCreditNoteAllocations({
        creditNoteId: NOTE,
        isModificationNote: true,
        status: "AUTHORISED",
        readingMetadata: xeroCreditNoteSnapshotMetadata({ status: "AUTHORISED", updatedDateUTC: new Date("2026-06-30T12:00:00.000Z"), total: 30 }),
        priorSnapshots: [],
        listedInvoiceIds: new Set(),
      }),
    ).resolves.toEqual({ retired: 1, decidedPaymentIds: ["pay-1"], cardPaymentIds: [], unprovenPaymentIds: [] });

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "pay-1", status: "PARTIALLY_REFUNDED", refundedAmountCents: 3_000, updatedAt: STORED_AT },
      data: { refundedAmountCents: 0, status: "PENDING", updatedAt: expect.any(Date) },
    });
    expect(mocks.sendFloorAlert).not.toHaveBeenCalled();
  });

  it("writing the allocation sets the total the links decide, and the status the rule gives it", async () => {
    const { updateMany } = arrange({ refundedAmountCents: 0, status: "PENDING", detailCents: 0 });
    mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 3_000, correctionCents: 0 }]]));

    await writeCurrentCreditNoteAllocations([allocation], { creditNoteId: NOTE, isModificationNote: true });

    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { refundedAmountCents: 3_000, status: "PARTIALLY_REFUNDED", updatedAt: expect.any(Date) } }),
    );
  });

  it("#4449 verify, low 2: held at the floor with the total unmoved, the real floor's alert is held for the sync, not sent by the write", async () => {
    // $50 recorded and in the detail, and no note for it in Xero or the outbox: Xero shows $0. The recount alerts this once.
    const { updateMany } = arrange({ refundedAmountCents: 5_000, status: "PARTIALLY_REFUNDED", detailCents: 5_000 });
    mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 0, correctionCents: 0 }]]));

    const held: unknown[] = [];
    await writeCurrentCreditNoteAllocations([allocation], { creditNoteId: NOTE, isModificationNote: true, heldFloorAlerts: held as never });

    // The link was written, so only updatedAt moves; the total stays at the floor.
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { updatedAt: expect.any(Date) } }));
    expect(held).toEqual([expect.objectContaining({ paymentId: "pay-1", creditNoteId: NOTE, xeroDerivedCents: 0, floorCents: 5_000 })]);
    expect(mocks.sendFloorAlert).not.toHaveBeenCalled();
  });
  it("MUTATION (#5289 D): held at the floor while the refund's own note waits in the outbox: no alert, the total kept", async () => {
    const { updateMany } = arrange({ refundedAmountCents: 5_000, status: "PARTIALLY_REFUNDED", detailCents: 5_000, queuedRefundNote: true });
    mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 0, correctionCents: 0 }]]));

    const held: unknown[] = [];
    await writeCurrentCreditNoteAllocations([allocation], { creditNoteId: NOTE, isModificationNote: true, heldFloorAlerts: held as never });

    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { updatedAt: expect.any(Date) } }));
    expect(held).toEqual([]);
  });

  it("MUTATION (#5289 D, D2): the floor adds the corrections the links count to the detail, never above the stored total", async () => {
    // Stored $300: a $100 correction counted and a $200 bank refund on the detail. The links count only the correction.
    const { updateMany } = arrange({ refundedAmountCents: 30_000, status: "PARTIALLY_REFUNDED", detailCents: 20_000, queuedRefundNote: true });
    mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 10_000, correctionCents: 10_000 }]]));
    await writeCurrentCreditNoteAllocations([allocation], { creditNoteId: NOTE, isModificationNote: true });
    // Kept at $300 (before #5289 the floor was the $200 detail): the total is not written.
    expect(updateMany.mock.calls[0]?.[0].data).not.toHaveProperty("refundedAmountCents");

    // A larger correction than the stored total leaves room for: the floor stops at the stored total.
    const second = arrange({ refundedAmountCents: 10_000, status: "PARTIALLY_REFUNDED", detailCents: 5_000, queuedRefundNote: true });
    mocks.decideLinked.mockResolvedValue(new Map([["pay-1", { cents: 8_000, correctionCents: 8_000 }]]));
    await writeCurrentCreditNoteAllocations([allocation], { creditNoteId: NOTE, isModificationNote: true });
    expect(second.updateMany.mock.calls[0]?.[0].data).not.toHaveProperty("refundedAmountCents");
  });
});

// #4444 (plan deviation, step 3): the count-once rule sits in the shared figure,
// so it reaches the bank allocation write too. Here that figure runs for real,
// on the write's own transaction.
describe("the allocation write with a note the payment also links as its refund note (#4444)", () => {
  /** Every read the real figure makes that this case does not set answers nothing. */
  const emptyModel = (overrides: Record<string, unknown> = {}) =>
    new Proxy(overrides, {
      get: (target, method: string) =>
        method in target ? target[method] : vi.fn(async () => (method === "findMany" ? [] : method === "aggregate" ? { _sum: {} } : null)),
    });

  it("MUTATION: a bank note linked as the payment's refund note and allocated to its invoice is written once, $30 not $60", async () => {
    const { decideLinkedRefundedTotalCents } = (await vi.importActual("@/lib/xero-inbound/linked-refunded-total")) as typeof import("@/lib/xero-inbound/linked-refunded-total");
    mocks.decideLinked.mockImplementation(decideLinkedRefundedTotalCents);
    arrange({ refundedAmountCents: 0, status: "SUCCEEDED", detailCents: 0 });
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const payment = {
      id: "pay-1", bookingId: "booking-1", amountCents: 30_000, refundedAmountCents: 0, status: "SUCCEEDED",
      source: "INTERNET_BANKING", xeroInvoiceId: "inv-1", updatedAt: STORED_AT, booking: { organiserSettled: false },
    };
    const refundNoteLink = { localId: "pay-1", xeroObjectId: NOTE, metadata: { amountCents: 3_000, status: "AUTHORISED", total: 30 } };
    const linkReads = vi.fn(async ({ where }: { where: { xeroObjectType?: string; role?: unknown; localModel?: string } }) => {
      if (where.xeroObjectType === "ALLOCATION") {
        // The payment's own allocation links: none. By its invoice: the note's allocation, on the edit.
        return where.localModel === "Payment" ? [] : [{ ...allocation, updatedAt: STORED_AT }];
      }
      if (where.role === "MODIFICATION_CREDIT_NOTE") return [{ xeroObjectId: NOTE, metadata: { status: "AUTHORISED" } }];
      const roles = (where.role as { in?: string[] } | undefined)?.in;
      if (where.localModel === "Payment" && roles?.includes("REFUND_CREDIT_NOTE")) return [refundNoteLink];
      return [];
    });
    const tx = new Proxy(
      {
        $executeRaw: vi.fn().mockResolvedValue(1),
        xeroObjectLink: emptyModel({
          createMany: vi.fn().mockResolvedValue({ count: 0 }),
          findUnique: vi.fn().mockResolvedValue({ active: true, metadata: allocation.metadata }),
          findMany: linkReads,
        }),
        payment: emptyModel({ findUnique: vi.fn().mockResolvedValue(payment), count: vi.fn().mockResolvedValue(1), updateMany }),
        paymentTransaction: emptyModel({
          aggregate: vi.fn().mockResolvedValue({ _sum: { refundedAmountCents: 0 } }),
          findMany: vi.fn().mockResolvedValue([{ kind: "PRIMARY", status: "SUCCEEDED", createdAt: new Date("2026-06-01T00:00:00.000Z"), insertionSeq: 1 }]),
        }),
        // A cash note: neither a give-back nor an invoice correction.
        xeroSyncOperation: emptyModel({ findMany: vi.fn().mockResolvedValue([{ xeroObjectId: NOTE, requestPayload: { refundMethod: "internet-banking" } }]) }),
      } as Record<string, unknown>,
      { get: (target, model: string) => (model in target ? target[model] : emptyModel()) },
    );
    mocks.transaction.mockImplementation(async (fn: (client: unknown) => Promise<unknown>) => fn(tx));

    await writeCurrentCreditNoteAllocations([allocation], { creditNoteId: NOTE, isModificationNote: true });

    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ refundedAmountCents: 3_000 }) }));
  });
});
