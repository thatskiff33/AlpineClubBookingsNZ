import { beforeEach, describe, expect, it, vi } from "vitest";
import { PaymentSource, PaymentStatus } from "@prisma/client";
import { CreditNote } from "xero-node";

// -----------------------------------------------------------------------------
// F5 (#1353): repairRefundedPaymentBusinessState must treat the local ledger as
// Stripe-truth for source=STRIPE payments — raise-only, alert on divergence,
// never un-refund — while keeping Xero authoritative for Internet Banking.
// -----------------------------------------------------------------------------

const mocks = vi.hoisted(() => ({
  paymentFindMany: vi.fn(),
  paymentUpdate: vi.fn(),
  xeroObjectLinkFindMany: vi.fn(),
  memberCreditFindMany: vi.fn(),
  notifyXeroSyncError: vi.fn(),
  xeroSyncOperationFindMany: vi.fn(),
  paymentRefundAggregate: vi.fn(),
  paymentTransactionFindMany: vi.fn(),
  paymentTransactionAggregate: vi.fn(),
  paymentUpdateMany: vi.fn(),
  paymentFindUnique: vi.fn(),
  manualRefundTaskFindMany: vi.fn(),
  paymentRecoveryOperationFindMany: vi.fn(),
  paymentRefundFindMany: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("@/lib/xero-inbound/note-only-beside-rows", async () => (await import("./support/no-note-beside-rows")).noNoteBesideRows());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: mocks.transaction,
    payment: {
      findMany: mocks.paymentFindMany,
      findUnique: mocks.paymentFindUnique,
      update: mocks.paymentUpdate,
      updateMany: mocks.paymentUpdateMany,
    },
    xeroObjectLink: {
      findMany: mocks.xeroObjectLinkFindMany,
    },
    // #5466: the edits whose notes a payment's booking anchors; none unless a suite's links name one.
    bookingModification: {
      findMany: async () => [],
    },
    memberCredit: {
      findMany: mocks.memberCreditFindMany,
    },
    xeroSyncOperation: {
      findMany: mocks.xeroSyncOperationFindMany,
      // #5289 D: the bank-transfer floor asks whether a refund note is queued for the payment; none here.
      findFirst: async () => null,
    },
    paymentRefund: {
      aggregate: mocks.paymentRefundAggregate,
      // #4370: the failed-later refunds the recount takes off.
      findMany: mocks.paymentRefundFindMany,
    },
    // #4370: the card refund rows that record refunds Stripe failed later.
    paymentRecoveryOperation: {
      findMany: mocks.paymentRecoveryOperationFindMany,
    },
    paymentTransaction: {
      findMany: mocks.paymentTransactionFindMany,
      // #4162: the bank-transfer floor reads the payment's own refund detail.
      aggregate: mocks.paymentTransactionAggregate,
    },
    manualRefundTask: {
      findMany: mocks.manualRefundTaskFindMany,
    },
  },
}));

// #4370: the failed-later recount reads in one read-only snapshot; here it
// runs on the mocked client, and against a real database in
// xero-recount-failed-later-refund.realdb.test.ts.
const snapshot = vi.hoisted(() => ({ open: vi.fn((client: unknown, run: (tx: unknown) => Promise<unknown>) => run(client)) }));
vi.mock("@/lib/read-only-snapshot", () => ({ withReadOnlySnapshot: snapshot.open }));

// #4370: how far a payment's refund notes cover more than its cash. Its own
// reads are proved against a real database (xero-recount-failed-later-refund);
// here a suite sets what it answers.
const aboveCash = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("@/lib/refund-note-coverage-above-cash", () => ({ readRefundNoteCoverageAboveCashCents: aboveCash.read }));

vi.mock("@/lib/xero-error-alert", () => ({
  notifyXeroSyncError: mocks.notifyXeroSyncError,
}));

const logger = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }));
vi.mock("@/lib/logger", () => ({ default: logger }));

// #5561 (`INV-PAY-180`): what a bank transfer's lowered total leaves above its booking, pinned on its own in
// `uncounted-note-excess.test.ts`; which writes ask for it is the module's own answer, pinned below.
const excess = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock("@/lib/xero-inbound/uncounted-note-excess", async (importOriginal) => ({ ...((await importOriginal()) as object), recordUncountedNoteExcess: excess.record }));

import { repairAccountCreditAllocationBusinessState, repairRefundedPaymentBusinessState } from "@/lib/xero-inbound/credit-note-repairs";
import { decideLinkedRefundedTotalCents } from "@/lib/xero-inbound/linked-refunded-total";
import { prisma } from "@/lib/prisma";
import { resolveModificationRefundAmountsByPaymentId } from "@/lib/xero-inbound/modification-note-refunds";
import { BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE } from "@/lib/bank-refund-void-follow-up-key";
import { COMPLETED_REFUND_REQUEST_HAND_BACK_TASK_WHERE } from "@/lib/manual-refund-task-settlement-rules";

/** The client of a transaction that takes only the Payment row, then writes. */
const paymentRowTx = { $executeRaw: vi.fn<(sql: TemplateStringsArray, ...values: unknown[]) => Promise<number>>(async () => 1), payment: { updateMany: mocks.paymentUpdateMany } };

// #3979: the repair writes through a claim on what it read
// (`updateMany` keyed on id, status and refunded total). These suites assert the
// data written through `paymentUpdate`; the claim itself is pinned below.
beforeEach(() => {
  excess.record.mockReset();
  // #5561: a bank transfer's lowered total is claimed under its Payment row, so its write opens a transaction.
  paymentRowTx.$executeRaw.mockClear();
  mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback(paymentRowTx));
  mocks.paymentUpdateMany.mockImplementation(async ({ where, data }: { where: { id: string }; data: unknown }) => {
    await mocks.paymentUpdate({ where: { id: where.id }, data });
    return { count: 1 };
  });
  mocks.paymentTransactionFindMany.mockResolvedValue([]);
  // #4215: no refund request paid back unless a suite says so.
  mocks.manualRefundTaskFindMany.mockResolvedValue([]);
  // #4370: no card refund Stripe failed later unless a suite says so.
  mocks.paymentRecoveryOperationFindMany.mockResolvedValue([]);
  mocks.paymentRefundFindMany.mockResolvedValue([]);
  // #4444 (owner decision 23 Nov 2026): no Stripe refund recorded unless a suite says so, so a card payment's recount raises nothing.
  mocks.paymentRefundAggregate.mockResolvedValue({ _sum: { amountCents: null } });
  aboveCash.read.mockResolvedValue(0);
  // No refund detail by default, so the #4162 floor has nothing to keep.
  mocks.paymentTransactionAggregate.mockResolvedValue({ _sum: { refundedAmountCents: 0 } });
  // #5289 D: no outbound note rows unless a suite says so (the recount asks whether the note being synced is a correction).
  mocks.xeroSyncOperationFindMany.mockResolvedValue([]);
});

/**
 * #4444 (owner decision 23 Nov 2026): the refunds Stripe recorded for the card
 * payment, the most a recount may raise its total to. A suite proving what the
 * links count sets this to the whole payment, so the cap does not hide it.
 */
function stripeRecorded(cents: number | null) {
  mocks.paymentRefundAggregate.mockResolvedValue({ _sum: { amountCents: cents } });
}

// #4786: the recount reads a payment's allocations with the note's own role,
// and by its invoice the role-less one too; each link carries its role.
const NOTE_ALLOCATION_ROLE = "MODIFICATION_CREDIT_NOTE_ALLOCATION";
const ROLELESS_ALLOCATION_ROLE = "CREDIT_NOTE_ALLOCATION";
// Both allocation queries: the payment's own links, and those found by its invoice.
function readsNoteAllocations(where: { xeroObjectType?: string }): boolean {
  return where.xeroObjectType === "ALLOCATION";
}
type LinkWhere = {
  localModel?: string | { not: string };
  localId?: { in: string[] };
  role?: string;
  metadata?: { path: string[]; equals: string };
  OR?: LinkWhere[];
  AND?: LinkWhere[];
};
type LinkRow = { localModel: string; localId: string; role: string; metadata: Record<string, unknown> };
// A link matches the where clauses the recount writes as Postgres would match them.
function linkMatches(link: LinkRow, where: LinkWhere): boolean {
  const { localModel, localId, role, metadata, OR, AND } = where;
  if (typeof localModel === "string" && link.localModel !== localModel) return false;
  if (typeof localModel === "object" && link.localModel === localModel.not) return false;
  if (localId && !localId.in.includes(link.localId)) return false;
  if (role !== undefined && link.role !== role) return false;
  if (metadata && link.metadata[metadata.path[0]] !== metadata.equals) return false;
  if (OR && !OR.some((clause) => linkMatches(link, clause))) return false;
  return !AND || AND.every((clause) => linkMatches(link, clause));
}
const withNoteRole = <T extends object>(links: T[]) =>
  links.map((link) => ({ role: NOTE_ALLOCATION_ROLE, updatedAt: new Date("2026-06-01T00:00:00.000Z"), ...link }));

function payment(overrides: Record<string, unknown> = {}) {
  return {
    id: "pay-1",
    bookingId: "booking-1",
    amountCents: 10000,
    refundedAmountCents: 0,
    status: PaymentStatus.SUCCEEDED,
    source: PaymentSource.STRIPE,
    booking: { organiserSettled: false },
    ...overrides,
  };
}

/**
 * Drive the repair with a single directly-linked payment and the CURRENT
 * inbound credit note as the only Xero-side contribution: derived total =
 * creditNote.total (dollars) when the status is included, else 0.
 */
async function runRepair(input: {
  paymentRow: ReturnType<typeof payment>;
  creditNote: {
    status: string;
    total: number | null;
    appliedAmount?: number | null;
    remainingCredit?: number | null;
    creditNoteNumber?: string;
  };
}) {
  mocks.paymentFindMany.mockResolvedValue([input.paymentRow]);
  // No OTHER credit-note links contribute; only the current inbound note.
  mocks.xeroObjectLinkFindMany.mockResolvedValue([]);

  return repairRefundedPaymentBusinessState({
    creditNoteId: "cn-current",
    creditNote: {
      status: input.creditNote.status,
      total: input.creditNote.total,
      appliedAmount: input.creditNote.appliedAmount ?? null,
      remainingCredit: input.creditNote.remainingCredit ?? null,
      creditNoteNumber: input.creditNote.creditNoteNumber,
    } as never,
    directPaymentIds: [input.paymentRow.id as string],
    modificationRefundAmountsByPaymentId: new Map(),
  });
}

describe("repairRefundedPaymentBusinessState raise-only Stripe ledger floor (#1353)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.paymentUpdate.mockResolvedValue({});
    mocks.notifyXeroSyncError.mockResolvedValue(undefined);
  });

  it("never lowers refundedAmountCents for a STRIPE payment; alerts instead", async () => {
    // Local Stripe ledger says 5000c refunded; Xero only shows a 20.00 note.
    const result = await runRepair({
      paymentRow: payment({
        refundedAmountCents: 5000,
        status: PaymentStatus.PARTIALLY_REFUNDED,
      }),
      creditNote: { status: "AUTHORISED", total: 20 },
    });

    // Ledger kept: no write at all (amount floored to local; status already
    // consistent with the floored amount).
    expect(mocks.paymentUpdate).not.toHaveBeenCalled();
    expect(result).toEqual({ matchedPayments: 1, updatedPayments: 0 });
    // The divergence is surfaced through the deduped Xero sync alert.
    expect(mocks.notifyXeroSyncError).toHaveBeenCalledWith(
      expect.objectContaining({
        errorType: "refund-ledger-divergence",
        operation: "inbound-credit-note-repair:cn-current",
        errorMessage: expect.stringMatching(/\$20\.00.*pay-1.*\$50\.00/),
      })
    );
  });

  it("still raises refundedAmountCents for a STRIPE payment when Xero shows more, as far as Stripe recorded", async () => {
    stripeRecorded(3000);
    const result = await runRepair({
      paymentRow: payment({
        refundedAmountCents: 1000,
        status: PaymentStatus.PARTIALLY_REFUNDED,
      }),
      creditNote: { status: "AUTHORISED", total: 30 },
    });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay-1" },
      data: { refundedAmountCents: 3000 },
    });
    expect(result).toEqual({ matchedPayments: 1, updatedPayments: 1 });
    expect(mocks.notifyXeroSyncError).not.toHaveBeenCalled();
  });

  it("MUTATION (#4444 cap): never raises a STRIPE payment past the refunds Stripe recorded, and raises no alert", async () => {
    // Xero reads $30; Stripe recorded $20 of refunds; the ledger holds $10.
    stripeRecorded(2000);
    await runRepair({
      paymentRow: payment({ refundedAmountCents: 1000, status: PaymentStatus.PARTIALLY_REFUNDED }),
      creditNote: { status: "AUTHORISED", total: 30 },
    });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({ where: { id: "pay-1" }, data: { refundedAmountCents: 2000 } });
    expect(mocks.notifyXeroSyncError).not.toHaveBeenCalled();
  });

  it("MUTATION (#4444 cap): with no Stripe refund beyond the ledger, the recount waits for Stripe and writes nothing", async () => {
    stripeRecorded(null);
    const result = await runRepair({
      paymentRow: payment({ refundedAmountCents: 1000, status: PaymentStatus.PARTIALLY_REFUNDED }),
      creditNote: { status: "AUTHORISED", total: 30 },
    });

    expect(mocks.paymentUpdate).not.toHaveBeenCalled();
    expect(result).toEqual({ matchedPayments: 1, updatedPayments: 0 });
    expect(mocks.notifyXeroSyncError).not.toHaveBeenCalled();
  });

  it("never downgrades a REFUNDED STRIPE payment to SUCCEEDED (voided-note un-refund)", async () => {
    // An operator voided the refund credit note in Xero: the derived total is
    // 0 (VOIDED notes are excluded), and the local mirror already shows 0
    // refunded with a REFUNDED status. Pre-#1353 this "repair" flipped the
    // payment back to SUCCEEDED even though Stripe paid the money out.
    const result = await runRepair({
      paymentRow: payment({
        refundedAmountCents: 0,
        status: PaymentStatus.REFUNDED,
      }),
      creditNote: { status: "VOIDED", total: 100 },
    });

    expect(mocks.paymentUpdate).not.toHaveBeenCalled();
    expect(result).toEqual({ matchedPayments: 1, updatedPayments: 0 });
  });

  it("keeps Xero authoritative for INTERNET_BANKING payments (lower write still applies)", async () => {
    const result = await runRepair({
      paymentRow: payment({
        source: PaymentSource.INTERNET_BANKING,
        refundedAmountCents: 5000,
        status: PaymentStatus.PARTIALLY_REFUNDED,
      }),
      creditNote: { status: "AUTHORISED", total: 20 },
    });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay-1" },
      data: { refundedAmountCents: 2000 },
    });
    expect(result).toEqual({ matchedPayments: 1, updatedPayments: 1 });
    expect(mocks.notifyXeroSyncError).not.toHaveBeenCalled();
  });

  it("#4162 MUTATION (INV-ADDPAY-021): never lowers a bank-transfer total below its own detail - it alerts instead", async () => {
    mocks.paymentTransactionAggregate.mockResolvedValue({ _sum: { refundedAmountCents: 5000 } });
    const result = await runRepair({
      paymentRow: payment({ source: PaymentSource.INTERNET_BANKING, refundedAmountCents: 5000, status: PaymentStatus.PARTIALLY_REFUNDED }),
      creditNote: { status: "VOIDED", total: 50, creditNoteNumber: "CN-0042" },
    });

    expect(mocks.paymentUpdate).not.toHaveBeenCalled();
    expect(result).toEqual({ matchedPayments: 1, updatedPayments: 0 });
    expect(mocks.notifyXeroSyncError).toHaveBeenCalledWith(expect.objectContaining({ errorType: "refund-ledger-divergence" }));
    // #4230: where to look (payment, booking, note), the recount's total against the recorded refunds, and what to do.
    const { BANK_TRANSFER_REFUND_SHORTFALL_ADVICE } = await import("@/lib/xero-inbound/credit-note-bank-transfer-floor");
    expect(mocks.notifyXeroSyncError).toHaveBeenCalledWith(
      expect.objectContaining({
        errorMessage: `Bank-transfer payment pay-1 on booking booking-1: the refunds Xero accounts for on it add up to $0.00, less than the refunds the club recorded on it ($50.00). The recorded refunds were kept. Found when credit note CN-0042 changed in Xero. ${BANK_TRANSFER_REFUND_SHORTFALL_ADVICE}`,
      }),
    );
    expect(BANK_TRANSFER_REFUND_SHORTFALL_ADVICE).toMatch(/no Xero credit note of its own.*raise a credit note by hand only for a refund whose credit note was never raised\. Never raise one by hand for a refund whose credit note was voided/);
    expect(BANK_TRANSFER_REFUND_SHORTFALL_ADVICE).not.toMatch(/#\d/);
  });

  it("#4230: with no note number from Xero, the alert names the payment and booking and leaves the note out", async () => {
    mocks.paymentTransactionAggregate.mockResolvedValue({ _sum: { refundedAmountCents: 5000 } });
    await runRepair({
      paymentRow: payment({ source: PaymentSource.INTERNET_BANKING, refundedAmountCents: 5000, status: PaymentStatus.PARTIALLY_REFUNDED }),
      creditNote: { status: "AUTHORISED", total: 30 },
    });
    expect(mocks.notifyXeroSyncError).toHaveBeenCalledWith(
      expect.objectContaining({
        errorMessage: expect.stringMatching(/^Bank-transfer payment pay-1 on booking booking-1: the refunds Xero accounts for on it add up to \$30\.00, less than the refunds the club recorded on it \(\$50\.00\)\. The recorded refunds were kept\. A refund/),
      }),
    );
  });

  it("#4162: lowers a bank-transfer total to its detail, never below it", async () => {
    mocks.paymentTransactionAggregate.mockResolvedValue({ _sum: { refundedAmountCents: 3000 } });
    await runRepair({
      paymentRow: payment({ source: PaymentSource.INTERNET_BANKING, refundedAmountCents: 5000, status: PaymentStatus.PARTIALLY_REFUNDED }),
      creditNote: { status: "AUTHORISED", total: 10 },
    });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({ where: { id: "pay-1" }, data: { refundedAmountCents: 3000 } });
  });

  it("repairs a lagging status upward from the floored local ledger", async () => {
    // Local ledger fully refunded but the status mirror lags at SUCCEEDED;
    // Xero derives 0. The floor keeps 10000c and the status is corrected
    // UPWARD to REFUNDED — upgrades from the floored value stay allowed.
    const result = await runRepair({
      paymentRow: payment({
        refundedAmountCents: 10000,
        status: PaymentStatus.SUCCEEDED,
      }),
      creditNote: { status: "VOIDED", total: 100 },
    });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay-1" },
      data: { status: PaymentStatus.REFUNDED },
    });
    expect(result).toEqual({ matchedPayments: 1, updatedPayments: 1 });
    expect(mocks.notifyXeroSyncError).toHaveBeenCalledTimes(1);
  });
});

