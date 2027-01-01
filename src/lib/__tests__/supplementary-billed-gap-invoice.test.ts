/**
 * ALP-1070 (`INV-PAY-125`, `INV-PAY-136`, `INV-PAY-180`): the primary invoice's
 * gap invoice bills several edits together on the link and operation of one.
 * What the booking's supplementary invoices bill counts all of it, once, for
 * every reader. The stored payload is the real one (`primaryInvoiceGapPayload`)
 * and every `where` is applied to real-shaped rows. The real-PostgreSQL settle
 * and void are in `ib-settle-from-cash.realdb.test.ts` and
 * `kept-settle-queued-cancel.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ owed: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/booking-amount-owed", () => ({ readBookingAmountOwed: mocks.owed }));
vi.mock("@/lib/open-non-cancellation-hand-backs", () => ({ openNonCancellationHandBackCents: async () => 0 }));

import type { Prisma } from "@prisma/client";
import { primaryInvoiceGapPayload, unpaidPrimaryInvoiceGapPayload } from "@/lib/additional-capture-receipt-payload";
import { XERO_REQUEUE_OPERATION_TYPE } from "@/lib/xero-hardening-shared";
import { readCashSettlementNotice } from "@/lib/xero-inbound/settle-from-cash-notice";
import { supplementaryBilledCents } from "@/lib/xero-inbound/supplementary-billed";
import { recordUncountedNoteExcess } from "@/lib/xero-inbound/uncounted-note-excess";
import { buildXeroBookingInvoiceCorrelationKey } from "@/lib/xero-booking-invoice-key";
import { PRIMARY_INVOICE_FEE_AT_LINK_KEY } from "@/lib/xero-primary-invoice-fee-at-link";
import { buildXeroSupplementaryInvoiceKey } from "@/lib/xero-supplementary-invoice-key";
import { SUPPLEMENTARY_INVOICE_CREATE_WHERE } from "@/lib/xero-supplementary-invoice-statuses";
import { matchesWhere, type WhereInput, type WhereRow } from "./support/prisma-where";

const BOOKING = "booking-1";
/** The newest racing edit, which the gap invoice is anchored on, and the older one. */
const FIRST = "edit-first";
const SECOND = "edit-second";

const rows = {
  edits: [] as WhereRow[],
  operations: [] as WhereRow[],
  links: [] as WhereRow[],
  payment: { id: "pay-1", bookingId: BOOKING, xeroInvoiceId: null as string | null, transactions: [] as WhereRow[] },
};
const reads: string[] = [];
/** Another writer's commit, landing once `reads` is this long. */
let commit = { afterReads: 0, write: () => {} };
const createMarker = vi.fn();
const many = (table: () => WhereRow[], name: string) => async ({ where }: { where: WhereInput }) => {
  reads.push(name);
  const found = table().filter((row) => matchesWhere(row, where));
  if (reads.length === commit.afterReads) commit.write();
  return found;
};
const tx = {
  bookingModification: { findMany: many(() => rows.edits, "edits") },
  manualRefundTask: { findMany: async () => [] },
  xeroSyncOperation: {
    findMany: many(() => rows.operations, "operations"),
    findFirst: async (args: { where: WhereInput }) => rows.operations.find((row) => matchesWhere(row, args.where)) ?? null,
  },
  xeroObjectLink: {
    findMany: many(() => rows.links, "links"),
    findFirst: async (args: { where: WhereInput }) => rows.links.find((row) => matchesWhere(row, args.where)) ?? null,
  },
  payment: {
    findUnique: async () => rows.payment,
    findUniqueOrThrow: async () => ({
      ...rows.payment,
      source: "INTERNET_BANKING",
      amountCents: 30_000,
      refundedAmountCents: 0,
      changeFeeCents: 0,
      additionalAmountCents: 0,
      additionalPaymentStatus: null,
      xeroInvoiceNumber: "INV-1",
      booking: { status: "PAID", finalPriceCents: 30_000 },
    }),
  },
  bookingEvent: { create: createMarker },
} as unknown as Prisma.TransactionClient;