// -----------------------------------------------------------------------------
// #4215 (`INV-PAY-118`): a refund request paid back by bank transfer moved the
// refunded total by its own amount and carries its own note, never the
// canonical one. A recount triggered by the canonical note keeps that cash,
// read from the request's completed hand-back - however its note stands.
// -----------------------------------------------------------------------------
describe("#4215: a refund request's paid-back cash survives a canonical-note recount", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.paymentUpdate.mockResolvedValue({});
  });

  const bankPayment = payment({
    source: PaymentSource.INTERNET_BANKING,
    amountCents: 20000,
    refundedAmountCents: 15000,
    status: PaymentStatus.PARTIALLY_REFUNDED,
  });

  it("MUTATION: keeps the request's $50 beside the canonical note's $100 - no write", async () => {
    mocks.manualRefundTaskFindMany.mockResolvedValue([{ id: "task-rr_1", status: "COMPLETED", reviewContext: null, paymentId: "pay-1", amountCents: 5000, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "refund-request-hand-back:rr_1" }]);

    const result = await runRepair({ paymentRow: bankPayment, creditNote: { status: "PAID", total: 100 } });

    // Before #4215 this wrote 10000: the request's cash dropped out.
    expect(mocks.paymentUpdate).not.toHaveBeenCalled();
    expect(result).toEqual({ matchedPayments: 1, updatedPayments: 0 });
  });

  it("#5711: retrying B alone keeps its hand-back but not the note already counted on A", async () => {
    const direct = payment({ source: PaymentSource.INTERNET_BANKING });
    const recipient = payment({ id: "pay-2", bookingId: "booking-2", source: PaymentSource.INTERNET_BANKING });
    mocks.paymentFindMany.mockResolvedValueOnce([direct, recipient]).mockResolvedValueOnce([recipient]);
    mocks.xeroObjectLinkFindMany.mockResolvedValue([]);
    mocks.manualRefundTaskFindMany.mockResolvedValue([
      { id: "task-rr_2", status: "COMPLETED", reviewContext: null, paymentId: recipient.id, amountCents: 1000, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "refund-request-hand-back:rr_2" },
    ]);
    mocks.paymentUpdateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });

    const result = await repairRefundedPaymentBusinessState({
      creditNoteId: "cn-current",
      creditNote: { status: CreditNote.StatusEnum.AUTHORISED, total: 50 },
      directPaymentIds: [direct.id],
      modificationRefundAmountsByPaymentId: new Map([[recipient.id, 5000]]),
    });

    expect(result).toEqual({ matchedPayments: 2, updatedPayments: 2 });
    expect(mocks.paymentUpdateMany.mock.calls.map(([{ where, data }]) => [where.id, data.refundedAmountCents])).toEqual([
      [direct.id, 5000], [recipient.id, 1000], [recipient.id, 1000],
    ]);
  });

  it("MUTATION (#5711, direct payment's row read on a retry): a note switched off on A still counts by its allocation on B", async () => {
    const direct = payment({ source: PaymentSource.INTERNET_BANKING });
    const recipient = payment({ id: "pay-2", bookingId: "booking-2", source: PaymentSource.INTERNET_BANKING });
    mocks.paymentFindMany.mockResolvedValueOnce([direct, recipient]).mockResolvedValueOnce([recipient]);
    // A's own refund row for the note is off, so A counts $0.00. Left unread on B's retry, the live reading would count on A instead.
    mocks.xeroObjectLinkFindMany.mockImplementation(async ({ where }: { where: { xeroObjectId?: string; role?: string; localId?: { in: string[] } } }) =>
      where.xeroObjectId === "cn-current" && where.role === "REFUND_CREDIT_NOTE" && where.localId?.in.includes(direct.id)
        ? [{ localId: direct.id, xeroObjectId: "cn-current", active: false, metadata: { status: "AUTHORISED", total: 50 } }]
        : []);
    const stillAsRead = vi.fn(async () => ({ id: direct.id }));
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback({ ...paymentRowTx, xeroObjectLink: prisma.xeroObjectLink, payment: { ...paymentRowTx.payment, findFirst: stillAsRead } }));
    mocks.paymentUpdateMany.mockResolvedValueOnce({ count: 0 });

    const result = await repairRefundedPaymentBusinessState({
      creditNoteId: "cn-current",
      creditNote: { status: CreditNote.StatusEnum.AUTHORISED, total: 50 },
      directPaymentIds: [direct.id],
      modificationRefundAmountsByPaymentId: new Map([[recipient.id, 5000]]),
    });

    expect(result).toEqual({ matchedPayments: 2, updatedPayments: 1 });
    // A is decided once and left at $0.00; B's lost claim and its retry both write the note's $50.00.
    expect(stillAsRead).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: expect.objectContaining({ id: direct.id, refundedAmountCents: 0 }) }));
    expect(mocks.paymentUpdateMany.mock.calls.map(([{ where, data }]) => [where.id, data.refundedAmountCents])).toEqual([[recipient.id, 5000], [recipient.id, 5000]]);
  });

  it("reads the completed refund-request hand-backs of the repaired payments, and no other task", async () => {
    await runRepair({ paymentRow: bankPayment, creditNote: { status: "PAID", total: 100 } });

    expect(mocks.manualRefundTaskFindMany).toHaveBeenCalledWith({
      // #4391: beside them, the void follow-ups in every status, which say whose refund was undone.
      where: { paymentId: { in: ["pay-1"] }, OR: [COMPLETED_REFUND_REQUEST_HAND_BACK_TASK_WHERE, BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE] },
      select: { id: true, status: true, paymentId: true, amountCents: true, kind: true, occurrenceKey: true, reviewContext: true },
    });
    expect(COMPLETED_REFUND_REQUEST_HAND_BACK_TASK_WHERE).toEqual({
      kind: "CANCELLED_BOOKING_HAND_BACK",
      status: "COMPLETED",
      occurrenceKey: { startsWith: "refund-request-hand-back:" },
    });
  });

  it("reads the requests after the payment row, so a completion between the reads loses the claim instead of being dropped", async () => {
    await runRepair({ paymentRow: bankPayment, creditNote: { status: "PAID", total: 100 } });

    const paymentRead = mocks.paymentFindMany.mock.invocationCallOrder[0]!;
    const requestRead = mocks.manualRefundTaskFindMany.mock.invocationCallOrder[0]!;
    expect(requestRead).toBeGreaterThan(paymentRead);
  });

  it("sums every request on the payment, and never one on another payment", async () => {
    mocks.manualRefundTaskFindMany.mockResolvedValue([
      { id: "task-rr_2", status: "COMPLETED", reviewContext: null, paymentId: "pay-1", amountCents: 3000, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "refund-request-hand-back:rr_2" },
      { id: "task-rr_3", status: "COMPLETED", reviewContext: null, paymentId: "pay-1", amountCents: 2000, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "refund-request-hand-back:rr_3" },
      { id: "task-rr_4", status: "COMPLETED", reviewContext: null, paymentId: "pay-other", amountCents: 4000, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "refund-request-hand-back:rr_4" },
    ]);

    await runRepair({ paymentRow: bankPayment, creditNote: { status: "PAID", total: 100 } });

    expect(mocks.paymentUpdate).not.toHaveBeenCalled();
  });

  it("an edit's note reconciled on the payment's invoice keeps the request's cash too", async () => {
    mocks.manualRefundTaskFindMany.mockResolvedValue([{ id: "task-rr_5", status: "COMPLETED", reviewContext: null, paymentId: "pay-1", amountCents: 5000, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "refund-request-hand-back:rr_5" }]);
    mocks.paymentFindMany.mockResolvedValue([{ ...bankPayment, refundedAmountCents: 7000 }]);
    mocks.xeroObjectLinkFindMany.mockResolvedValue([]);

    await repairRefundedPaymentBusinessState({
      creditNoteId: "cn-edit",
      creditNote: { status: "AUTHORISED", total: 20 } as never,
      directPaymentIds: [],
      modificationRefundAmountsByPaymentId: new Map([["pay-1", 2000]]),
    });

    // Before #4215 this wrote 2000: the edit's $20 alone.
    expect(mocks.paymentUpdate).not.toHaveBeenCalled();
  });

  it("the canonical note voided with no refund detail recorded: the Xero-derived figure is the request's cash alone, never the note's", async () => {
    mocks.manualRefundTaskFindMany.mockResolvedValue([{ id: "task-rr_6", status: "COMPLETED", reviewContext: null, paymentId: "pay-1", amountCents: 5000, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "refund-request-hand-back:rr_6" }]);

    await runRepair({ paymentRow: bankPayment, creditNote: { status: "VOIDED", total: 100 } });

    // The default detail is $0, so the #4162 floor has nothing to keep: this pins the recount's own sum.
    expect(mocks.paymentUpdate).toHaveBeenCalledWith({ where: { id: "pay-1" }, data: { refundedAmountCents: 5000 } });
  });

  it("the canonical note voided beside a recorded detail: the #4162 floor keeps the detail for the nightly follow-up", async () => {
    mocks.manualRefundTaskFindMany.mockResolvedValue([{ id: "task-rr_6", status: "COMPLETED", reviewContext: null, paymentId: "pay-1", amountCents: 5000, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "refund-request-hand-back:rr_6" }]);
    mocks.paymentTransactionAggregate.mockResolvedValue({ _sum: { refundedAmountCents: 15000 } });

    await runRepair({ paymentRow: bankPayment, creditNote: { status: "VOIDED", total: 100 } });

    expect(mocks.paymentUpdate).not.toHaveBeenCalled();
  });

  it("a total past the amount paid is clamped and reads REFUNDED", async () => {
    mocks.manualRefundTaskFindMany.mockResolvedValue([{ id: "task-rr_7", status: "COMPLETED", reviewContext: null, paymentId: "pay-1", amountCents: 15000, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "refund-request-hand-back:rr_7" }]);

    await runRepair({ paymentRow: bankPayment, creditNote: { status: "PAID", total: 100 } });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay-1" },
      data: { refundedAmountCents: 20000, status: PaymentStatus.REFUNDED },
    });
  });
});

// -----------------------------------------------------------------------------
// #3809 (review M2): an edit's invoice-allocated note for applied credit GIVEN
// BACK moves no cash. The inbound fold of modification notes into
// `Payment.refundedAmountCents` (Xero-authoritative for internet banking) must
// count only the notes that returned money - here the $30 bank hand-back of a
// $100 bank + $100 credit booking reduced by $150 at 50% less $20, not the $25
// of credit given back beside it.
// -----------------------------------------------------------------------------
describe("#3809: a give-back's account-credit note is not a cash refund", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.paymentUpdate.mockResolvedValue({});
    mocks.paymentFindMany.mockResolvedValue([
      payment({ source: PaymentSource.INTERNET_BANKING, refundedAmountCents: 3000, status: PaymentStatus.PARTIALLY_REFUNDED }),
    ]);
    mocks.xeroObjectLinkFindMany.mockImplementation(async ({ where }: { where: { role?: unknown; xeroObjectType?: string } }) => {
      if (readsNoteAllocations(where)) {
        return withNoteRole([
          { localId: "pay-1", xeroObjectId: "alloc-hand-back", metadata: { creditNoteId: "cn-hand-back", invoiceId: "inv-1", amountCents: 3000 } },
          { localId: "pay-1", xeroObjectId: "alloc-give-back", metadata: { creditNoteId: "cn-give-back", invoiceId: "inv-1", amountCents: 2500 } },
        ]);
      }
      if (where.role === "MODIFICATION_CREDIT_NOTE") {
        return [
          { xeroObjectId: "cn-hand-back", metadata: { status: "AUTHORISED" } },
          { xeroObjectId: "cn-give-back", metadata: { status: "AUTHORISED" } },
        ];
      }
      return [];
    });
    mocks.xeroSyncOperationFindMany.mockResolvedValue([
      { xeroObjectId: "cn-hand-back", requestPayload: { refundMethod: "internet-banking" } },
      { xeroObjectId: "cn-give-back", requestPayload: { refundMethod: "account-credit", reviewTaskId: "applied-credit-give-back" } },
    ]);
  });

  it("MUTATION: an unrelated inbound note leaves the bank payment's refunded total at the $30 actually handed back", async () => {
    await repairRefundedPaymentBusinessState({
      creditNoteId: "cn-current",
      creditNote: { status: "AUTHORISED", total: 0 } as never,
      directPaymentIds: [],
      modificationRefundAmountsByPaymentId: new Map([["pay-1", 0]]),
    });

    // Before #3809's fix this wrote 5500: the $25 of credit folded in as cash.
    expect(mocks.paymentUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ refundedAmountCents: 5500 }) }));
    const writes = mocks.paymentUpdate.mock.calls.map((call) => call[0].data.refundedAmountCents).filter((cents) => cents !== undefined);
    expect(writes.every((cents) => cents === 3000)).toBe(true);
  });
});

// #3954 (owner decision 10 Oct 2026, "Auto credit note"): a reduction's
// invoice-correction note for the part of an unpaid ask the primary invoice had
// billed credits money the member never paid, so it moves no cash either.
describe("#3954: a billed-offset invoice-correction note is not a cash refund", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.paymentUpdate.mockResolvedValue({});
    mocks.paymentFindMany.mockResolvedValue([
      payment({ source: PaymentSource.INTERNET_BANKING, refundedAmountCents: 3000, status: PaymentStatus.PARTIALLY_REFUNDED }),
    ]);
    mocks.xeroObjectLinkFindMany.mockImplementation(async ({ where }: { where: { role?: unknown; xeroObjectType?: string } }) => {
      if (readsNoteAllocations(where)) {
        return withNoteRole([
          { localId: "pay-1", xeroObjectId: "alloc-hand-back", metadata: { creditNoteId: "cn-hand-back", invoiceId: "inv-1", amountCents: 3000 } },
          { localId: "pay-1", xeroObjectId: "alloc-billed-offset", metadata: { creditNoteId: "cn-billed-offset", invoiceId: "inv-1", amountCents: 2000 } },
        ]);
      }
      if (where.role === "MODIFICATION_CREDIT_NOTE") {
        return [
          { xeroObjectId: "cn-hand-back", metadata: { status: "AUTHORISED" } },
          { xeroObjectId: "cn-billed-offset", metadata: { status: "AUTHORISED" } },
        ];
      }
      return [];
    });
    mocks.xeroSyncOperationFindMany.mockResolvedValue([
      { xeroObjectId: "cn-hand-back", requestPayload: { refundMethod: "internet-banking" } },
      { xeroObjectId: "cn-billed-offset", requestPayload: { noteWording: "invoice-correction", reviewTaskId: "unpaid-ask-billed-offset" } },
    ]);
  });

  it("MUTATION: the bank payment's refunded total stays at the $30 actually handed back", async () => {
    await repairRefundedPaymentBusinessState({
      creditNoteId: "cn-current",
      creditNote: { status: "AUTHORISED", total: 0 } as never,
      directPaymentIds: [],
      modificationRefundAmountsByPaymentId: new Map([["pay-1", 0]]),
    });

    expect(mocks.paymentUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ refundedAmountCents: 5000 }) }));
    const writes = mocks.paymentUpdate.mock.calls.map((call) => call[0].data.refundedAmountCents).filter((cents) => cents !== undefined);
    expect(writes.every((cents) => cents === 3000)).toBe(true);
  });
});

// #4095 (PR #4437 review, L1): the recount adds a note's allocations up per
// note, by the rule the kept settle uses (`sumAppliedCentsByCreditNote`), and
// counts one allocation once however many links hold it.
describe("a modification note's allocations are summed per note, each allocation once (#4095 L1)", () => {
  type AllocationLink = LinkRow & { xeroObjectId: string; updatedAt: Date };
  const allocation = (
    xeroObjectId: string,
    invoiceId: string | undefined,
    amountCents: number | undefined,
    updatedAt = "2026-06-01T00:00:00.000Z",
    role = NOTE_ALLOCATION_ROLE,
  ): AllocationLink => ({
    localModel: "Payment",
    localId: "pay-1",
    xeroObjectId,
    role,
    metadata: { creditNoteId: "cn-refund", invoiceId, amountCents },
    updatedAt: new Date(updatedAt),
  });
  // On the edit, as the inbound sync and an older repair link an edit's note.
  const onEdit = (link: AllocationLink): AllocationLink => ({ ...link, localModel: "BookingModification", localId: "mod-1" });
  // Every allocation link in the store, each query getting those its where matches.
  let paymentLinks: AllocationLink[] = [];
  let invoiceLinks: AllocationLink[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    paymentLinks = [];
    invoiceLinks = [];
    mocks.paymentUpdate.mockResolvedValue({});
    mocks.xeroObjectLinkFindMany.mockImplementation(async ({ where }: { where: LinkWhere & { xeroObjectType?: string } }) => {
      if (readsNoteAllocations(where)) return [...paymentLinks, ...invoiceLinks].filter((link) => linkMatches(link, where));
      if (where.role === "MODIFICATION_CREDIT_NOTE") return [{ xeroObjectId: "cn-refund", metadata: { status: "AUTHORISED" } }];
      return [];
    });
    // A cash refund note, so no no-cash or correction rule applies.
    mocks.xeroSyncOperationFindMany.mockResolvedValue([
      { xeroObjectId: "cn-refund", requestPayload: { refundMethod: "internet-banking" } },
    ]);
  });

  const recount = () =>
    repairRefundedPaymentBusinessState({
      creditNoteId: "cn-current",
      creditNote: { status: "AUTHORISED", total: 0 } as never,
      directPaymentIds: [],
      modificationRefundAmountsByPaymentId: new Map([["pay-1", 0]]),
    });
  const refundedWrites = () =>
    mocks.paymentUpdate.mock.calls.map((call) => call[0].data.refundedAmountCents).filter((cents) => cents !== undefined);
  // The payment also links cn-refund directly as its refund note, with this metadata.
  const linkAsRefundNote = (metadata: Record<string, unknown>) => {
    const findLinks = mocks.xeroObjectLinkFindMany.getMockImplementation()!;
    mocks.xeroObjectLinkFindMany.mockImplementation(async (args: { where: { role?: { in: string[] } } }) =>
      args.where.role && typeof args.where.role === "object" && args.where.role.in?.includes("REFUND_CREDIT_NOTE")
        ? [{ localId: "pay-1", xeroObjectId: "cn-refund", role: "REFUND_CREDIT_NOTE", active: true, metadata }]
        : findLinks(args),
    );
  };

  it("MUTATION: a note applied as $60 and $40 counts 6000 + 4000 = 10000, never one part", async () => {
    // Two allocations, one per invoice, on the payment's own (older) links: the
    // sync writes one link per note and invoice, its parts already summed.
    mocks.paymentFindMany.mockResolvedValue([payment({ source: PaymentSource.INTERNET_BANKING, amountCents: 30_000 })]);
    paymentLinks = [allocation("alloc-60", "inv-1", 6000), allocation("alloc-40", "inv-2", 4000)];

    await recount();
    expect(refundedWrites()).toEqual([10_000]);
  });

  it("one allocation held by the payment's link and found by its invoice too counts once", async () => {
    mocks.paymentFindMany.mockResolvedValue([payment({ source: PaymentSource.INTERNET_BANKING, amountCents: 30_000, xeroInvoiceId: "inv-1" })]);
    paymentLinks = [allocation("alloc-60", "inv-1", 6000)];
    invoiceLinks = [onEdit(allocation("alloc-60", "inv-1", 6000))];

    await recount();
    expect(refundedWrites()).toEqual([6000]);
  });

  it("MUTATION: a bank note the payment links as its refund note and holds an allocation of counts once, by that link", async () => {
    mocks.paymentFindMany.mockResolvedValue([payment({ source: PaymentSource.INTERNET_BANKING, amountCents: 30_000, xeroInvoiceId: "inv-1" })]);
    paymentLinks = [allocation("alloc-60", "inv-1", 6000)];
    linkAsRefundNote({ amountCents: 6000, status: "AUTHORISED", total: 60 });

    await recount();
    expect(refundedWrites()).toEqual([6000]);
  });

  it("MUTATION: an older amount left active beside the re-synced allocation counts the newest only, never both", async () => {
    // Applied at $60 by the app, then raised to $100 in Xero: the sync writes a
    // new link (its id carries the amount) and the $60 one stays active.
    mocks.paymentFindMany.mockResolvedValue([payment({ source: PaymentSource.INTERNET_BANKING, amountCents: 30_000 })]);
    paymentLinks = [allocation("alloc-100", "inv-1", 10_000, "2026-06-15T00:00:00.000Z"), allocation("alloc-60", "inv-1", 6000)];

    await recount();
    expect(refundedWrites()).toEqual([10_000]);
  });

  // #4444 (`INV-PAY-126`): a card payment's earlier edit notes are found by its
  // invoice too, as a bank transfer's are; only the floors differ by source.
  // Against a real database: card-recount-earlier-edit-note.realdb.test.ts.
  describe("a card payment's earlier edit note found by its invoice (#4444)", () => {
    const CARD_PAYMENT = (refundedAmountCents: number) =>
      payment({ amountCents: 40_000, xeroInvoiceId: "inv-1", refundedAmountCents, status: PaymentStatus.PARTIALLY_REFUNDED });
    // A later edit's $30 note being synced, allocated to the same invoice.
    const recountWithLaterNote = () =>
      repairRefundedPaymentBusinessState({
        creditNoteId: "cn-current",
        creditNote: { status: "AUTHORISED", total: 30 } as never,
        directPaymentIds: [],
        modificationRefundAmountsByPaymentId: new Map([["pay-1", 3000]]),
      });

    beforeEach(() => {
      mocks.notifyXeroSyncError.mockResolvedValue(undefined);
      // The cap at Stripe's refunds out of the way unless a case sets it, so what the links count shows.
      stripeRecorded(40_000);
      mocks.xeroSyncOperationFindMany.mockResolvedValue([{ xeroObjectId: "cn-refund", requestPayload: { refundMethod: "card" } }]);
      // The earlier edit's $50 note, on the edit.
      invoiceLinks = [onEdit(allocation("alloc-50", "inv-1", 5000))];
    });

    it("MUTATION: Stripe holds $80 - the recount reads $50 + $30, writes nothing and raises no divergence alert", async () => {
      mocks.paymentFindMany.mockResolvedValue([CARD_PAYMENT(8000)]);

      await recountWithLaterNote();
      expect(refundedWrites()).toEqual([]);
      expect(mocks.notifyXeroSyncError).not.toHaveBeenCalled();
    });

    it("MUTATION: Stripe has recorded only the $50 - the recount reads $80 but waits for Stripe: no write, no divergence alert", async () => {
      mocks.paymentFindMany.mockResolvedValue([CARD_PAYMENT(5000)]);
      stripeRecorded(5000);

      await recountWithLaterNote();
      // Owner decision 23 Nov 2026 (#4444): never above what Stripe recorded. Reading $30 alone would alert.
      expect(refundedWrites()).toEqual([]);
      expect(mocks.notifyXeroSyncError).not.toHaveBeenCalled();

      // Stripe's refunds reach $80 before its sync moved the ledger: the total follows them.
      stripeRecorded(8000);
      await recountWithLaterNote();
      expect(refundedWrites()).toEqual([8000]);
      expect(mocks.notifyXeroSyncError).not.toHaveBeenCalled();
    });

    it("MUTATION: an earlier note the payment also links as its refund note counts once, by that link", async () => {
      mocks.paymentFindMany.mockResolvedValue([CARD_PAYMENT(5000)]);
      linkAsRefundNote({ amountCents: 5000, status: "AUTHORISED", total: 50 });

      await recountWithLaterNote();
      expect(refundedWrites()).toEqual([8000]);
    });

    it("MUTATION: a refund-note link whose amount can't be read counts nothing, so the note's allocation still counts it once", async () => {
      mocks.paymentFindMany.mockResolvedValue([CARD_PAYMENT(5000)]);
      linkAsRefundNote({ status: "AUTHORISED" });

      await recountWithLaterNote();
      expect(refundedWrites()).toEqual([8000]);
    });

    it("MUTATION: an earlier edit note voided in Xero counts nothing", async () => {
      mocks.paymentFindMany.mockResolvedValue([
        payment({ amountCents: 40_000, xeroInvoiceId: "inv-1", refundedAmountCents: 0, status: PaymentStatus.SUCCEEDED }),
      ]);
      const findLinks = mocks.xeroObjectLinkFindMany.getMockImplementation()!;
      mocks.xeroObjectLinkFindMany.mockImplementation(async (args: { where: LinkWhere }) =>
        args.where.role === "MODIFICATION_CREDIT_NOTE"
          ? [{ xeroObjectId: "cn-refund", metadata: { status: "VOIDED" } }]
          : findLinks(args),
      );

      await recountWithLaterNote();
      expect(refundedWrites()).toEqual([3000]);
    });

    it("MUTATION: a card note being synced that the payment links as its refund note counts once, never again by its allocation", async () => {
      mocks.paymentFindMany.mockResolvedValue([payment({ amountCents: 40_000, xeroInvoiceId: "inv-1" })]);
      invoiceLinks = [];

      await repairRefundedPaymentBusinessState({
        creditNoteId: "cn-current",
        creditNote: { status: "AUTHORISED", total: 50 } as never,
        directPaymentIds: ["pay-1"],
        modificationRefundAmountsByPaymentId: new Map([["pay-1", 5000]]),
      });
      expect(refundedWrites()).toEqual([5000]);
    });

    it("MUTATION: a card note being synced whose refund-note link has no readable amount still counts once, by its allocation", async () => {
      mocks.paymentFindMany.mockResolvedValue([payment({ amountCents: 40_000, xeroInvoiceId: "inv-1" })]);
      invoiceLinks = [];
      const findLinks = mocks.xeroObjectLinkFindMany.getMockImplementation()!;
      // The payment's own refund-note row for the note being synced, its amount unreadable.
      const ownRow = { localId: "pay-1", xeroObjectId: "cn-current", active: true, metadata: { status: "AUTHORISED" } };
      mocks.xeroObjectLinkFindMany.mockImplementation(async (args: { where: { role?: unknown; xeroObjectId?: string } }) =>
        args.where.role === "REFUND_CREDIT_NOTE" && args.where.xeroObjectId === "cn-current" ? [ownRow] : findLinks(args),
      );
      // #4288: with that row the write is decided under the Payment row lock, re-reading it there.
      mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) =>
        callback({ $executeRaw: vi.fn(async () => 1), xeroObjectLink: { findMany: vi.fn(async () => [ownRow]) }, payment: { updateMany: mocks.paymentUpdateMany } }),
      );

      await repairRefundedPaymentBusinessState({
        creditNoteId: "cn-current",
        creditNote: { status: "AUTHORISED", total: 50 } as never,
        directPaymentIds: ["pay-1"],
        modificationRefundAmountsByPaymentId: new Map([["pay-1", 5000]]),
      });
      expect(refundedWrites()).toEqual([5000]);
    });
  });

  // #4786: an older repair could link a note's allocation role-less
  // (`CREDIT_NOTE_ALLOCATION`) on the note's own anchor, which the recount
  // finds by the payment's invoice. Each allocation counts once, by whichever
  // links record it (`distinctClearingAllocations`).
  describe("a role-less allocation link found by the payment's invoice (#4786)", () => {
    const BANK_PAYMENT = () => payment({ source: PaymentSource.INTERNET_BANKING, amountCents: 30_000, xeroInvoiceId: "inv-1" });

    it("an allocation linked with the note's own role only counts", async () => {
      mocks.paymentFindMany.mockResolvedValue([BANK_PAYMENT()]);
      invoiceLinks = [onEdit(allocation("alloc-60", "inv-1", 6000))];

      await recount();
      expect(refundedWrites()).toEqual([6000]);
    });

    it("MUTATION: an allocation linked only role-less counts too", async () => {
      mocks.paymentFindMany.mockResolvedValue([BANK_PAYMENT()]);
      invoiceLinks = [onEdit(allocation("alloc-60", "inv-1", 6000, undefined, ROLELESS_ALLOCATION_ROLE))];

      await recount();
      expect(refundedWrites()).toEqual([6000]);
      expect(mocks.xeroObjectLinkFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            xeroObjectType: "ALLOCATION",
            AND: expect.arrayContaining([
              { OR: [{ role: NOTE_ALLOCATION_ROLE }, { role: ROLELESS_ALLOCATION_ROLE, localModel: { not: "Payment" } }] },
            ]),
          }),
        }),
      );
    });

    it("MUTATION: the inbound mirror's own-role link and the role-less one for the same allocation count once", async () => {
      mocks.paymentFindMany.mockResolvedValue([BANK_PAYMENT()]);
      invoiceLinks = [
        onEdit(allocation("alloc-60", "inv-1", 6000, "2026-06-01T00:00:00.000Z", ROLELESS_ALLOCATION_ROLE)),
        onEdit(allocation("alloc-60", "inv-1", 6000, "2026-06-02T00:00:00.000Z")),
      ];

      await recount();
      expect(refundedWrites()).toEqual([6000]);
    });

    it("MUTATION: a role-less piece and the mirror's summed link count the summed figure once", async () => {
      // Never both: the mirror's own-role link sums the note's applications to
      // this invoice.
      mocks.paymentFindMany.mockResolvedValue([BANK_PAYMENT()]);
      invoiceLinks = [
        onEdit(allocation("alloc-40", "inv-1", 4000, "2026-06-01T00:00:00.000Z", ROLELESS_ALLOCATION_ROLE)),
        onEdit(allocation("alloc-100", "inv-1", 10_000, "2026-06-15T00:00:00.000Z")),
      ];

      await recount();
      expect(refundedWrites()).toEqual([10_000]);
    });

    it("MUTATION: a role-less link with no amount recorded counts nothing", async () => {
      mocks.paymentFindMany.mockResolvedValue([BANK_PAYMENT()]);
      invoiceLinks = [onEdit(allocation("alloc-x", "inv-1", undefined, undefined, ROLELESS_ALLOCATION_ROLE))];

      await recount();
      expect(refundedWrites()).toEqual([]);
    });

    it("MUTATION: the builder's per-allocation link and the mirror's summed link count once", async () => {
      mocks.paymentFindMany.mockResolvedValue([BANK_PAYMENT()]);
      invoiceLinks = [
        onEdit(allocation("alloc-100", "inv-1", 10_000, "2026-06-15T00:00:00.000Z")),
        onEdit(allocation("alloc-60", "inv-1", 6000, "2026-06-01T00:00:00.000Z")),
      ];

      await recount();
      expect(refundedWrites()).toEqual([10_000]);
    });

    it("MUTATION: a link recording a zero or negative amount counts nothing", async () => {
      mocks.paymentFindMany.mockResolvedValue([BANK_PAYMENT()]);
      invoiceLinks = [onEdit(allocation("alloc-60", "inv-1", 6000))];
      paymentLinks = [allocation("alloc-neg", "inv-2", -500), allocation("alloc-zero", "inv-3", 0)];

      await recount();
      expect(refundedWrites()).toEqual([6000]);
    });

    it.each([
      ["no amount", undefined],
      ["a zero amount", 0],
      ["a negative amount", -500],
    ])("MUTATION: a newer own-role link with %s never hides an older one on the same note and invoice", async (_label, amountCents) => {
      mocks.paymentFindMany.mockResolvedValue([BANK_PAYMENT()]);
      invoiceLinks = [
        onEdit(allocation("alloc-60", "inv-1", 6000, "2026-06-01T00:00:00.000Z")),
        onEdit(allocation("alloc-later", "inv-1", amountCents, "2026-06-03T00:00:00.000Z")),
      ];

      await recount();
      expect(refundedWrites()).toEqual([6000]);
    });

    it("MUTATION: a generic retry's role-less link replaying an older allocation after the mirror's sum never replaces it", async () => {
      // The mirror recorded the note's $100 on this invoice; the generic
      // ALLOCATE retry, which names no role, then linked an older $60 result.
      mocks.paymentFindMany.mockResolvedValue([BANK_PAYMENT()]);
      invoiceLinks = [
        onEdit(allocation("alloc-100", "inv-1", 10_000, "2026-06-03T00:00:00.000Z")),
        onEdit(allocation("alloc-60", "inv-1", 6000, "2026-06-05T00:00:00.000Z", ROLELESS_ALLOCATION_ROLE)),
      ];

      await recount();
      expect(refundedWrites()).toEqual([10_000]);
    });

    it("MUTATION: a link naming no invoice is no allocation it can key, so it counts nothing", async () => {
      // Before #4786 it counted under its own link id; no writer records an
      // allocation link without the invoice.
      mocks.paymentFindMany.mockResolvedValue([BANK_PAYMENT()]);
      paymentLinks = [allocation("alloc-60", undefined, 6000)];

      await recount();
      expect(refundedWrites()).toEqual([]);
    });

    it("MUTATION: a payment's own role-less links are not read, by the payment or by its invoice - they mirror its refund and account notes, which the direct total counts", async () => {
      // Same invoice as the bank payment, so the by-invoice query would find it
      // but for its anchor.
      mocks.paymentFindMany.mockResolvedValue([BANK_PAYMENT()]);
      paymentLinks = [allocation("alloc-60", "inv-1", 6000, undefined, ROLELESS_ALLOCATION_ROLE)];

      await recount();
      expect(refundedWrites()).toEqual([]);
      expect(mocks.xeroObjectLinkFindMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ localModel: "Payment", role: NOTE_ALLOCATION_ROLE, xeroObjectType: "ALLOCATION" }) }),
      );
    });
  });
});