const edit = (id: string, priceDiffCents: number, changeFeeCents = 0): WhereRow => ({
  id,
  bookingId: BOOKING,
  priceDiffCents,
  changeFeeCents,
  // Settled against the primary invoice, as a racing edit is marked.
  newData: { primaryInvoiceSettlement: { settledAgainstPrimaryInvoice: true } },
  createdAt: new Date("2026-06-20T00:00:00.000Z"),
});
/** The supplementary invoice queued on `anchorId`, as the enqueue writes it. */
const queued = (
  anchorId: string,
  cents: number,
  options: { status?: string; invoiceId?: string | null; resolved?: boolean; gap?: Parameters<typeof primaryInvoiceGapPayload>[0]; feeCents?: number } = {},
): WhereRow => ({
  id: `op-${rows.operations.length + 1}`,
  ...SUPPLEMENTARY_INVOICE_CREATE_WHERE,
  localModel: "BookingModification",
  localId: anchorId,
  status: options.status ?? "SUCCEEDED",
  manuallyResolvedAt: options.resolved ? new Date("2026-06-21T00:00:00.000Z") : null,
  xeroObjectId: options.invoiceId ?? null,
  correlationKey: buildXeroSupplementaryInvoiceKey({
    localModel: "BookingModification",
    localId: anchorId,
    priceDiffCents: cents - (options.feeCents ?? 0),
    changeFeeCents: options.feeCents ?? 0,
  }),
  createdAt: new Date("2026-06-20T00:00:00.000Z"),
  requestPayload: {
    queueType: SUPPLEMENTARY_INVOICE_CREATE_WHERE.queueType,
    bookingId: BOOKING,
    priceDiffCents: cents - (options.feeCents ?? 0),
    changeFeeCents: options.feeCents ?? 0,
    bookingModificationId: anchorId,
    ...primaryInvoiceGapPayload(options.gap),
  },
});
/** The row an officer's Retry of `anchorId`'s failed row raises the invoice from: its key is the same, and it says only what was sent. */
const retriedAs = (anchorId: string, cents: number, invoiceId: string): WhereRow => ({
  ...queued(anchorId, cents, { invoiceId }),
  queueType: null,
  requestPayload: { invoices: [{}] },
});
/** The gap invoice on the first edit, billing both. */
const gapQueued = (cents: number, options: Parameters<typeof queued>[2] = {}) =>
  queued(FIRST, cents, { gap: { coveredCaptures: [], billedChangeIds: [FIRST, SECOND] }, ...options });
const link = (localId: string, xeroObjectId: string, status?: string): WhereRow => ({
  localModel: "BookingModification",
  localId,
  xeroObjectType: "INVOICE",
  xeroObjectId,
  role: "SUPPLEMENTARY_INVOICE",
  active: true,
  metadata: status ? { status } : null,
});

/** What each reader's own question gets: the settle's, and the uncounted note's. */
const settleFigure = () => supplementaryBilledCents(tx, BOOKING);
const noteFigure = (exceptModificationIds: string[] = []) => supplementaryBilledCents(tx, BOOKING, { exceptModificationIds, notYetLinked: true });

/** A gap invoice live in Xero for a $50 and a $40 edit. */
const liveGap = () => {
  rows.operations = [gapQueued(9_000, { invoiceId: "inv-gap" })];
  rows.links = [link(FIRST, "inv-gap")];
};

beforeEach(() => {
  createMarker.mockReset();
  reads.length = 0;
  commit = { afterReads: 0, write: () => {} };
  rows.edits = [edit(FIRST, 5_000), edit(SECOND, 4_000)];
  rows.operations = [];
  rows.links = [];
  rows.payment.xeroInvoiceId = null;
  rows.payment.transactions = [{ kind: "PRIMARY", status: "SUCCEEDED", bookingModificationId: null }];
  mocks.owed.mockReset();
});