describe("an organiser-settled child's mirror is raised only by Stripe evidence (#3653)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.paymentUpdate.mockResolvedValue({});
    mocks.notifyXeroSyncError.mockResolvedValue(undefined);
  });

  it("does not raise the child's mirror past the refunds Stripe recorded", async () => {
    mocks.paymentRefundAggregate.mockResolvedValue({ _sum: { amountCents: 1500 } });
    await runRepair({
      paymentRow: payment({
        refundedAmountCents: 1000,
        status: PaymentStatus.PARTIALLY_REFUNDED,
        booking: { organiserSettled: true },
      }),
      creditNote: { status: "AUTHORISED", total: 30 },
    });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay-1" },
      data: { refundedAmountCents: 1500 },
    });
  });

  it("writes nothing when Stripe recorded no more than the mirror already holds", async () => {
    mocks.paymentRefundAggregate.mockResolvedValue({ _sum: { amountCents: null } });
    const result = await runRepair({
      paymentRow: payment({
        refundedAmountCents: 1000,
        status: PaymentStatus.PARTIALLY_REFUNDED,
        booking: { organiserSettled: true },
      }),
      creditNote: { status: "AUTHORISED", total: 30 },
    });

    expect(mocks.paymentUpdate).not.toHaveBeenCalled();
    expect(result).toEqual({ matchedPayments: 1, updatedPayments: 0 });
  });
});

// #3979 (`INV-PAY-125`): an invoice correction is not a refund, so a re-sync can
// take an older fold off a payment nothing was ever captured on. The payment
// goes back to its uncaptured state; it never reads as paid.
describe("repairRefundedPaymentBusinessState undoing a fold on a never-captured payment (#3979)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.paymentUpdate.mockResolvedValue({});
  });

  const folded = () =>
    payment({
      source: PaymentSource.INTERNET_BANKING,
      amountCents: 30_000,
      refundedAmountCents: 10_000,
      status: PaymentStatus.PARTIALLY_REFUNDED,
    });

  it("returns the payment to its PRIMARY row's PENDING, never SUCCEEDED", async () => {
    mocks.paymentTransactionFindMany.mockResolvedValue([
      { kind: "PRIMARY", status: PaymentStatus.PENDING, createdAt: new Date("2026-06-01T00:00:00.000Z") },
    ]);

    await runRepair({ paymentRow: folded(), creditNote: { status: "VOIDED", total: 100 } });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay-1" },
      data: { refundedAmountCents: 0, status: PaymentStatus.PENDING },
    });
  });

  it("a cancelled booking's never-captured payment goes back to FAILED", async () => {
    mocks.paymentTransactionFindMany.mockResolvedValue([
      { kind: "PRIMARY", status: PaymentStatus.FAILED, createdAt: new Date("2026-06-01T00:00:00.000Z") },
    ]);

    await runRepair({ paymentRow: folded(), creditNote: { status: "VOIDED", total: 100 } });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay-1" },
      data: { refundedAmountCents: 0, status: PaymentStatus.FAILED },
    });
  });

  it("a payment still PROCESSING goes back to PROCESSING", async () => {
    mocks.paymentTransactionFindMany.mockResolvedValue([
      { kind: "PRIMARY", status: PaymentStatus.PROCESSING, createdAt: new Date("2026-06-01T00:00:00.000Z") },
    ]);

    await runRepair({ paymentRow: folded(), creditNote: { status: "VOIDED", total: 100 } });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay-1" },
      data: { refundedAmountCents: 0, status: PaymentStatus.PROCESSING },
    });
  });

  it("a replay of the void writes nothing more", async () => {
    mocks.paymentTransactionFindMany.mockResolvedValue([
      { kind: "PRIMARY", status: PaymentStatus.PENDING, createdAt: new Date("2026-06-01T00:00:00.000Z") },
    ]);
    const restored = payment({ source: PaymentSource.INTERNET_BANKING, amountCents: 30_000, refundedAmountCents: 0, status: PaymentStatus.PENDING });

    const result = await runRepair({ paymentRow: restored, creditNote: { status: "VOIDED", total: 100 } });

    expect(mocks.paymentUpdateMany).not.toHaveBeenCalled();
    expect(result).toEqual({ matchedPayments: 1, updatedPayments: 0 });
  });

  it("a captured payment still un-refunds to SUCCEEDED", async () => {
    mocks.paymentTransactionFindMany.mockResolvedValue([
      { kind: "PRIMARY", status: PaymentStatus.PARTIALLY_REFUNDED, createdAt: new Date("2026-06-01T00:00:00.000Z") },
    ]);

    await runRepair({ paymentRow: folded(), creditNote: { status: "VOIDED", total: 100 } });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay-1" },
      data: { refundedAmountCents: 0, status: PaymentStatus.SUCCEEDED },
    });
  });
});

describe("the un-refund guard's limits and the write's claim (#3979 review C)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.paymentUpdate.mockResolvedValue({});
  });

  const folded = (overrides: Record<string, unknown> = {}) =>
    payment({
      source: PaymentSource.INTERNET_BANKING,
      amountCents: 30_000,
      refundedAmountCents: 10_000,
      status: PaymentStatus.PARTIALLY_REFUNDED,
      ...overrides,
    });

  it("writes only through a claim on the whole row it read", async () => {
    mocks.paymentTransactionFindMany.mockResolvedValue([
      { kind: "PRIMARY", status: PaymentStatus.PENDING, createdAt: new Date("2026-06-01T00:00:00.000Z") },
    ]);
    const readAt = new Date("2026-06-30T00:00:00.000Z");

    await runRepair({ paymentRow: folded({ updatedAt: readAt }), creditNote: { status: "VOIDED", total: 100 } });

    expect(mocks.paymentUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "pay-1",
        status: PaymentStatus.PARTIALLY_REFUNDED,
        refundedAmountCents: 10_000,
        amountCents: 30_000,
        updatedAt: readAt,
      },
      data: { refundedAmountCents: 0, status: PaymentStatus.PENDING },
    });
    // An ordinary payment's restore takes no lock(1): its rows decide it. Its Payment row is all it takes (#5561).
    expect(paymentRowTx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(paymentRowTx.$executeRaw.mock.calls[0]![0].join("?")).toMatch(/"Payment".*FOR (NO KEY )?UPDATE/s);
    expect(excess.record).toHaveBeenCalledWith(paymentRowTx, {
      payment: expect.objectContaining({ id: "pay-1", refundedAmountCents: 10_000 }),
      decided: expect.objectContaining({ refundedAmountCents: 0 }),
      creditNoteId: "cn-current",
    });
  });

  it("MUTATION (#5561): a recount naming no note asks too: it cannot tell which note stopped counting", async () => {
    mocks.paymentFindMany.mockResolvedValue([folded()]);
    mocks.xeroObjectLinkFindMany.mockResolvedValue([]);
    mocks.paymentTransactionFindMany.mockResolvedValue([
      { kind: "PRIMARY", status: PaymentStatus.SUCCEEDED, createdAt: new Date("2026-06-01T00:00:00.000Z") },
    ]);
    await repairRefundedPaymentBusinessState({ creditNoteId: null, creditNote: { status: "AUTHORISED" } as never, directPaymentIds: ["pay-1"], modificationRefundAmountsByPaymentId: new Map() });
    expect(mocks.paymentUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { refundedAmountCents: 0, status: PaymentStatus.SUCCEEDED } }));
    expect(excess.record).toHaveBeenCalledTimes(1);
    expect(excess.record).toHaveBeenCalledWith(paymentRowTx, expect.objectContaining({ creditNoteId: null }));
  });

  it("MUTATION (#5561): a lowered bank transfer whose claim is lost records no excess", async () => {
    mocks.paymentTransactionFindMany.mockResolvedValue([
      { kind: "PRIMARY", status: PaymentStatus.SUCCEEDED, createdAt: new Date("2026-06-01T00:00:00.000Z") },
    ]);
    mocks.paymentUpdateMany.mockResolvedValue({ count: 0 });
    const result = await runRepair({ paymentRow: folded(), creditNote: { status: "VOIDED", total: 100 } });
    expect(result.unsettledPaymentIds).toEqual(["pay-1"]);
    expect(mocks.paymentUpdateMany).toHaveBeenCalled();
    expect(excess.record).not.toHaveBeenCalled();
  });

  it("#5561: a raised bank transfer opens no transaction and records no excess", async () => {
    mocks.paymentTransactionFindMany.mockResolvedValue([
      { kind: "PRIMARY", status: PaymentStatus.SUCCEEDED, createdAt: new Date("2026-06-01T00:00:00.000Z") },
    ]);
    await runRepair({ paymentRow: folded(), creditNote: { status: "AUTHORISED", total: 150 } });
    expect(mocks.paymentUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { refundedAmountCents: 15_000 } }));
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(excess.record).not.toHaveBeenCalled();
  });

  it("MUTATION: a cancel between the repair's read and its write is never overwritten - the re-run leaves the cancelled status", async () => {
    mocks.paymentTransactionFindMany.mockResolvedValue([
      { kind: "PRIMARY", status: PaymentStatus.PENDING, createdAt: new Date("2026-06-01T00:00:00.000Z") },
    ]);
    // The cancel flips the never-captured payment FAILED after the repair read it PARTIALLY_REFUNDED.
    mocks.paymentFindMany
      .mockResolvedValueOnce([folded({ updatedAt: new Date("2026-06-30T00:00:00.000Z") })])
      .mockResolvedValueOnce([folded({ status: PaymentStatus.FAILED, updatedAt: new Date("2026-07-01T00:00:00.000Z") })]);
    mocks.xeroObjectLinkFindMany.mockResolvedValue([]);
    mocks.paymentUpdateMany.mockImplementationOnce(async () => ({ count: 0 }));

    const result = await repairRefundedPaymentBusinessState({
      creditNoteId: "cn-current",
      creditNote: { status: "VOIDED", total: 100 } as never,
      directPaymentIds: ["pay-1"],
      modificationRefundAmountsByPaymentId: new Map(),
    });

    // The first pass would have written PENDING over the cancel; it lost its claim.
    expect(mocks.paymentUpdateMany.mock.calls[0][0].data).toEqual({ refundedAmountCents: 0, status: PaymentStatus.PENDING });
    // The re-run claims the cancelled row and writes the figure alone.
    expect(mocks.paymentUpdateMany).toHaveBeenCalledTimes(2);
    expect(mocks.paymentUpdateMany.mock.calls[1][0]).toMatchObject({ where: { status: PaymentStatus.FAILED }, data: { refundedAmountCents: 0 } });
    expect(mocks.paymentUpdateMany.mock.calls[1][0].data).not.toHaveProperty("status");
    expect(result.updatedPayments).toBe(1);
  });

  it("MUTATION: a settle that KEEPS the stored figure between the repair's read and its write is never overwritten - the repair re-runs from scratch (#3979 final review)", async () => {
    // $300 invoiced, a $100 correction already folded in, the payment never
    // captured when the repair reads it: the correction does not count there,
    // so the repair would write $0 refunded. Before it writes, the settle
    // records the receipt and KEEPS the stored $300 - status and refunded total
    // unchanged, the row touched. Writing $0 would leave a net of $300 against
    // $200 of cash.
    let settled = false;
    const receipt = () => ({
      paymentId: "pay-1",
      kind: "PRIMARY",
      source: PaymentSource.INTERNET_BANKING,
      status: settled ? PaymentStatus.SUCCEEDED : PaymentStatus.PENDING,
      reason: "internet_banking_booking_payment",
      createdAt: new Date("2026-06-01T00:00:00.000Z"),
    });
    mocks.paymentTransactionFindMany.mockImplementation(async () => [receipt()]);
    const row = (updatedAt: string) =>
      folded({ xeroInvoiceId: "inv-1", updatedAt: new Date(updatedAt) });
    mocks.paymentFindMany
      .mockResolvedValueOnce([row("2026-06-30T00:00:00.000Z")])
      .mockResolvedValueOnce([row("2026-07-01T00:00:00.000Z")]);
    mocks.xeroObjectLinkFindMany.mockImplementation(async ({ where }: { where: { role?: unknown; xeroObjectType?: string } }) => {
      if (readsNoteAllocations(where)) {
        return withNoteRole([{ localId: "mod-1", xeroObjectId: "alloc-correction", metadata: { creditNoteId: "cn-correction", invoiceId: "inv-1", amountCents: 10_000 } }]);
      }
      if (where.role === "MODIFICATION_CREDIT_NOTE") {
        return [{ xeroObjectId: "cn-correction", metadata: { status: "AUTHORISED" } }];
      }
      return [];
    });
    mocks.xeroSyncOperationFindMany.mockResolvedValue([
      { xeroObjectId: "cn-correction", localModel: "BookingModification", requestPayload: { noteWording: "invoice-correction" } },
    ]);
    mocks.paymentUpdateMany.mockImplementationOnce(async () => {
      settled = true;
      return { count: 0 };
    });
    const recompute = vi.fn().mockResolvedValue(new Map());

    const result = await repairRefundedPaymentBusinessState({
      creditNoteId: "cn-current",
      creditNote: { status: "VOIDED", total: 100 } as never,
      directPaymentIds: ["pay-1"],
      modificationRefundAmountsByPaymentId: new Map(),
      recomputeModificationRefundAmounts: recompute,
    });

    // The first pass would have written $0; it lost its claim.
    expect(mocks.paymentUpdateMany.mock.calls[0][0].data).toMatchObject({ refundedAmountCents: 0 });
    // The re-run read everything again, the current note's share included,
    // and now counts the correction against the stored-figure receipt: the
    // $100 stays, so it writes nothing.
    expect(recompute).toHaveBeenCalledTimes(1);
    expect(mocks.paymentFindMany).toHaveBeenCalledTimes(2);
    expect(mocks.paymentUpdateMany).toHaveBeenCalledTimes(1);
    expect(result.updatedPayments).toBe(0);
  });
});

// #3911 (`INV-PAY-126`; owner decisions 15 Oct and 11 Nov 2026): a void that takes the last refund off a bank-transfer
// payment proves no capture for a group joiner the organiser paid for, or for a payment with no payment records. The
// recount decides those two under lock(1) then the Payment row: SUCCEEDED only for a joiner whose organiser's combined
// payment is recorded as paid; otherwise the figure alone, the status left, and one officer alert after the commit.
describe("a void on a payment with no proof of capture is decided under lock(1) (#3911)", () => {
  const readAt = new Date("2026-06-30T00:00:00.000Z");
  const folded = (overrides: Record<string, unknown> = {}) =>
    payment({
      source: PaymentSource.INTERNET_BANKING,
      amountCents: 30_000,
      refundedAmountCents: 10_000,
      status: PaymentStatus.PARTIALLY_REFUNDED,
      updatedAt: readAt,
      ...overrides,
    });
  const child = (overrides: Record<string, unknown> = {}) => folded({ booking: { organiserSettled: true }, ...overrides });
  const AS_READ = { id: "pay-1", status: PaymentStatus.PARTIALLY_REFUNDED, refundedAmountCents: 10_000, amountCents: 30_000, updatedAt: readAt };
  const CHILD_NOW = { bookingId: "booking-1", booking: { organiserSettled: true, parentBookingId: "organiser-1" } };
  const ORDINARY_NOW = { bookingId: "booking-1", booking: { organiserSettled: false, parentBookingId: null } };
  const VOID = { status: "VOIDED", total: 100 };

  /** The decision's transaction: what each read under the locks answers, and the order they ran in. */
  const HELD_SINCE = new Date("2026-06-30T06:00:00.000Z");
  function restoreTx(now: { payment?: unknown; settlementStatus?: string | null; rows?: unknown[]; recorded?: boolean | { heldSince: string } }) {
    const order: string[] = [];
    const tx = {
      $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
        order.push(strings.join("?").includes("pg_advisory_xact_lock(1)") ? "lock(1)" : "payment-row");
        return 1;
      }),
      payment: {
        findFirst: vi.fn(async () => {
          order.push("payment");
          return now.payment === undefined ? CHILD_NOW : now.payment;
        }),
        updateMany: mocks.paymentUpdateMany,
        // The payment's stamp as the locks hold it, after the decision's own write: the record's episode.
        findUniqueOrThrow: vi.fn(async () => ({ updatedAt: HELD_SINCE })),
      },
      paymentTransaction: {
        findMany: vi.fn(async () => {
          order.push("rows");
          return now.rows ?? [];
        }),
      },
      groupBookingSettlement: {
        findFirst: vi.fn(async () => {
          order.push("settlement");
          return now.settlementStatus ? { status: now.settlementStatus } : null;
        }),
      },
      // #3911: the officer's record, one per payment and reason, read and written under the Payment row lock.
      auditLog: {
        // A recorded row answers only a lookup for its own episode, as the JSON-path filter does.
        findFirst: vi.fn(async (args: { where: { AND: Array<{ metadata: { path: string[]; equals: unknown } }> } }) => {
          order.push("record?");
          if (!now.recorded) return null;
          const heldSince = now.recorded === true ? HELD_SINCE.toISOString() : now.recorded.heldSince;
          const asked = args.where.AND.find(({ metadata }) => metadata.path[0] === "heldSince")?.metadata.equals;
          return asked === undefined || asked === heldSince ? { id: "audit-1" } : null;
        }),
        create: vi.fn(async () => {
          order.push("record");
          return {};
        }),
      },
    };
    return { tx, order };
  }
  let inTransaction = false;
  const alertsSentInTransaction: boolean[] = [];
  function openWith(...clients: Array<ReturnType<typeof restoreTx>>) {
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
      const client = clients[Math.min(mocks.transaction.mock.calls.length, clients.length) - 1];
      inTransaction = true;
      try {
        return await callback(client.tx);
      } finally {
        inTransaction = false;
      }
    });
  }
  const sentAlerts = () => mocks.notifyXeroSyncError.mock.calls.map(([alert]) => alert as { errorType: string; operation: string; errorMessage: string });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.paymentUpdate.mockResolvedValue({});
    inTransaction = false;
    alertsSentInTransaction.length = 0;
    mocks.notifyXeroSyncError.mockImplementation(async () => {
      alertsSentInTransaction.push(inTransaction);
    });
  });

  it.each([PaymentStatus.SUCCEEDED, PaymentStatus.PARTIALLY_REFUNDED])(
    "a joiner whose organiser's combined payment is %s goes back to SUCCEEDED, with no alert",
    async (settlementStatus) => {
      const client = restoreTx({ settlementStatus });
      openWith(client);

      const result = await runRepair({ paymentRow: child(), creditNote: VOID });

      expect(mocks.paymentUpdateMany).toHaveBeenCalledTimes(1);
      expect(mocks.paymentUpdateMany).toHaveBeenCalledWith({ where: AS_READ, data: { refundedAmountCents: 0, status: PaymentStatus.SUCCEEDED } });
      expect(client.tx.groupBookingSettlement.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { groupBooking: { organiserBookingId: "organiser-1" } } }),
      );
      expect(mocks.notifyXeroSyncError).not.toHaveBeenCalled();
      expect(result).toEqual({ matchedPayments: 1, updatedPayments: 1 });
    },
  );

  it("takes lock(1), then the Payment row, then reads; on the lock(1) holders' budget (INV-LOCK-002, INV-LOCK-006)", async () => {
    const client = restoreTx({ settlementStatus: PaymentStatus.SUCCEEDED });
    openWith(client);

    await runRepair({ paymentRow: child(), creditNote: VOID });

    expect(client.order.slice(0, 2)).toEqual(["lock(1)", "payment-row"]);
    expect(client.order.slice(2).sort()).toEqual(["payment", "settlement"]);
    expect(client.tx.payment.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: AS_READ }));
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { maxWait: 10_000, timeout: 30_000 });
  });

  it.each([PaymentStatus.PENDING, PaymentStatus.FAILED, PaymentStatus.REFUNDED, null])(
    "MUTATION (settlement re-read): a joiner whose organiser's combined payment is %s keeps its status; the figure follows Xero; one alert after the commit",
    async (settlementStatus) => {
      openWith(restoreTx({ settlementStatus }));

      const result = await runRepair({ paymentRow: child(), creditNote: { ...VOID, creditNoteNumber: "CN-0042" } });

      expect(mocks.paymentUpdateMany).toHaveBeenCalledTimes(1);
      expect(mocks.paymentUpdateMany).toHaveBeenCalledWith({ where: AS_READ, data: { refundedAmountCents: 0 } });
      expect(result).toEqual({ matchedPayments: 1, updatedPayments: 1 });
      expect(sentAlerts()).toEqual([
        {
          errorType: "bank-transfer-paid-status-unconfirmed",
          operation: "inbound-credit-note-repair:cn-current",
          errorMessage: expect.stringMatching(/payment pay-1 on booking booking-1.*CN-0042.*group organiser.*PARTIALLY_REFUNDED.*bank/s),
        },
      ]);
      expect(alertsSentInTransaction).toEqual([false]);
    },
  );

  it("MUTATION (capture evidence): a payment with no payment records keeps its status, never SUCCEEDED or PENDING; one alert after the commit", async () => {
    const client = restoreTx({ payment: ORDINARY_NOW, rows: [] });
    openWith(client);
    mocks.paymentTransactionFindMany.mockResolvedValue([]);

    const result = await runRepair({ paymentRow: folded(), creditNote: VOID });

    expect(mocks.paymentUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.paymentUpdateMany).toHaveBeenCalledWith({ where: AS_READ, data: { refundedAmountCents: 0 } });
    // Not a joiner: no settlement can vouch for it.
    expect(client.tx.groupBookingSettlement.findFirst).not.toHaveBeenCalled();
    expect(client.order.slice(0, 2)).toEqual(["lock(1)", "payment-row"]);
    expect(result).toEqual({ matchedPayments: 1, updatedPayments: 1 });
    expect(sentAlerts()).toEqual([
      {
        errorType: "bank-transfer-paid-status-unconfirmed",
        operation: "inbound-credit-note-repair:cn-current",
        errorMessage: expect.stringMatching(/payment pay-1 on booking booking-1.*no payment record showing.*PARTIALLY_REFUNDED.*never paid.*bank/s),
      },
    ]);
    expect(alertsSentInTransaction).toEqual([false]);
  });

  it("MUTATION (once per payment): a replay of a payment already recorded writes nothing more and alerts nobody", async () => {
    const client = restoreTx({ settlementStatus: PaymentStatus.PENDING, recorded: true });
    openWith(client);
    const left = child({ refundedAmountCents: 0 });

    const result = await runRepair({ paymentRow: left, creditNote: VOID });

    expect(mocks.paymentUpdateMany).not.toHaveBeenCalled();
    expect(client.tx.auditLog.create).not.toHaveBeenCalled();
    expect(result).toEqual({ matchedPayments: 1, updatedPayments: 0 });
    expect(sentAlerts()).toEqual([]);
  });

  it("the first time a payment is left, its record is read and written under the locks, keyed on the payment and reason, then one alert goes after the commit", async () => {
    const client = restoreTx({ settlementStatus: PaymentStatus.PENDING });
    openWith(client);

    await runRepair({ paymentRow: child(), creditNote: VOID });

    expect(client.order.slice(0, 2)).toEqual(["lock(1)", "payment-row"]);
    expect(client.order.slice(-2)).toEqual(["record?", "record"]);
    expect(client.tx.payment.findUniqueOrThrow).toHaveBeenCalledWith({ where: { id: "pay-1" }, select: { updatedAt: true } });
    expect(client.tx.auditLog.findFirst).toHaveBeenCalledWith({
      where: {
        action: "xero.payment.paid-status-unconfirmed",
        entityId: "pay-1",
        AND: [
          { metadata: { path: ["reason"], equals: "organiser-settled-child" } },
          { metadata: { path: ["statusLeft"], equals: "PARTIALLY_REFUNDED" } },
          { metadata: { path: ["heldSince"], equals: HELD_SINCE.toISOString() } },
        ],
      },
      select: { id: true },
    });
    expect(client.tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "xero.payment.paid-status-unconfirmed", category: "xero", severity: "critical", entityId: "pay-1", targetId: "booking-1",
        metadata: expect.objectContaining({ reason: "organiser-settled-child", statusLeft: "PARTIALLY_REFUNDED", heldSince: HELD_SINCE.toISOString() }),
      }),
    });
    expect(sentAlerts()).toHaveLength(1);
    expect(alertsSentInTransaction).toEqual([false]);
  });

  it("MUTATION (once per episode): a row from an earlier episode, before the payment was written again, does not silence this one", async () => {
    const client = restoreTx({ settlementStatus: PaymentStatus.PENDING, recorded: { heldSince: "2026-06-01T00:00:00.000Z" } });
    openWith(client);

    await runRepair({ paymentRow: child(), creditNote: VOID });

    expect(client.tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(sentAlerts()).toHaveLength(1);
  });

  // The paid cancel path admits SUCCEEDED and PARTIALLY_REFUNDED only (`paymentEligibleForPaidCancelPath`), so the joiner's sentence turns on the status left.
  it.each([
    ["organiser-settled-child", PaymentStatus.PARTIALLY_REFUNDED, "treats this booking as fully paid: a cancellation will count the full amount as paid and owe it back, so do not cancel or refund it before checking the bank"],
    ["organiser-settled-child", PaymentStatus.REFUNDED, "treats this booking as paid and already refunded: a cancellation will keep that status and give nothing back, so do not refund it by hand before checking the bank"],
    ["no-payment-records", PaymentStatus.PARTIALLY_REFUNDED, "treats this booking as never paid: a cancellation will treat it as unpaid and give nothing back"],
    ["no-payment-records", PaymentStatus.REFUNDED, "treats this booking as never paid: a cancellation will treat it as unpaid and give nothing back"],
  ] as const)("the alert for %s left %s says how the app treats the booking until an officer corrects it", async (reason, statusLeft, meanwhile) => {
    const { paidStatusUnconfirmedMessage } = await import("@/lib/xero-inbound/unproven-unrefund");
    const message = paidStatusUnconfirmedMessage({ paymentId: "pay-1", bookingId: "booking-1", creditNoteId: "cn-current", creditNoteNumber: "CN-0042", reason, statusLeft });
    expect(message).toContain(`Its status was left as ${statusLeft}`);
    expect(message).toContain(`Until it is corrected, the app ${meanwhile}.`);
    expect(message).not.toContain("not marked paid or unpaid");
    if (statusLeft === PaymentStatus.REFUNDED) expect(message).not.toContain("owe it back");
  });

  it("MUTATION (claim fence): a payment another writer changed while the restore waited is left alone; the re-run decides what it left", async () => {
    // Another writer (a settle that kept the figure, say) touched the joiner's payment before the restore got the locks.
    const lost = restoreTx({ payment: null, settlementStatus: PaymentStatus.SUCCEEDED });
    const rerun = restoreTx({ settlementStatus: PaymentStatus.SUCCEEDED });
    openWith(lost, rerun);
    const touchedAt = new Date("2026-07-01T00:00:00.000Z");
    mocks.paymentFindMany.mockResolvedValueOnce([child()]).mockResolvedValueOnce([child({ updatedAt: touchedAt })]);
    mocks.xeroObjectLinkFindMany.mockResolvedValue([]);

    const result = await repairRefundedPaymentBusinessState({
      creditNoteId: "cn-current",
      creditNote: { status: "VOIDED", total: 100 } as never,
      directPaymentIds: ["pay-1"],
      modificationRefundAmountsByPaymentId: new Map(),
    });

    // The first pass asked for the row as it read it, found it changed, and read and wrote nothing more.
    expect(lost.tx.payment.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: AS_READ }));
    expect(lost.tx.groupBookingSettlement.findFirst).not.toHaveBeenCalled();
    // The re-run read the payment again and wrote through a claim on the row the other writer left.
    expect(mocks.paymentFindMany).toHaveBeenCalledTimes(2);
    expect(mocks.transaction).toHaveBeenCalledTimes(2);
    expect(mocks.paymentUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.paymentUpdateMany).toHaveBeenCalledWith({ where: { ...AS_READ, updatedAt: touchedAt }, data: { refundedAmountCents: 0, status: PaymentStatus.SUCCEEDED } });
    expect(result).toEqual({ matchedPayments: 1, updatedPayments: 1 });
    expect(mocks.notifyXeroSyncError).not.toHaveBeenCalled();
  });

  it("MUTATION (claim fence): a claim lost on every pass is handed back unsettled, with nothing written and no alert", async () => {
    openWith(restoreTx({ payment: null }));

    const result = await runRepair({ paymentRow: child(), creditNote: VOID });

    expect(mocks.transaction).toHaveBeenCalledTimes(2);
    expect(mocks.paymentUpdateMany).not.toHaveBeenCalled();
    expect(result).toEqual({ matchedPayments: 1, updatedPayments: 0, unsettledPaymentIds: ["pay-1"] });
    expect(mocks.notifyXeroSyncError).not.toHaveBeenCalled();
  });

  it("MUTATION (re-read under the locks): a receipt captured while the restore waited is not decided as missing; the re-run reads it", async () => {
    // Lock-free, the payment has no rows; under the locks a captured receipt is there.
    const captured = { kind: "PRIMARY", status: PaymentStatus.SUCCEEDED, createdAt: new Date("2026-06-01T00:00:00.000Z") };
    const client = restoreTx({ payment: ORDINARY_NOW, rows: [captured] });
    openWith(client);
    mocks.paymentTransactionFindMany.mockResolvedValueOnce([]).mockResolvedValue([captured]);

    const result = await runRepair({ paymentRow: folded(), creditNote: VOID });

    // The first pass wrote nothing; the re-run takes the ordinary rule's answer on its own claim, under the Payment row alone (#5561).
    expect(client.order.filter((step) => step === "lock(1)" || step === "payment-row")).toEqual(["lock(1)", "payment-row", "payment-row"]);
    expect(mocks.paymentUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.paymentUpdateMany).toHaveBeenCalledWith({ where: AS_READ, data: { refundedAmountCents: 0, status: PaymentStatus.SUCCEEDED } });
    expect(result).toEqual({ matchedPayments: 1, updatedPayments: 1 });
    expect(mocks.notifyXeroSyncError).not.toHaveBeenCalled();
  });

  it("a joiner that stopped being organiser-settled while the restore waited is decided again, not by the settlement", async () => {
    const client = restoreTx({ payment: ORDINARY_NOW, settlementStatus: PaymentStatus.SUCCEEDED });
    openWith(client);

    const result = await runRepair({ paymentRow: child(), creditNote: VOID });

    expect(client.tx.groupBookingSettlement.findFirst).not.toHaveBeenCalled();
    expect(mocks.paymentUpdateMany).not.toHaveBeenCalled();
    expect(result).toEqual({ matchedPayments: 1, updatedPayments: 0, unsettledPaymentIds: ["pay-1"] });
  });

  it("one alert per payment per recount: a lost first pass alerts nothing, the re-run's decision alerts once", async () => {
    openWith(restoreTx({ payment: null }), restoreTx({ settlementStatus: PaymentStatus.PENDING }));

    const result = await runRepair({ paymentRow: child(), creditNote: VOID });

    expect(mocks.transaction).toHaveBeenCalledTimes(2);
    expect(mocks.paymentUpdateMany).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ matchedPayments: 1, updatedPayments: 1 });
    expect(sentAlerts()).toHaveLength(1);
  });

  it("with the note's own refund-note row on the payment, that row is re-read under the same locks (#4288)", async () => {
    const NOTE_ROW = { localId: "pay-1", xeroObjectId: "cn-current", active: false, metadata: { status: "VOIDED", total: 100 } };
    mocks.paymentFindMany.mockResolvedValue([child()]);
    mocks.xeroObjectLinkFindMany.mockImplementation(async ({ where }: { where: { xeroObjectId?: string; role?: string } }) =>
      where.xeroObjectId === "cn-current" && where.role === "REFUND_CREDIT_NOTE" ? [NOTE_ROW] : [],
    );
    const client = restoreTx({ settlementStatus: PaymentStatus.SUCCEEDED });
    const noteRows = vi.fn(async ({ where }: { where: { role?: string } }) => {
      client.order.push("note-rows");
      return where.role === "ACCOUNT_CREDIT_NOTE" ? [] : [NOTE_ROW];
    });
    Object.assign(client.tx, { xeroObjectLink: { findMany: noteRows } });
    openWith(client);

    const result = await repairRefundedPaymentBusinessState({
      creditNoteId: "cn-current",
      creditNote: { status: "VOIDED", total: 100, appliedAmount: null, remainingCredit: null } as never,
      directPaymentIds: ["pay-1"],
      modificationRefundAmountsByPaymentId: new Map(),
    });

    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(client.order.slice(0, 3)).toEqual(["lock(1)", "payment-row", "note-rows"]);
    expect(mocks.paymentUpdateMany).toHaveBeenCalledWith({ where: AS_READ, data: { refundedAmountCents: 0, status: PaymentStatus.SUCCEEDED } });
    expect(result).toEqual({ matchedPayments: 1, updatedPayments: 1 });
  });
});