describe("a supplementary invoice that bills several edits is counted for all it bills (ALP-1070)", () => {
  it("MUTATION: $50 and $40 on one live gap invoice are $90 to both readers", async () => {
    liveGap();
    expect(await settleFigure()).toBe(9_000);
    expect(await noteFigure()).toBe(9_000);
  });

  it("MUTATION: what it bills is its own amount, not its edits' sum, fee included", async () => {
    // The booking was worth $5 more at the link than the two edits explain.
    rows.operations = [gapQueued(9_500, { invoiceId: "inv-gap", feeCents: 1_000 })];
    rows.links = [link(FIRST, "inv-gap")];
    expect(await settleFigure()).toBe(9_500);
    expect(await noteFigure()).toBe(9_500);
  });

  it.each([["VOIDED"], ["DELETED"]])("MUTATION: once Xero cancelled it (%s) it bills nothing for ANY of its edits, whatever its operation says", async (status) => {
    rows.operations = [gapQueued(9_000, { invoiceId: "inv-gap" })];
    rows.links = [link(FIRST, "inv-gap", status)];
    expect(await settleFigure()).toBe(0);
    expect(await noteFigure()).toBe(0);
  });

  it.each([
    ["still queued", { status: "PENDING" }],
    ["waiting for its payment", { status: "WAITING_PAYMENT" }],
    ["being sent", { status: "RUNNING" }],
    ["failed", { status: "FAILED" }],
    ["made by hand in Xero", { status: "FAILED", resolved: true }],
  ])("MUTATION: one %s has no link, so only the note's reader counts it, all of it", async (_state, options) => {
    rows.operations = [gapQueued(9_000, options)];
    expect(await settleFigure()).toBe(0);
    expect(await noteFigure()).toBe(9_000);
    expect(await noteFigure([FIRST])).toBe(4_000);
  });

  it("MUTATION: one withdrawn while the figure is being read is never sized as the first edit's own", async () => {
    for (const afterReads of [1, 2, 3]) {
      const waiting = gapQueued(9_000, { status: "WAITING_PAYMENT" });
      rows.operations = [waiting];
      reads.length = 0;
      commit = { afterReads, write: () => void (rows.operations = [{ ...waiting, status: "CANCELLED" }]) };
      expect(await noteFigure()).toBe(0);
    }
  });

  it("MUTATION: one sent while the figure is being read is never sized as the first edit's own", async () => {
    // $50 less $20: read as the first edit's own, it would be $50.
    rows.edits = [edit(FIRST, 5_000), edit(SECOND, -2_000)];
    const figures = async (afterReads: number, read: () => Promise<number>) => {
      const sending = gapQueued(3_000, { status: "RUNNING" });
      rows.operations = [sending];
      rows.links = [];
      reads.length = 0;
      commit = {
        afterReads,
        write: () => {
          rows.operations = [{ ...sending, status: "SUCCEEDED", xeroObjectId: "inv-gap" }];
          rows.links = [link(FIRST, "inv-gap")];
        },
      };
      return read();
    };
    // Sent after the edits, the rows still to come, the links or the rows that raised them were read.
    for (const afterReads of [1, 2, 3, 4]) expect(await figures(afterReads, noteFigure)).toBe(3_000);
    // The settle counts it only once its link was there to read.
    expect(await figures(1, settleFigure)).toBe(3_000);
    for (const afterReads of [2, 3]) expect(await figures(afterReads, settleFigure)).toBe(0);
  });

  it("MUTATION: one withdrawn before it was sent bills nothing, and never takes the edit's own invoice for its own", async () => {
    rows.operations = [gapQueued(9_000, { status: "CANCELLED" })];
    expect(await noteFigure()).toBe(0);
    // The first edit's own invoice, raised by an officer's Retry, so no queued row names it.
    rows.operations.push(queued(FIRST, 5_000, { status: "FAILED" }));
    rows.operations.push(retriedAs(FIRST, 5_000, "inv-own"));
    rows.links = [link(FIRST, "inv-own")];
    expect(await settleFigure()).toBe(5_000);
    expect(await noteFigure()).toBe(5_000);
    // Withdrawn at the same amount as that invoice, so under the same key: still not its own.
    rows.operations[0] = gapQueued(5_000, { status: "CANCELLED" });
    expect(await noteFigure()).toBe(5_000);
    rows.links = [link(FIRST, "inv-own", "VOIDED")];
    expect(await noteFigure()).toBe(0);
  });

  it("MUTATION: one that failed is not live because the first edit has a live invoice of its own", async () => {
    rows.operations = [gapQueued(9_000, { status: "FAILED" })];
    rows.operations.push(queued(FIRST, 5_000, { invoiceId: "inv-own" }));
    rows.links = [link(FIRST, "inv-own")];
    expect(await settleFigure()).toBe(5_000);
    expect(await noteFigure()).toBe(9_000);
  });

  it("MUTATION: an edit the caller counts itself is left out, whichever of the two it is", async () => {
    liveGap();
    expect(await noteFigure([FIRST])).toBe(4_000);
    expect(await noteFigure([SECOND])).toBe(5_000);
    expect(await noteFigure([FIRST, SECOND])).toBe(0);
  });

  it("MUTATION: an edit with a live invoice of its own beside its place in the gap invoice is counted once", async () => {
    for (const both of [FIRST, SECOND]) {
      const cents = both === FIRST ? 5_000 : 4_000;
      rows.operations = [gapQueued(9_000, { invoiceId: "inv-gap" })];
      rows.operations.push(queued(both, cents, { invoiceId: "inv-own" }));
      rows.links = [link(FIRST, "inv-gap"), link(both, "inv-own")];
      expect(await settleFigure()).toBe(9_000);
      expect(await noteFigure()).toBe(9_000);
      expect(await noteFigure([both])).toBe(9_000 - cents);
      // The gap invoice voided: the edit's own invoice still bills it, and only it.
      rows.links = [link(FIRST, "inv-gap", "VOIDED"), link(both, "inv-own")];
      expect(await settleFigure()).toBe(cents);
      expect(await noteFigure()).toBe(cents);
      // Its own voided instead: the gap invoice still bills both.
      rows.links = [link(FIRST, "inv-gap"), link(both, "inv-own", "VOIDED")];
      expect(await settleFigure()).toBe(9_000);
      expect(await noteFigure()).toBe(9_000);
    }
  });

  it("MUTATION: an edit whose own invoice is still queued beside the live gap invoice is counted once", async () => {
    liveGap();
    rows.operations.push(queued(SECOND, 4_000, { status: "PENDING" }));
    expect(await noteFigure()).toBe(9_000);
  });

  it("MUTATION: a reduction in the group comes off what it bills: $50 less $20 is $30", async () => {
    rows.edits = [edit(FIRST, 5_000), edit(SECOND, -2_000)];
    rows.operations = [gapQueued(3_000, { invoiceId: "inv-gap" })];
    rows.links = [link(FIRST, "inv-gap")];
    expect(await settleFigure()).toBe(3_000);
    expect(await noteFigure()).toBe(3_000);
    // The caller's $50 is more than the $30 billed: nothing is left, never less than nothing.
    expect(await noteFigure([FIRST])).toBe(0);
    // Leaving out the reduction never makes the invoice bill more than its $30.
    expect(await noteFigure([SECOND])).toBe(3_000);
  });

  it("MUTATION: a gap invoice anchored on the reduction itself still bills its $30", async () => {
    rows.edits = [edit(FIRST, -2_000), edit(SECOND, 5_000)];
    rows.operations = [gapQueued(3_000, { invoiceId: "inv-gap" })];
    rows.links = [link(FIRST, "inv-gap")];
    expect(await settleFigure()).toBe(3_000);
  });

  it("an edit outside the gap invoice keeps its own invoice's amount", async () => {
    liveGap();
    rows.edits.push(edit("edit-later", 2_500));
    rows.operations.push(queued("edit-later", 2_500, { invoiceId: "inv-later" }));
    rows.links.push(link("edit-later", "inv-later"));
    expect(await settleFigure()).toBe(11_500);
  });

  it("MUTATION: raised by an officer's Retry of the failed row, its link names an invoice that row never did", async () => {
    // The failed row keeps the edits and the amount.
    rows.operations = [gapQueued(9_000, { status: "FAILED" }), retriedAs(FIRST, 9_000, "inv-retried")];
    rows.links = [link(FIRST, "inv-retried")];
    expect(await settleFigure()).toBe(9_000);
    expect(await noteFigure()).toBe(9_000);
    rows.links = [link(FIRST, "inv-retried", "VOIDED")];
    expect(await noteFigure()).toBe(0);
  });

  it("MUTATION: one that failed never takes the first edit's own invoice for its own when a Retry raised that", async () => {
    rows.operations = [gapQueued(9_000, { status: "FAILED" })];
    rows.operations.push(queued(FIRST, 5_000, { status: "FAILED" }));
    rows.operations.push(retriedAs(FIRST, 5_000, "inv-own"));
    rows.links = [link(FIRST, "inv-own")];
    expect(await settleFigure()).toBe(5_000);
    expect(await noteFigure()).toBe(9_000);
    // Its own voided: the failed one is still to come, for both.
    rows.links = [link(FIRST, "inv-own", "VOIDED")];
    expect(await settleFigure()).toBe(0);
    expect(await noteFigure()).toBe(9_000);
  });

  it("MUTATION ALP-1119: a retry that billed the first edit's $50 alone leaves the $90 to come, live or voided, until a retry bills it", async () => {
    // The failed row, the failed attempt that kept only what it sent, and the fault's $50.
    const failed = () => rows.operations.push({ ...retriedAs(FIRST, 9_000, "none"), status: "FAILED", xeroObjectId: null });
    rows.operations = [gapQueued(9_000, { status: "FAILED" })];
    failed();
    rows.operations.push(retriedAs(FIRST, 5_000, "inv-fifty"));
    rows.links = [link(FIRST, "inv-fifty")];
    expect(await noteFigure()).toBe(9_000);
    // Voided, the whole $90 is still owed and is what the next retry bills.
    rows.links = [link(FIRST, "inv-fifty", "VOIDED")];
    expect(await noteFigure()).toBe(9_000);
    rows.operations.push(retriedAs(FIRST, 9_000, "inv-ninety"));
    rows.links.push(link(FIRST, "inv-ninety"));
    expect(await noteFigure()).toBe(9_000);
    expect(await settleFigure()).toBe(9_000);
  });

  it("MUTATION: once voided, it never hides the first edit's own invoice still to come", async () => {
    rows.operations = [gapQueued(9_000, { invoiceId: "inv-gap" })];
    rows.links = [link(FIRST, "inv-gap", "VOIDED")];
    rows.operations.push(queued(FIRST, 5_000, { status: "PENDING" }));
    expect(await settleFigure()).toBe(0);
    expect(await noteFigure()).toBe(5_000);
  });

  it("MUTATION: an operator's queued retry of a gap invoice is the same invoice, never the first edit's own beside it", async () => {
    // $50 less $20: read as the first edit's own, the retry would make it $50.
    rows.edits = [edit(FIRST, 5_000), edit(SECOND, -2_000)];
    rows.operations = [gapQueued(3_000, { status: "FAILED" })];
    rows.operations.push({
      ...queued(FIRST, 0, { status: "PENDING" }),
      operationType: XERO_REQUEUE_OPERATION_TYPE,
      queueType: null,
      requestPayload: { originalOperationType: "CREATE" },
    });
    expect(await noteFigure()).toBe(3_000);
  });

  it("MUTATION ALP-1125: a retry of it that is running now is the same invoice, never the first edit's own beside it", async () => {
    // $100 less $10: read as the first edit's own, the running retry would make it $100.
    rows.edits = [edit(FIRST, 10_000), edit(SECOND, -1_000)];
    const failed = gapQueued(9_000, { status: "FAILED" });
    rows.operations = [failed];
    rows.operations.push({ ...queued(FIRST, 9_000, { status: "RUNNING" }), queueType: null, requestPayload: { invoices: [{}] } });
    expect(await noteFigure()).toBe(9_000);
  });

  it("MUTATION: raised unpaid at its send, it still names every edit it bills", async () => {
    const paid = gapQueued(9_000, { invoiceId: "inv-gap" });
    rows.operations = [{ ...paid, requestPayload: unpaidPrimaryInvoiceGapPayload(paid.requestPayload as Record<string, unknown>, { keepCoverage: false }) }];
    rows.links = [link(FIRST, "inv-gap")];
    expect(await noteFigure([SECOND])).toBe(5_000);
  });
});