// #4095 review, item 2: the kept settle's recount passes no note of its own.
// Every note, the correction included, counts from its links as the repair
// reads them, after the payment rows: nothing read before the repair is used.
describe("a recount with no note being synced (#4095 review, item 2)", () => {
  const keptReceipt = (overrides: Record<string, unknown> = {}) =>
    payment({ source: PaymentSource.INTERNET_BANKING, amountCents: 30_000, xeroInvoiceId: "inv-1", updatedAt: new Date("2026-07-01T00:00:00.000Z"), ...overrides });
  let correctionStatus = "AUTHORISED";

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.paymentUpdateMany.mockResolvedValue({ count: 1 });
    mocks.paymentTransactionAggregate.mockResolvedValue({ _sum: { refundedAmountCents: 0 } });
    mocks.manualRefundTaskFindMany.mockResolvedValue([]);
    // The receipt the keep captured at the stored figure.
    mocks.paymentTransactionFindMany.mockResolvedValue([
      { paymentId: "pay-1", kind: "PRIMARY", source: PaymentSource.INTERNET_BANKING, status: PaymentStatus.SUCCEEDED, reason: "internet_banking_booking_payment", createdAt: new Date("2026-06-01T00:00:00.000Z") },
    ]);
    mocks.xeroSyncOperationFindMany.mockResolvedValue([
      { xeroObjectId: "cn-correction", localModel: "BookingModification", requestPayload: { noteWording: "invoice-correction" } },
    ]);
    correctionStatus = "AUTHORISED";
    mocks.xeroObjectLinkFindMany.mockImplementation(async ({ where }: { where: { role?: unknown; xeroObjectType?: string } }) => {
      if (readsNoteAllocations(where)) {
        return withNoteRole([{ localId: "mod-1", xeroObjectId: "alloc-correction", metadata: { creditNoteId: "cn-correction", invoiceId: "inv-1", amountCents: 10_000 } }]);
      }
      if (where.role === "MODIFICATION_CREDIT_NOTE") return [{ xeroObjectId: "cn-correction", metadata: { status: correctionStatus } }];
      return [];
    });
  });

  const recount = () =>
    repairRefundedPaymentBusinessState({
      creditNoteId: null,
      // Read as live if it counted: a recount with no note must ignore it.
      creditNote: { status: "AUTHORISED", total: 50 } as never,
      directPaymentIds: ["pay-1"],
      modificationRefundAmountsByPaymentId: new Map(),
    });

  it("counts a synced correction from its links against the kept receipt", async () => {
    mocks.paymentFindMany.mockResolvedValue([keptReceipt()]);

    await expect(recount()).resolves.toEqual({ matchedPayments: 1, updatedPayments: 1 });
    expect(mocks.paymentUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { refundedAmountCents: 10_000, status: PaymentStatus.PARTIALLY_REFUNDED } }),
    );
    // No current note: no refund-note row of its own is read, nor any lock taken.
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("a correction voided before the recount reads its link counts nothing, so the void is never overwritten", async () => {
    mocks.paymentFindMany.mockResolvedValue([keptReceipt({ refundedAmountCents: 10_000, status: PaymentStatus.PARTIALLY_REFUNDED })]);
    correctionStatus = "VOIDED";

    await recount();
    expect(mocks.paymentUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { refundedAmountCents: 0, status: PaymentStatus.SUCCEEDED } }),
    );
  });

  // #5289 D (owner decision D2): which part of the links' total no refund moved, so is never in the
  // refund detail the bank-transfer floor reads. Only an invoice correction: a cash edit note's
  // hand-back, a refund note and a refund request paid back are on the detail already, and a card
  // refund Stripe failed later comes off the total (pinned in the #4449 and #4215 suites).
  it("MUTATION (#5289 D): reports a correction it counts as correctionCents, the part the floor adds to the detail", async () => {
    const decided = await decideLinkedRefundedTotalCents(prisma as never, [{ ...keptReceipt(), xeroInvoiceId: "inv-1" }]);
    expect(decided.get("pay-1")).toEqual({ cents: 10_000, correctionCents: 10_000 });
  });

  it("#5289 D: a cash edit note's hand-back is counted but is no correction: it is on the refund detail already", async () => {
    mocks.xeroSyncOperationFindMany.mockResolvedValue([
      { xeroObjectId: "cn-correction", localModel: "BookingModification", requestPayload: { refundMethod: "internet-banking" } },
    ]);
    const decided = await decideLinkedRefundedTotalCents(prisma as never, [{ ...keptReceipt(), xeroInvoiceId: "inv-1" }]);
    expect(decided.get("pay-1")).toEqual({ cents: 10_000, correctionCents: 0 });
  });

  it("MUTATION: the creditNote passed adds nothing as a current note", async () => {
    mocks.paymentFindMany.mockResolvedValue([keptReceipt()]);
    mocks.xeroObjectLinkFindMany.mockResolvedValue([]);

    await expect(recount()).resolves.toEqual({ matchedPayments: 1, updatedPayments: 0 });
    expect(mocks.paymentUpdateMany).not.toHaveBeenCalled();
  });
});

describe("an invoice correction counts only against a receipt recorded at the stored figure (#3979 review A)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.xeroSyncOperationFindMany.mockResolvedValue([
      { xeroObjectId: "cn-correction", localModel: "BookingModification", requestPayload: { noteWording: "invoice-correction" } },
    ]);
    mocks.paymentFindMany.mockResolvedValue([{ id: "pay-1", xeroInvoiceId: "inv-1" }]);
  });

  const resolve = () =>
    resolveModificationRefundAmountsByPaymentId({
      creditNoteId: "cn-correction",
      isModificationNote: true,
      allocationTargets: [{ invoiceId: "inv-1", amountCents: 10_000 }],
    });

  it("counts it against a payment settled at the stored figure (before #3979, or kept)", async () => {
    mocks.paymentTransactionFindMany.mockResolvedValue([
      { paymentId: "pay-1", kind: "PRIMARY", source: "INTERNET_BANKING", status: "SUCCEEDED", reason: "xero_invoice_paid_reconciliation" },
    ]);

    expect(await resolve()).toEqual(new Map([["pay-1", 10_000]]));
  });

  it("never against a payment settled from cash", async () => {
    mocks.paymentTransactionFindMany.mockResolvedValue([
      { paymentId: "pay-1", kind: "PRIMARY", source: "INTERNET_BANKING", status: "SUCCEEDED", reason: "xero_invoice_paid_cash" },
    ]);

    expect(await resolve()).toEqual(new Map());
  });

  it("never against a payment not yet captured", async () => {
    mocks.paymentTransactionFindMany.mockResolvedValue([
      { paymentId: "pay-1", kind: "PRIMARY", source: "INTERNET_BANKING", status: "PENDING", reason: null },
    ]);

    expect(await resolve()).toEqual(new Map());
  });
});

describe("a part payment recognised at cancel is cash-sized, never a stored-figure receipt (#3979 final review)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.xeroSyncOperationFindMany.mockResolvedValue([
      { xeroObjectId: "cn-correction", localModel: "BookingModification", requestPayload: { noteWording: "invoice-correction" } },
    ]);
    mocks.paymentFindMany.mockResolvedValue([{ id: "pay-1", xeroInvoiceId: "inv-1" }]);
  });

  it("MUTATION: a correction does not count against a receipt the cancel recorded at the cash paid", async () => {
    mocks.paymentTransactionFindMany.mockResolvedValue([
      { paymentId: "pay-1", kind: "PRIMARY", source: "INTERNET_BANKING", status: "PARTIALLY_REFUNDED", reason: "xero_part_payment_recognised_at_cancel" },
    ]);

    expect(
      await resolveModificationRefundAmountsByPaymentId({
        creditNoteId: "cn-correction",
        isModificationNote: true,
        allocationTargets: [{ invoiceId: "inv-1", amountCents: 10_000 }],
      }),
    ).toEqual(new Map());
  });
});

describe("#4288: the claim and the re-read of the note's own row, under the Payment row lock", () => {
  const NOTE_ROW = (status: string, active = status !== "VOIDED") => ({ localId: "pay-1", xeroObjectId: "cn-current", active, metadata: { status, total: 100 } });
  /** The recount's reads: the note's own refund-note row live on the payment, no other link. */
  const linkReads = (where: { xeroObjectId?: string; role?: string }) =>
    where.xeroObjectId === "cn-current" && where.role === "REFUND_CREDIT_NOTE" ? [NOTE_ROW("AUTHORISED")] : [];
  /** The transaction's client: the refund-note row re-read under the lock answers `rowNow`; the payment has no account-credit row (#4347). */
  function lockedTx(rowNow: () => unknown[], findFirst: () => unknown = () => ({ id: "pay-1" })) {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      xeroObjectLink: { findMany: vi.fn(async ({ where }: { where: { role?: string } }) => (where.role === "ACCOUNT_CREDIT_NOTE" ? [] : rowNow())) },
      payment: { findFirst: vi.fn(async () => findFirst()), updateMany: mocks.paymentUpdateMany },
    };
    return tx;
  }
  const repair = () =>
    repairRefundedPaymentBusinessState({
      creditNoteId: "cn-current",
      creditNote: { status: "AUTHORISED", total: 100, appliedAmount: null, remainingCredit: null } as never,
      directPaymentIds: ["pay-1"],
      modificationRefundAmountsByPaymentId: new Map(),
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.paymentUpdate.mockResolvedValue({});
    mocks.notifyXeroSyncError.mockResolvedValue(undefined);
    mocks.xeroObjectLinkFindMany.mockImplementation(async ({ where }: { where: { xeroObjectId?: string; role?: string } }) => linkReads(where));
    stripeRecorded(10_000); // the #4444 cap out of the way: these cases prove the claim
  });

  it("MUTATION (bounded): a note that stops counting under the lock on every pass is retried once, then handed back unsettled (#4095)", async () => {
    mocks.paymentFindMany.mockResolvedValue([payment({ refundedAmountCents: 5000, status: PaymentStatus.PARTIALLY_REFUNDED })]);
    let passes = 0;
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
      passes += 1;
      // An unbounded retry would never stop: fail it here, not by overflowing the stack.
      if (passes > 5) throw new Error("the recount retried without bound");
      return callback(lockedTx(() => [NOTE_ROW("VOIDED")]));
    });

    await expect(repair()).resolves.toEqual({ matchedPayments: 1, updatedPayments: 0, unsettledPaymentIds: ["pay-1"] });
    expect(passes).toBe(2);
    // Nothing is written on a pass whose note stopped counting.
    expect(mocks.paymentUpdateMany).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ paymentIds: ["pay-1"] }), expect.stringContaining("fails its event so it is retried"));
  });

  it("a claim lost on both passes is handed back unsettled, so the caller fails its event to be retried (#4095 item 6)", async () => {
    mocks.paymentFindMany.mockResolvedValue([payment({ refundedAmountCents: 5000, status: PaymentStatus.PARTIALLY_REFUNDED })]);
    mocks.paymentUpdateMany.mockResolvedValue({ count: 0 });
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
      if (mocks.transaction.mock.calls.length > 5) throw new Error("the recount retried without bound");
      return callback(lockedTx(() => [NOTE_ROW("AUTHORISED")]));
    });

    await expect(repair()).resolves.toEqual({ matchedPayments: 1, updatedPayments: 0, unsettledPaymentIds: ["pay-1"] });
    expect(mocks.paymentUpdateMany).toHaveBeenCalledTimes(2);
  });

  it("#5561 (INV-PAY-180): a void of the payment's own refund note is handed on with its note, so the one rule in `recordUncountedNoteExcess` leaves it out for every writer", async () => {
    mocks.paymentFindMany.mockResolvedValue([payment({ source: PaymentSource.INTERNET_BANKING, refundedAmountCents: 10_000, status: PaymentStatus.PARTIALLY_REFUNDED })]);
    mocks.paymentTransactionFindMany.mockResolvedValue([{ kind: "PRIMARY", status: PaymentStatus.SUCCEEDED, createdAt: new Date("2026-06-01T00:00:00.000Z") }]);
    mocks.xeroObjectLinkFindMany.mockImplementation(async ({ where }: { where: { xeroObjectId?: string; role?: string } }) => (linkReads(where).length ? [NOTE_ROW("VOIDED")] : []));
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback(lockedTx(() => [NOTE_ROW("VOIDED")])));

    await expect(repair()).resolves.toEqual({ matchedPayments: 1, updatedPayments: 1 });
    expect(mocks.paymentUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ refundedAmountCents: 0 }) }));
    expect(excess.record).toHaveBeenCalledTimes(1);
    expect(excess.record.mock.calls[0]![1]).toMatchObject({ creditNoteId: "cn-current", decided: { refundedAmountCents: 0 } });
  });

  it("a claim lost once and won on the retry settles: nothing is handed back", async () => {
    mocks.paymentFindMany.mockResolvedValue([payment({ refundedAmountCents: 5000, status: PaymentStatus.PARTIALLY_REFUNDED })]);
    mocks.paymentUpdateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback(lockedTx(() => [NOTE_ROW("AUTHORISED")])));

    await expect(repair()).resolves.toEqual({ matchedPayments: 1, updatedPayments: 1 });
  });

  it("MUTATION (claim): the claim is taken under the lock after the re-read, never without it", async () => {
    mocks.paymentFindMany.mockResolvedValue([payment({ refundedAmountCents: 5000, status: PaymentStatus.PARTIALLY_REFUNDED })]);
    const order: string[] = [];
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
      const tx = lockedTx(() => { order.push("re-read"); return [NOTE_ROW("AUTHORISED")]; });
      tx.$executeRaw.mockImplementation(async () => { order.push("lock"); return 1; });
      mocks.paymentUpdateMany.mockImplementationOnce(async () => { order.push("claim"); return { count: 1 }; });
      return callback(tx);
    });

    await expect(repair()).resolves.toEqual({ matchedPayments: 1, updatedPayments: 1 });
    expect(order).toEqual(["lock", "re-read", "claim"]);
  });

  it("an officer's card refund landing between the reads and the claim loses the claim; the retry finds the note voided and writes nothing - the $175 stands", async () => {
    // A read $50; an officer refunds by card and the aggregates write $175 before A's claim.
    mocks.paymentFindMany
      .mockResolvedValueOnce([payment({ amountCents: 20_000, refundedAmountCents: 5000, status: PaymentStatus.PARTIALLY_REFUNDED })])
      .mockResolvedValue([payment({ amountCents: 20_000, refundedAmountCents: 17_500, status: PaymentStatus.PARTIALLY_REFUNDED })]);
    let voided = false;
    mocks.paymentUpdateMany.mockImplementation(async ({ where }: { where: { refundedAmountCents: number } }) => ({ count: where.refundedAmountCents === 17_500 ? 1 : 0 }));
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
      if (mocks.transaction.mock.calls.length > 5) throw new Error("the recount retried without bound");
      // The first pass finds the note live; the retry finds it voided meanwhile.
      const voidedNow = voided;
      voided = true;
      return callback(lockedTx(() => [NOTE_ROW(voidedNow ? "VOIDED" : "AUTHORISED")]));
    });

    // The retry's unlocked read still saw the note live, so it too stopped on the locked
    // re-read: handed back, and the event's retry reads the voided note afresh (#4095).
    await expect(repair()).resolves.toEqual({ matchedPayments: 1, updatedPayments: 0, unsettledPaymentIds: ["pay-1"] });
    // First pass: its $100 claim is on the $50 it read, so the officer's $175 loses it. Second: nothing is written.
    expect(mocks.paymentUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.paymentUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ refundedAmountCents: 5000 }) }));
    expect(mocks.transaction).toHaveBeenCalledTimes(2);
    // The retry's Xero-derived $100 is below the card ledger's $175: kept and alerted, never written lower.
    expect(mocks.notifyXeroSyncError).toHaveBeenCalledWith(expect.objectContaining({ errorType: "refund-ledger-divergence" }));
  });

  it("an officer's card refund landing between the reads and the claim, the note still live: the retry's locked check keeps the $175, never lowered", async () => {
    mocks.paymentFindMany
      .mockResolvedValueOnce([payment({ amountCents: 20_000, refundedAmountCents: 5000, status: PaymentStatus.PARTIALLY_REFUNDED })])
      .mockResolvedValue([payment({ amountCents: 20_000, refundedAmountCents: 17_500, status: PaymentStatus.PARTIALLY_REFUNDED })]);
    mocks.paymentUpdateMany.mockImplementation(async ({ where }: { where: { refundedAmountCents: number } }) => ({ count: where.refundedAmountCents === 17_500 ? 1 : 0 }));
    const unchangedChecks: unknown[] = [];
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
      if (mocks.transaction.mock.calls.length > 5) throw new Error("the recount retried without bound");
      return callback(lockedTx(() => [NOTE_ROW("AUTHORISED")], () => {
        unchangedChecks.push(true);
        return { id: "pay-1" };
      }));
    });

    await expect(repair()).resolves.toEqual({ matchedPayments: 1, updatedPayments: 0 });
    // First pass: the $100 claim on the $50 it read is lost to the officer's $175.
    expect(mocks.paymentUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.paymentUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ refundedAmountCents: 5000 }) }));
    // Retry: the note still counts, its $100 is below the card ledger's $175 (kept, alerted), so nothing to write - and the
    // locked unchanged check confirms the row as read, instead of a write.
    expect(mocks.transaction).toHaveBeenCalledTimes(2);
    expect(unchangedChecks).toHaveLength(1);
    expect(mocks.notifyXeroSyncError).toHaveBeenCalledWith(expect.objectContaining({ errorType: "refund-ledger-divergence" }));
  });
});

// #4370 (`INV-PAY-128`; owner decision 11 Nov 2026, option (a)): a card refund
// Stripe failed later keeps its note in Xero, so a later note's recount took it
// again. The worked example: $100 paid, an $80 refund noted then failed, a later
// $30 refund noted (the note being synced). What went back is $30.
describe("#4347: an account-credit note counts from the payment's own account-credit row as it stands now", () => {
  type Row = { localId: string; xeroObjectId: string; active: boolean; metadata: Record<string, unknown> };
  const ACCOUNT_ROW = (status: string, total = 100): Row => ({ localId: "pay-1", xeroObjectId: "cn-current", active: true, metadata: { status, total } });
  const REFUND_ROW = (status: string, total = 100): Row => ({ ...ACCOUNT_ROW(status, total) });
  /** The $200 bank transfer that kept $100 as account credit. */
  const BANK = () => payment({ source: PaymentSource.INTERNET_BANKING, amountCents: 20_000, refundedAmountCents: 10_000, status: PaymentStatus.PARTIALLY_REFUNDED });
  let rows: { account: () => Row[]; refund: () => Row[] };
  const reads = ({ where }: { where: { role?: unknown; xeroObjectId?: string } }) =>
    where.xeroObjectId !== "cn-current" ? [] : where.role === "ACCOUNT_CREDIT_NOTE" ? rows.account() : where.role === "REFUND_CREDIT_NOTE" ? rows.refund() : [];
  /** `unlocked` answers the reads before the Payment lock; `locked`, the re-read under it (the same by default). */
  function lockedReads(locked?: typeof rows) {
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
      if (mocks.transaction.mock.calls.length > 5) throw new Error("the recount retried without bound");
      const underLock = locked ?? rows;
      return callback({
        $executeRaw: vi.fn(async () => 1),
        xeroObjectLink: { findMany: vi.fn(async ({ where }: { where: { role?: unknown } }) => (where.role === "ACCOUNT_CREDIT_NOTE" ? underLock.account() : underLock.refund())) },
        payment: { findFirst: vi.fn(async () => ({ id: "pay-1" })), updateMany: mocks.paymentUpdateMany },
      });
    });
  }
  /** An older AUTHORISED reading of the note, its total deliberately not the row's. */
  const repair = () =>
    repairRefundedPaymentBusinessState({
      creditNoteId: "cn-current",
      creditNote: { status: "AUTHORISED", total: 999, appliedAmount: null, remainingCredit: null } as never,
      directPaymentIds: ["pay-1"],
      modificationRefundAmountsByPaymentId: new Map(),
    });
  const refundedWrites = () => mocks.paymentUpdate.mock.calls.map(([call]) => (call as { data: { refundedAmountCents?: number } }).data.refundedAmountCents);

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.paymentUpdate.mockResolvedValue({});
    mocks.notifyXeroSyncError.mockResolvedValue(undefined);
    mocks.paymentFindMany.mockResolvedValue([BANK()]);
    // The transfer was received: its captured receipt is what a total falling to nothing returns it to SUCCEEDED by (#3911).
    mocks.paymentTransactionFindMany.mockResolvedValue([{ kind: "PRIMARY", status: PaymentStatus.PARTIALLY_REFUNDED, createdAt: new Date("2026-06-01T00:00:00.000Z") }]);
    mocks.xeroObjectLinkFindMany.mockImplementation(async (args: { where: { role?: unknown; xeroObjectId?: string } }) => reads(args));
    rows = { account: () => [ACCOUNT_ROW("AUTHORISED")], refund: () => [] };
    lockedReads();
  });

  it("MUTATION (fresh row): an older AUTHORISED reading after the void counts nothing - the $100 is not put back", async () => {
    rows = { account: () => [ACCOUNT_ROW("VOIDED")], refund: () => [] };
    lockedReads();
    await repair();
    // Before #4347 the recount counted the reading (AUTHORISED, $999 clamped to $200).
    expect(refundedWrites()).toEqual([0]);
  });

  it("a live account-credit row counts its own recorded amount, never the reading's", async () => {
    mocks.paymentFindMany.mockResolvedValue([payment({ ...BANK(), refundedAmountCents: 0, status: PaymentStatus.SUCCEEDED })]);
    await repair();
    expect(refundedWrites()).toEqual([10_000]);
  });

  it("MUTATION (dual role): a note the payment holds by both roles counts nothing once either row is voided", async () => {
    rows = { account: () => [ACCOUNT_ROW("VOIDED")], refund: () => [REFUND_ROW("AUTHORISED")] };
    lockedReads();
    await repair();
    expect(refundedWrites()).toEqual([0]);
  });

  it("MUTATION (dual role, review): an inactive but live account-credit row never cancels a live refund-note row", async () => {
    rows = { account: () => [{ ...ACCOUNT_ROW("AUTHORISED", 100), active: false }], refund: () => [REFUND_ROW("AUTHORISED", 80)] };
    lockedReads();
    mocks.paymentFindMany.mockResolvedValue([payment({ ...BANK(), refundedAmountCents: 0, status: PaymentStatus.SUCCEEDED })]);
    await repair();
    expect(refundedWrites()).toEqual([8_000]);
  });

  it("an inactive account-credit row on its own counts nothing, as the payment's other links read it", async () => {
    rows = { account: () => [{ ...ACCOUNT_ROW("AUTHORISED", 100), active: false }], refund: () => [] };
    lockedReads();
    await repair();
    expect(refundedWrites()).toEqual([0]);
  });

  it("a note the payment holds by both roles counts once, from the refund-note row, while both are live", async () => {
    rows = { account: () => [ACCOUNT_ROW("AUTHORISED", 100)], refund: () => [REFUND_ROW("AUTHORISED", 80)] };
    lockedReads();
    mocks.paymentFindMany.mockResolvedValue([payment({ ...BANK(), refundedAmountCents: 0, status: PaymentStatus.SUCCEEDED })]);
    await repair();
    expect(refundedWrites()).toEqual([8_000]);
  });

  it("MUTATION (locked re-read): an account-credit row voided after the unlocked read writes nothing on that pass", async () => {
    mocks.paymentFindMany.mockResolvedValue([payment({ ...BANK(), refundedAmountCents: 0, status: PaymentStatus.SUCCEEDED })]);
    lockedReads({ account: () => [ACCOUNT_ROW("VOIDED")], refund: () => [] });
    // Every pass reads the row live unlocked and voided under the lock: retried once, then handed back (#4095).
    await expect(repair()).resolves.toEqual({ matchedPayments: 1, updatedPayments: 0, unsettledPaymentIds: ["pay-1"] });
    expect(mocks.paymentUpdateMany).not.toHaveBeenCalled();
  });
});

describe("#4347: the account-credit allocation repair posts nothing from a reading the note's row refused", () => {
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    xeroObjectLink: { findMany: vi.fn() },
    memberCredit: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), aggregate: vi.fn() },
    payment: { findUnique: vi.fn(), findFirst: vi.fn(async () => ({ id: "pay-live" })), update: vi.fn() },
    // A live booking the note already has a slice on, asked before the fence.
    booking: { findUnique: vi.fn(async () => ({ status: "PAID" })) },
    memberCreditNoteAllocation: { count: vi.fn(async () => 1) },
    // The deallocation fence, past the gate and the booking's own state.
    xeroSyncOperation: { findFirst: vi.fn(async () => { throw new Error("passed the gate"); }), findMany: vi.fn(async () => { throw new Error("passed the gate"); }) },
  };
  const reading = (status: string, updatedAt: string) => ({ status, providerUpdatedAt: updatedAt });

  beforeEach(() => {
    vi.clearAllMocks();
    // No historical allocation link and no invoice link: the invoice resolves to the member's live payment by its id.
    mocks.xeroObjectLinkFindMany.mockResolvedValue([]);
    mocks.paymentFindMany.mockResolvedValue([{ id: "pay-live", bookingId: "booking-live", creditAppliedCents: 0, booking: { memberId: "member-1" } }]);
    mocks.transaction.mockImplementation(async (callback: (client: unknown) => Promise<unknown>) => callback(tx));
  });

  it.each([
    ["a stored void", { status: "VOIDED", providerUpdatedAt: "2026-06-30T12:00:00.000Z" }],
    ["a newer stored live snapshot", { status: "PAID", providerUpdatedAt: "2026-06-30T12:00:00.000Z" }],
  ])("MUTATION: %s refuses an older AUTHORISED reading's allocation, after the member's credit lock", async (_label, stored) => {
    tx.xeroObjectLink.findMany.mockResolvedValue([{ metadata: stored }]);
    const result = await repairAccountCreditAllocationBusinessState("cn-current", [{ invoiceId: "inv-live", amountCents: 10_000 }], reading("AUTHORISED", "2026-06-30T11:00:00.000Z"));
    expect(result).toMatchObject({ matchedPayments: 1, skippedAllocations: 1, createdAppliedCredits: 0, updatedAppliedCredits: 0 });
    // The lock is taken first; the row is read under it; nothing on the member's ledger is read or written.
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(tx.xeroObjectLink.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ role: "ACCOUNT_CREDIT_NOTE", xeroObjectId: "cn-current" }) }));
    expect(tx.memberCredit.findMany).not.toHaveBeenCalled();
    expect(tx.memberCredit.create).not.toHaveBeenCalled();
  });

  it("a current reading passes the gate and goes on toward the member's ledger", async () => {
    tx.memberCredit.findMany.mockResolvedValue([]);
    tx.xeroObjectLink.findMany.mockResolvedValue([{ metadata: { status: "AUTHORISED", providerUpdatedAt: "2026-06-30T11:00:00.000Z" } }]);
    await expect(
      repairAccountCreditAllocationBusinessState("cn-current", [{ invoiceId: "inv-live", amountCents: 10_000 }], reading("AUTHORISED", "2026-06-30T11:00:00.000Z")),
    ).rejects.toThrow("passed the gate");
  });
});