describe("a gap invoice raised before its row listed the edits it bills (ALP-1070)", () => {
  const unlisted = () => {
    rows.operations = [queued(FIRST, 9_000, { invoiceId: "inv-gap", gap: { coveredCaptures: [] } })];
    rows.links = [link(FIRST, "inv-gap")];
  };

  /** The primary invoice, whose create stored the figures the gap check reads both edits from. */
  const primaryWithFigures = () => {
    rows.payment.xeroInvoiceId = "inv-primary";
    rows.operations.push({
      ...queued(BOOKING, 0),
      queueType: "BOOKING_INVOICE",
      localModel: "Payment",
      correlationKey: buildXeroBookingInvoiceCorrelationKey(BOOKING),
      requestPayload: {
        [PRIMARY_INVOICE_FEE_AT_LINK_KEY]: {
          xeroInvoiceId: "inv-primary",
          billedChangeFeeCents: 0,
          billedTotalCents: 21_000,
          recordedChangeFeeCentsAtLink: 0,
          primaryInvoiceCashCents: 21_000,
          worth: { atBuildCents: 21_000, builtTotalCents: 21_000, atLinkCents: 30_000, markedModificationIdsAtBuild: [] },
        },
      },
    });
  };

  it("MUTATION: still reads as all it bills, and its edits are read again from the primary invoice's stored figures", async () => {
    unlisted();
    primaryWithFigures();
    expect(await settleFigure()).toBe(9_000);
    expect(await noteFigure([SECOND])).toBe(5_000);
    expect(await noteFigure([FIRST])).toBe(4_000);
  });

  it("MUTATION: an edit's own invoice, with no gap mark, is never read as one", async () => {
    rows.operations = [queued(FIRST, 5_000, { invoiceId: "inv-own" })];
    rows.links = [link(FIRST, "inv-own")];
    primaryWithFigures();
    expect(await settleFigure()).toBe(5_000);
    expect(await noteFigure([SECOND])).toBe(5_000);
  });

  it("without those figures only the edit it is anchored on is known to be in it", async () => {
    unlisted();
    expect(await settleFigure()).toBe(9_000);
    expect(await noteFigure([FIRST])).toBe(4_000);
    expect(await noteFigure([SECOND])).toBe(9_000);
  });
});