describe("#4370: a card refund Stripe failed later is taken off the recount once", () => {
  type Reversal = { cents: number; active: boolean; status?: string };
  const FAILED_REFUND = "re_failed";

  function arrange(input: { reversal?: Reversal; failureRecorded?: boolean; aboveCashCents?: number }) {
    mocks.xeroObjectLinkFindMany.mockImplementation(
      async ({ where }: { where: { role?: unknown; xeroObjectType?: string; active?: boolean } }) => {
        if (where.role === "CARD_REFUND_REVERSAL_INVOICE") {
          const { reversal } = input;
          if (!reversal || (where.active === true && !reversal.active)) return [];
          return [
            {
              localId: "pay-1",
              role: "CARD_REFUND_REVERSAL_INVOICE",
              metadata: { closeTaskId: "close-1", amountCents: reversal.cents, bookingId: "booking-1", ...(reversal.status ? { status: reversal.status } : {}) },
            },
          ];
        }
        // The failed refund's own $80 note, still AUTHORISED in Xero, among the payment's refund and account notes
        // (never the current note's own row, read by its id).
        if (where.xeroObjectType === "CREDIT_NOTE" && typeof where.role === "object") {
          return [{ localId: "pay-1", xeroObjectId: "cn-failed", role: "REFUND_CREDIT_NOTE", active: true, metadata: { status: "AUTHORISED", total: 80 } }];
        }
        return [];
      },
    );
    mocks.paymentRecoveryOperationFindMany.mockResolvedValue(
      input.failureRecorded === false
        ? []
        : [{ paymentId: "pay-1", idempotencyKey: `card_refund_failed_later_${FAILED_REFUND}`, allocationPlan: null }],
    );
    mocks.paymentRefundFindMany.mockImplementation(async ({ where }: { where: { stripeRefundId: { in: string[] } } }) =>
      where.stripeRefundId.in.includes(FAILED_REFUND) ? [{ paymentId: "pay-1", amountCents: 8000 }] : [],
    );
    aboveCash.read.mockResolvedValue(input.aboveCashCents ?? 0);
    stripeRecorded(10_000); // the #4444 cap out of the way: these cases prove the subtraction
  }

  async function recount(source: PaymentSource) {
    mocks.paymentFindMany.mockResolvedValue([
      payment({ source, refundedAmountCents: 3000, status: PaymentStatus.PARTIALLY_REFUNDED }),
    ]);
    return repairRefundedPaymentBusinessState({
      creditNoteId: "cn-current",
      creditNote: { status: "AUTHORISED", total: 30 } as never,
      directPaymentIds: ["pay-1"],
      modificationRefundAmountsByPaymentId: new Map(),
    });
  }

  const writtenTotals = () =>
    mocks.paymentUpdate.mock.calls.map((call) => call[0].data.refundedAmountCents).filter((cents) => cents !== undefined);

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.paymentUpdate.mockResolvedValue({});
    mocks.notifyXeroSyncError.mockResolvedValue(undefined);
  });

  describe.each([PaymentSource.STRIPE, PaymentSource.INTERNET_BANKING])("on a %s payment", (source) => {
    it("MUTATION (drop the reversal): a reversed failure plus a later note leaves the $30 that went back - no write", async () => {
      // The live reversal answers the failure; its failure record is not counted again.
      arrange({ reversal: { cents: 8000, active: true }, aboveCashCents: 0 });

      const result = await recount(source);

      // Before #4370 this wrote 10000: $80 + $30 clamped to the $100 paid.
      expect(mocks.paymentUpdate).not.toHaveBeenCalled();
      expect(result).toEqual({ matchedPayments: 1, updatedPayments: 0 });
      expect(mocks.notifyXeroSyncError).not.toHaveBeenCalled();
    });

    it("MUTATION (double-subtract): a failure its reversal answered never comes off a second time through the failure record", async () => {
      // Even were the notes read above the cash, the reversal's $80 is the failure's only subtraction.
      arrange({ reversal: { cents: 8000, active: true }, aboveCashCents: 8000 });

      await recount(source);

      // Twice would read $30 - $80 = $0 against the $30 that went back.
      expect(mocks.paymentUpdate).not.toHaveBeenCalled();
      expect(aboveCash.read).not.toHaveBeenCalled();
    });

    it("a voided reversal stops being subtracted, and the failure record does not take its place", async () => {
      // As #4369's net coverage reads it: the void adds the note's coverage back.
      arrange({ reversal: { cents: 8000, active: false, status: "VOIDED" }, aboveCashCents: 8000 });

      await recount(source);

      expect(writtenTotals()).toEqual([10000]);
      expect(mocks.paymentUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: PaymentStatus.REFUNDED }) }),
      );
    });

    it("an unreversed failure plus a later note comes off once, through the failure record - no write", async () => {
      // Notes $80 + $30 against $30 of cash: $80 above it, the whole failure.
      arrange({ aboveCashCents: 8000 });

      await recount(source);

      expect(mocks.paymentUpdate).not.toHaveBeenCalled();
      expect(aboveCash.read).toHaveBeenCalledWith(
        expect.objectContaining({ id: "pay-1", bookingId: "booking-1", refundedAmountCents: 3000 }),
        expect.anything(),
      );
    });

    it("an unreversed failure comes off no further than the notes cover above the cash", async () => {
      // Only $50 of the notes stand above the cash (a later refund paid $30 of the failure back under its own note).
      arrange({ aboveCashCents: 5000 });

      await recount(source);

      // $80 + $30 - $50 = $60.
      expect(writtenTotals()).toEqual([6000]);
    });

    it("MUTATION (unreadable cover): a failure whose notes' cover cannot be read comes off whole, never counted again", async () => {
      // A hand-resolved note with no readable amount: the recount cannot size the failure, so it takes all of it off.
      arrange({});
      aboveCash.read.mockResolvedValue(null);

      await recount(source);

      // Counting it again would write 10000; all of it off leaves the $30 that went back.
      expect(mocks.paymentUpdate).not.toHaveBeenCalled();
    });

    it("a failure with no failure record and no reversal recounts exactly as before", async () => {
      arrange({ failureRecorded: false, aboveCashCents: 8000 });

      await recount(source);

      expect(writtenTotals()).toEqual([10000]);
      expect(aboveCash.read).not.toHaveBeenCalled();
    });
  });

  it("MUTATION (notes outside the snapshot): the refund notes the raw total counts are read in the failure term's snapshot", async () => {
    // A refund note's link moves no Payment column, so the claim cannot catch one linked between two reads:
    // the notes counted and the subtraction sized against them must come from the one snapshot.
    arrange({ aboveCashCents: 8000 });
    const txLinkFindMany = vi.fn((args: unknown) => mocks.xeroObjectLinkFindMany(args));
    snapshot.open.mockImplementationOnce((client: unknown, run: (tx: unknown) => Promise<unknown>) =>
      run({ ...(client as object), xeroObjectLink: { findMany: txLinkFindMany } }),
    );
    const isCountedNotesRead = (call: unknown[]) => {
      const where = (call[0] as { where: { xeroObjectType?: string; role?: unknown; localId?: unknown } }).where;
      // The payment's own notes; #5466's read of every payment's rows for a note (by note id) is not this read.
      return where.xeroObjectType === "CREDIT_NOTE" && where.localId !== undefined && JSON.stringify(where.role) === JSON.stringify({ in: ["REFUND_CREDIT_NOTE", "ACCOUNT_CREDIT_NOTE"] });
    };

    await recount(PaymentSource.STRIPE);

    expect(snapshot.open).toHaveBeenCalledTimes(1);
    const inSnapshot = txLinkFindMany.mock.calls.filter(isCountedNotesRead).length;
    expect(inSnapshot).toBe(1);
    // Every read of the counted notes went through the snapshot's client, none beside it.
    expect(mocks.xeroObjectLinkFindMany.mock.calls.filter(isCountedNotesRead).length).toBe(inSnapshot);
    expect(mocks.paymentUpdate).not.toHaveBeenCalled();
  });

  it("reads the failure record from the repaired payments' card refund rows, and the failed refunds' own amounts", async () => {
    arrange({ aboveCashCents: 8000 });

    await recount(PaymentSource.STRIPE);

    // One snapshot holds every read, so a reversal linked mid-recount is seen by all of them or none.
    expect(snapshot.open).toHaveBeenCalledTimes(1);

    expect(mocks.paymentRecoveryOperationFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ paymentId: { in: ["pay-1"] }, type: expect.anything() }) }),
    );
    expect(mocks.paymentRefundFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { paymentId: { in: ["pay-1"] }, stripeRefundId: { in: [FAILED_REFUND] }, status: { in: ["failed", "canceled"] } },
      }),
    );
  });

  it("MUTATION (after the floor): a subtraction below Stripe's figure is kept off and alerted, never written", async () => {
    // The failed refund's note voided already, so only the current $30 note stands; the reversal still takes $80.
    arrange({ reversal: { cents: 8000, active: true } });
    mocks.xeroObjectLinkFindMany.mockImplementation(async ({ where }: { where: { role?: unknown } }) =>
      where.role === "CARD_REFUND_REVERSAL_INVOICE"
        ? [{ localId: "pay-1", role: "CARD_REFUND_REVERSAL_INVOICE", metadata: { closeTaskId: "close-1", amountCents: 8000, bookingId: "booking-1" } }]
        : [],
    );

    await recount(PaymentSource.STRIPE);

    // $30 - $80 is clamped to $0 before the #1353 floor keeps Stripe's $30.
    expect(mocks.paymentUpdate).not.toHaveBeenCalled();
    expect(mocks.notifyXeroSyncError).toHaveBeenCalledWith(expect.objectContaining({ errorType: "refund-ledger-divergence" }));
  });
});

// #4449 (`INV-PAY-126`): the recount's link reads moved into one decision
// (`decideLinkedRefundedTotalCents`) the kept settle and the note sync's
// allocation write also run, inside their own locked transactions. These pin
// that it gives the recount's answers, and that #4370's subtraction
// (`INV-PAY-155`) lives in it, so it holds on every path that shares it.
describe("#4449: the extracted refunded-total decision gives the recount's answers", () => {
  const FAILED_REFUND = "re_failed";
  // A $30 refund note and a reversed-nothing $80 failure recorded, with $80 of the notes above the cash.
  function arrange(input: { failureRecorded: boolean }) {
    mocks.xeroObjectLinkFindMany.mockImplementation(async ({ where }: { where: { role?: unknown; xeroObjectType?: string } }) =>
      where.xeroObjectType === "CREDIT_NOTE" && typeof where.role === "object" && where.role !== null && "in" in where.role
        ? [
            { localId: "pay-1", xeroObjectId: "cn-failed", role: "REFUND_CREDIT_NOTE", active: true, metadata: { status: "AUTHORISED", total: 80 } },
            { localId: "pay-1", xeroObjectId: "cn-current", role: "REFUND_CREDIT_NOTE", active: true, metadata: { status: "AUTHORISED", total: 30 } },
          ]
        : [],
    );
    mocks.paymentRecoveryOperationFindMany.mockResolvedValue(
      input.failureRecorded ? [{ paymentId: "pay-1", idempotencyKey: `card_refund_failed_later_${FAILED_REFUND}`, allocationPlan: null }] : [],
    );
    mocks.paymentRefundFindMany.mockImplementation(async ({ where }: { where: { stripeRefundId: { in: string[] } } }) =>
      where.stripeRefundId.in.includes(FAILED_REFUND) ? [{ paymentId: "pay-1", amountCents: 8000 }] : [],
    );
    aboveCash.read.mockResolvedValue(8000);
  }
  const ibPayment = {
    ...payment({ refundedAmountCents: 3000, status: PaymentStatus.PARTIALLY_REFUNDED }),
    source: PaymentSource.INTERNET_BANKING,
    xeroInvoiceId: "inv-1" as string | null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.paymentUpdate.mockResolvedValue({});
  });

  it("matches what the recount writes, less the note it is syncing, which the recount adds itself", async () => {
    arrange({ failureRecorded: false });
    mocks.paymentFindMany.mockResolvedValue([ibPayment]);
    await repairRefundedPaymentBusinessState({
      creditNoteId: "cn-current",
      creditNote: { status: "AUTHORISED", total: 30 } as never,
      directPaymentIds: ["pay-1"],
      modificationRefundAmountsByPaymentId: new Map(),
    });
    const recounted = mocks.paymentUpdate.mock.calls.map((call) => call[0].data.refundedAmountCents);

    const decided = await decideLinkedRefundedTotalCents(prisma as never, [ibPayment], { excludeCreditNoteId: "cn-current" });

    // $80 + $30: the recount writes $110 clamped to the $100 paid; the decision, without the $30 being synced, $80.
    expect(recounted).toEqual([10000]);
    expect(decided.get("pay-1")?.cents).toBe(8000);
  });

  it("MUTATION (#4370 lost from the module): on the root client a failed-later card refund comes off, read in one snapshot", async () => {
    arrange({ failureRecorded: true });

    const decided = await decideLinkedRefundedTotalCents(prisma as never, [ibPayment]);

    // $80 + $30 of notes, less the $80 failure: $30. Without the subtraction, $110.
    expect(decided.get("pay-1")?.cents).toBe(3000);
    expect(snapshot.open).toHaveBeenCalledTimes(1);
  });

  it("MUTATION (#4370 lost from the module): on a writer's own transaction it comes off too, read on that transaction", async () => {
    arrange({ failureRecorded: true });
    // A transaction client: the same delegates, a different client, as Prisma hands an interactive transaction.
    const tx = { ...(prisma as object) };

    const decided = await decideLinkedRefundedTotalCents(tx as never, [ibPayment]);

    expect(decided.get("pay-1")?.cents).toBe(3000);
    // Never a second connection beside the caller's locked transaction.
    expect(snapshot.open).not.toHaveBeenCalled();
    expect(aboveCash.read).toHaveBeenCalledWith(expect.objectContaining({ id: "pay-1" }), tx);
  });

  // #4449 review, item 1: on a writer's own READ COMMITTED transaction a refund note's link can commit between
  // the notes read and the cover-above-cash read, which then takes off a failure no note counted.
  function tornBetweenReadings(notesByReading: Array<string[]>) {
    let reading = 0;
    const notes = { "cn-failed": 80, "cn-current": 30 } as Record<string, number>;
    mocks.xeroObjectLinkFindMany.mockImplementation(async ({ where }: { where: { role?: unknown; xeroObjectType?: string; localId?: unknown } }) => {
      // The payment's own notes only (by payment id): #5466's read of every payment's rows for a note is not a reading.
      if (!(where.xeroObjectType === "CREDIT_NOTE" && where.localId !== undefined && typeof where.role === "object" && where.role !== null && "in" in where.role)) return [];
      const ids = notesByReading[Math.min(reading, notesByReading.length - 1)];
      reading += 1;
      return ids.map((id) => ({ localId: "pay-1", xeroObjectId: id, role: "REFUND_CREDIT_NOTE", active: true, metadata: { status: "AUTHORISED", total: notes[id] } }));
    });
    return () => reading;
  }

  it("MUTATION (#4449 item 1): a reading torn by a refund note linked mid-read is taken again until two readings agree", async () => {
    arrange({ failureRecorded: true });
    // The first reading's notes miss the failed refund's note, while its cover read already sees it.
    const readings = tornBetweenReadings([["cn-current"], ["cn-current", "cn-failed"]]);
    const decided = await decideLinkedRefundedTotalCents({ ...(prisma as object) } as never, [ibPayment]);
    // $30 + $80 - $80 = $30. Taking the torn reading would be $30 - $80, clamped to nothing by every caller.
    expect(decided.get("pay-1")?.cents).toBe(3000);
    expect(readings()).toBe(3);
  });

  it("MUTATION (#4449 item 1): readings that never agree throw, so the writer rolls back and its event is retried", async () => {
    arrange({ failureRecorded: true });
    tornBetweenReadings([["cn-current"], ["cn-current", "cn-failed"], ["cn-current"], ["cn-current", "cn-failed"]]);
    await expect(decideLinkedRefundedTotalCents({ ...(prisma as object) } as never, [ibPayment])).rejects.toThrow(/kept changing/);
  });

  it("can go below 0, so every caller clamps after the subtraction, never before it", async () => {
    arrange({ failureRecorded: true });
    mocks.xeroObjectLinkFindMany.mockResolvedValue([]);
    mocks.manualRefundTaskFindMany.mockResolvedValue([]);

    const decided = await decideLinkedRefundedTotalCents(prisma as never, [ibPayment]);

    // No note stands, and the whole unreversed failure is $80 (its cover is read as $80).
    expect(decided.get("pay-1")?.cents).toBe(-8000);
  });
});