describe("what each reader does with the figure (ALP-1070)", () => {
  /** $300 owed, $90 of it on the gap invoice; the primary invoice took `cashCents`. */
  const settledAt = async (cashCents: number) => {
    mocks.owed.mockResolvedValue({ owedCents: 30_000, dueCents: 30_000 });
    return readCashSettlementNotice(tx, {
      plan: { kind: "rewrite", receiptCents: cashCents } as never,
      recordedCents: cashCents,
      cash: { knownCents: cashCents, complete: true },
      matchedPayments: 1,
      booking: { id: BOOKING, finalPriceCents: 30_000, cancelled: false },
      changeFeeCents: 0,
    });
  };

  it("MUTATION: the settle never says a member underpaid by what the gap invoice bills, and still does one cent past it", async () => {
    liveGap();
    expect(await settledAt(21_000)).toBeNull();
    expect(await settledAt(20_999)).toMatchObject({ owed: "underpaid", owedCents: 30_000, hasSupplementaryInvoice: true });
  });

  it("MUTATION: once the gap invoice is voided, the settle asks for the $90", async () => {
    liveGap();
    rows.links = [link(FIRST, "inv-gap", "VOIDED")];
    expect(await settledAt(21_000)).toMatchObject({ owed: "underpaid", hasSupplementaryInvoice: false });
  });

  /** $300 on the receipt with a $100 correction voided, against $300 owed: only what a supplementary invoice bills stands above it. */
  const noteStopped = async () => {
    mocks.owed.mockResolvedValue({ owedCents: 30_000, dueCents: 30_000 });
    await recordUncountedNoteExcess(tx, {
      payment: { id: "pay-1", bookingId: BOOKING, source: "INTERNET_BANKING", amountCents: 30_000, refundedAmountCents: 10_000, xeroInvoiceId: "inv-primary", booking: { organiserSettled: false } },
      decided: { refundedAmountCents: 0, unprovenUnrefund: null },
      creditNoteId: null,
    });
    return createMarker.mock.calls.map(([call]) => call.data.amountCents);
  };

  it.each([["live", null], ["queued", "PENDING"]])("MUTATION: a voided correction reports all that a %s gap invoice bills", async (_state, status) => {
    liveGap();
    if (status) {
      rows.operations = [gapQueued(9_000, { status })];
      rows.links = [];
    }
    expect(await noteStopped()).toEqual([9_000]);
  });

  it("MUTATION: and none of it once the gap invoice is voided too", async () => {
    liveGap();
    rows.links = [link(FIRST, "inv-gap", "VOIDED")];
    expect(await noteStopped()).toEqual([]);
  });

  it("MUTATION: an edit with an additional payment of its own is counted by that payment alone", async () => {
    liveGap();
    rows.payment.transactions.push({ kind: "ADDITIONAL", status: "SUCCEEDED", bookingModificationId: FIRST });
    expect(await noteStopped()).toEqual([4_000]);
  });
});
