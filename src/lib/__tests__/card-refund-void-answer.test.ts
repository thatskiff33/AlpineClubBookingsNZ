/**
 * #6010 (`INV-ADDPAY-069`): an officer's answer about a card refund's voided
 * Xero note, over a stand-in store holding the payment's links. It pins every
 * refusal's code and sentence, what each of the three answers writes in cents,
 * and that a refusal writes nothing. The real-PostgreSQL suite
 * (`card-refund-void-answer.realdb.test.ts`) proves the same over the real gap,
 * and the races, which a stand-in cannot.
 *
 * What Xero holds, the credited invoice and the outbox are doubles; the hold,
 * the settling (`card-refund-void-settle.ts`) and the marker are the real ones,
 * so the stand-in runs their link statements.
 */
import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { refundCreditNoteGap } from "./helpers/refund-credit-note-gap";

const NOW = new Date("2026-07-01T00:00:00.000Z");
const FOUND_VOIDED = new Date("2026-06-20T00:00:00.000Z");

interface FakeLink {
  id: string;
  localId: string;
  active: boolean;
  xeroObjectId: string;
  xeroObjectNumber: string | null;
  updatedAt: Date;
  metadata: Record<string, unknown>;
}

const mocks = vi.hoisted(() => ({
  calls: [] as string[],
  coveredCents: 0,
  audit: vi.fn(),
  enqueue: vi.fn(),
  verify: vi.fn(),
  expectation: vi.fn(),
  refuseRecorded: vi.fn(),
  writeLink: vi.fn(),
  reread: vi.fn(),
  creditedInvoice: vi.fn(),
  closeShare: vi.fn(),
  pendingReversal: vi.fn(),
  unstatedReversals: vi.fn(),
}));

let links: FakeLink[] = [];
/** What each note's create row asked for, by note id. */
let raisedBy: Record<string, Record<string, unknown>> = {};
let paymentRow: { id: string; bookingId: string; refundedAmountCents: number; xeroInvoiceId: string | null; source: string } | null = null;
let owed: Array<{ idempotencyKey: string; allocationPlan: unknown }> = [];
/** The payment's refund rows, a failed one included. */
let refundRows: Array<{ amountCents: number; status: string }> = [];
/** When an officer last resolved a Xero operation on the payment by hand. */
let resolvedAt: Date[] = [];
/** Whether this answer's own transaction wrote the queued row, and what that row asks for. */
let ownRow = true;
let queuedPayload: Record<string, unknown> = {};

const db = {
  payment: { findUnique: vi.fn(async () => paymentRow) },
  paymentRefund: { findMany: vi.fn(async () => refundRows) },
  booking: { findUniqueOrThrow: vi.fn(async () => ({ memberId: "owner-1" })) },
  paymentRecoveryOperation: { findMany: vi.fn(async () => owed) },
  xeroObjectLink: {
    findFirst: vi.fn(async ({ where: { id } }: { where: { id: string } }) => links.find((link) => link.id === id) ?? null),
    findMany: vi.fn(async () => links),
    findUnique: vi.fn(async ({ where: { id } }: { where: { id: string } }) => links.find((link) => link.id === id) ?? null),
    update: vi.fn(async ({ where: { id }, data }: { where: { id: string }; data: Pick<FakeLink, "metadata" | "updatedAt"> }) => {
      mocks.calls.push(`answer:${id}`);
      Object.assign(links.find((link) => link.id === id)!, data);
    }),
  },
  xeroSyncOperation: {
    findFirst: vi.fn(async ({ where: { xeroObjectId } }: { where: { xeroObjectId: string } }) =>
      raisedBy[xeroObjectId] ? { id: "row", correlationKey: null, requestPayload: raisedBy[xeroObjectId] } : null),
    findUnique: vi.fn(async () => ({ requestPayload: queuedPayload })),
    count: vi.fn(async ({ where }: { where: { manuallyResolvedAt: { gt: Date } } }) => resolvedAt.filter((at) => at > where.manuallyResolvedAt.gt).length),
  },
  $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => runStatement(strings.join("?").replace(/\s+/g, " ").trim(), values)),
};

const called = (name: string) => {
  mocks.calls.push(name);
  return 1;
};

/** The answer's own statements: its locks, the settling's link writes, and whose transaction wrote the queued row. */
function runStatement(sql: string, values: unknown[]): number {
  if (sql.includes("pg_advisory_xact_lock(1)")) return called("lock(1)");
  if (sql.includes("NOWAIT")) return called("lock-links");
  if (sql.includes("xmin = pg_current_xact_id()")) return ownRow ? 1 : 0;
  const linkId = values.find((value) => links.some(({ id }) => id === value));
  const link = links.find(({ id }) => id === linkId);
  if (!link || !sql.startsWith('UPDATE "XeroObjectLink"')) throw new Error(`A statement this stand-in does not run: ${sql}`);
  const marker = link.metadata.bankRefundVoid as Record<string, unknown> | undefined;
  if (sql.includes("to_jsonb(")) {
    if (marker) return 0;
    link.metadata = { ...link.metadata, cardRefundVoidShareCents: values.find((value) => typeof value === "number") };
  } else if (sql.includes('("metadata" - ')) {
    if (marker?.outcome !== "none-needed") return 0;
    link.metadata = { ...link.metadata, bankRefundVoid: undefined, ...(JSON.parse(String(values.find((value) => String(value).startsWith("{")))) as object) };
  } else {
    if (marker?.outcome !== "none-needed") return 0;
    link.metadata = { ...link.metadata, bankRefundVoid: { ...marker, ...(JSON.parse(String(values.find((value) => String(value).startsWith("{")))) as object) } };
  }
  mocks.calls.push(`settle:${link.id}`);
  return 1;
}
/** Rolls the links back with the transaction, as PostgreSQL would. */
const transaction = vi.fn(async (run: (tx: typeof db) => Promise<unknown>) => {
  const before = structuredClone(links);
  try {
    return await run(db);
  } catch (error) {
    links = before;
    throw error;
  }
});

vi.mock("@/lib/prisma", () => ({ prisma: new Proxy({}, { get: (_target, key) => (key === "$transaction" ? transaction : db[key as keyof typeof db]) }) }));
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/audit", async (importOriginal) => ({ ...((await importOriginal()) as typeof import("@/lib/audit")), createAuditLog: mocks.audit }));
vi.mock("@/lib/payment-transactions", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/payment-transactions")),
  lockPaymentForRefundedTotal: async () => void mocks.calls.push("lock-payment"),
}));
vi.mock("@/lib/bank-refund-void-answer", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/bank-refund-void-answer")),
  readPaymentHandMadeNoteExpectation: mocks.expectation,
  verifyHandMadeRefundNote: mocks.verify,
  refuseAlreadyRecordedHandMadeNote: mocks.refuseRecorded,
  writeHandMadeRefundNoteLink: mocks.writeLink,
  reconcileHandMadeNoteAfterRecording: mocks.reread,
}));
vi.mock("@/lib/refund-note-credited-invoice", () => ({ resolveRefundNoteCreditedInvoice: mocks.creditedInvoice }));
vi.mock("@/lib/xero-operation-outbox", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-operation-outbox")),
  enqueueXeroRefundCreditNoteOperation: mocks.enqueue,
}));
vi.mock("@/lib/xero-card-refund-reversal-outbox", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-card-refund-reversal-outbox")),
  readPendingCardRefundReversalCents: mocks.pendingReversal,
  readUnstatedReversalRowIds: mocks.unstatedReversals,
}));
vi.mock("@/lib/card-refund-paid-another-way-cash", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/card-refund-paid-another-way-cash")),
  readPaidAnotherWayCloseShare: mocks.closeShare,
  readPaidAnotherWayCash: async () => ({ notedCents: 0, unnotedCents: 0, awaitingReceiptCents: 0 }),
}));
vi.mock("@/lib/xero-refund-credit-note-gap", () => ({
  readRefundCreditNoteGap: async ({ refundedAmountCents }: { refundedAmountCents: number }) =>
    refundCreditNoteGap({ cashRefundCents: refundedAmountCents, coveredCents: mocks.coveredCents, uncoveredCents: refundedAmountCents - mocks.coveredCents }),
}));

/** The real check over a fake Xero, for the cases that need it whole. */
const xeroHolds = vi.hoisted(() => ({ creditNotes: [] as unknown[], invoices: [] as unknown[] }));
vi.mock("@/lib/xero-api-client", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-client")),
  getAuthenticatedXeroClient: async () => ({
    tenantId: "tenant",
    xero: { accountingApi: { getCreditNotes: async () => ({ body: { creditNotes: xeroHolds.creditNotes } }), getInvoice: async () => ({ body: { invoices: xeroHolds.invoices } }) } },
  }),
  callXeroApi: async (run: () => Promise<unknown>) => run(),
}));
const { verifyHandMadeRefundNote: realVerify } = (await vi.importActual("@/lib/bank-refund-void-answer")) as typeof import("@/lib/bank-refund-void-answer");

import { RETIRED_NOTE_NO_NEW_NOTE } from "@/lib/bank-refund-void-follow-up-copy";
import { RETIRED_NOT_FOUND_IN_XERO_KEY } from "@/lib/xero-missing-refund-note";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { settleNoneNeededAfterFailure, settleOutlivedNoneNeeded } from "@/lib/card-refund-void-settle";
import { readOutlivedNoneNeeded, readPaymentVoids } from "@/lib/card-refund-void-cover";
import type { RefundCreditNoteGap } from "@/lib/xero-refund-credit-note-gap";
import { answerVoidedCardRefundNote, type CardRefundVoidAnswerInput } from "@/lib/card-refund-void-answer";

/** A voided note of the payment's. */
function voided(id: string, cents: number, given: { metadata?: Record<string, unknown>; updatedAt?: Date } = {}) {
  links.push({
    id, localId: "pay-1", active: false, xeroObjectId: `note-${id}`, xeroObjectNumber: `CN-${id}`, updatedAt: given.updatedAt ?? FOUND_VOIDED,
    metadata: { status: "VOIDED", amountCents: cents, ...given.metadata },
  });
}
/** The payment: what its card gave back, and what live notes cover of it. */
function refunded(cents: number, coveredCents = 0) {
  paymentRow = { id: "pay-1", bookingId: "booking-1", refundedAmountCents: cents, xeroInvoiceId: "inv-1", source: "STRIPE" };
  mocks.coveredCents = coveredCents;
}
const noneNeeded = (amountCents: number) => ({ bankRefundVoid: { outcome: "none-needed", at: "2026-06-25T00:00:00.000Z", amountCents } });
/** A joiner's card refund that failed and is owed again (`organiserChildRefundWasReopened`). */
const OWED_AGAIN = { idempotencyKey: "row-1", allocationPlan: [{ paymentTransactionId: "tx-1", amountCents: 3_000, reopenedAfterRefundId: "refund-1" }] };

const FRESH = { answer: "fresh-note" } as const;
const MADE = { answer: "recorded-in-xero", creditNoteNumber: "CN-0500", format: CLUB_FORMAT_TEST } as const;
const NONE = { answer: "none-needed", reason: "The invoice was voided too" } as const;
type Answer = typeof FRESH | typeof MADE | typeof NONE;

const answer = (linkId: string, picked: Answer, expectedHeldCents = 5_000) =>
  answerVoidedCardRefundNote({ linkId, expectedHeldCents, actingMemberId: "officer-1", ...picked } as CardRefundVoidAnswerInput, NOW);
const metadataOf = (id: string) => links.find((link) => link.id === id)!.metadata;

/** Refused with this code and sentence, and nothing written: no answer, no share, no note, no audit row, no re-read. */
async function refused(attempt: Promise<unknown>, status: number, message: string) {
  await expect(attempt).rejects.toMatchObject({ status, message });
  expect(links).toEqual(before);
  expect(mocks.writeLink).not.toHaveBeenCalled();
  expect(mocks.audit).not.toHaveBeenCalled();
  expect(mocks.reread).not.toHaveBeenCalled();
}
let before: FakeLink[] = [];
const asItStands = () => void (before = structuredClone(links));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.calls.length = 0;
  links = [];
  raisedBy = {};
  owed = [];
  ownRow = true;
  refundRows = [];
  resolvedAt = [];
  refunded(5_000);
  mocks.pendingReversal.mockResolvedValue(0);
  mocks.unstatedReversals.mockResolvedValue([]);
  mocks.closeShare.mockResolvedValue(null);
  mocks.creditedInvoice.mockResolvedValue({ receipt: null, invoiceId: "inv-1" });
  mocks.expectation.mockResolvedValue({ xeroInvoiceId: "inv-1", ownerXeroContactId: "contact-1" });
  mocks.verify.mockImplementation(async ({ expectedAmountCents }: { expectedAmountCents: number }) => ({
    creditNoteId: "note-byhand", creditNoteNumber: "CN-0500", amountCents: expectedAmountCents, status: "AUTHORISED", total: expectedAmountCents / 100, updatedDateUTC: null,
  }));
  mocks.enqueue.mockImplementation(async (_paymentId: string, refundAmountCents: number) => {
    queuedPayload = { refundAmountCents };
    return { queueOperationId: "op-1", message: "Queued" };
  });
});

describe("what each answer writes (#6010)", () => {
  it("a new credit note: one is queued for the $50 held, in the answer's own transaction, and the voided note is marked answered", async () => {
    voided("n50", 5_000);
    expect(await answer("n50", FRESH)).toEqual({ answer: "fresh-note", paymentId: "pay-1", bookingId: "booking-1", amountCents: 5_000, creditNoteNumber: null });

    expect(mocks.enqueue.mock.calls).toEqual([["pay-1", 5_000, { createdByMemberId: "officer-1", store: db, refundMethod: undefined }]]);
    expect(metadataOf("n50").bankRefundVoid).toEqual({ outcome: "fresh-note", at: NOW.toISOString(), memberId: "officer-1", note: null, amountCents: 5_000 });
    // The list's date is when the note was found voided, so an answer never moves it.
    expect(links[0]!.updatedAt).toEqual(FOUND_VOIDED);
    expect(mocks.calls).toEqual(["lock(1)", "lock-payment", "lock-links", "lock-links", "answer:n50"]);
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.writeLink).not.toHaveBeenCalled();
    expect(mocks.reread).not.toHaveBeenCalled();
    expect(mocks.audit.mock.calls).toEqual([[expect.objectContaining({
      action: "booking-payment.card-refund.void-answered", actorMemberId: "officer-1", subjectMemberId: "owner-1", targetId: "booking-1", entityId: "n50",
      summary: expect.stringMatching(/CN-n50.*an officer asked for a new credit note, now queued for Xero$/), details: null,
      metadata: { paymentId: "pay-1", answer: "fresh-note", amountCents: 5_000, noteAmountCents: 5_000, voidedCreditNoteId: "note-n50", voidedCreditNoteNumber: "CN-n50", queuedOperationId: "op-1" },
    }), db]]);
  });

  it("already made one: the note Xero has for exactly the $50 is recorded, nothing is queued, and it is read once more afterwards", async () => {
    voided("n50", 5_000);
    expect(await answer("n50", MADE)).toMatchObject({ answer: "recorded-in-xero", amountCents: 5_000, creditNoteNumber: "CN-0500" });

    expect(mocks.verify).toHaveBeenCalledWith({ creditNoteNumber: "CN-0500", format: CLUB_FORMAT_TEST, expectedAmountCents: 5_000, xeroInvoiceId: "inv-1", ownerXeroContactId: "contact-1" });
    expect(mocks.refuseRecorded).toHaveBeenCalledWith(db, { paymentId: "pay-1", note: expect.objectContaining({ amountCents: 5_000 }), door: "card-answer" });
    expect(mocks.writeLink).toHaveBeenCalledWith(db, expect.objectContaining({
      paymentId: "pay-1",
      note: expect.objectContaining({ creditNoteId: "note-byhand", amountCents: 5_000 }),
      records: { voidedLinkId: "n50", paidAnotherWayTaskId: null, paymentIntentId: null, creditsInvoiceId: null, refundMethod: null, noteWording: null },
    }));
    expect(metadataOf("n50").bankRefundVoid).toMatchObject({ outcome: "recorded-in-xero", amountCents: 5_000 });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.audit.mock.calls[0]![0]).toMatchObject({ metadata: { creditNoteId: "note-byhand", creditNoteNumber: "CN-0500" } });
    // Once, and only after the transaction: no Xero call holds the locks.
    expect(mocks.reread).toHaveBeenCalledTimes(1);
    expect(mocks.verify.mock.invocationCallOrder[0]).toBeLessThan(transaction.mock.invocationCallOrder[0]!);
    expect(mocks.reread.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.audit.mock.invocationCallOrder[0]!);
  });

  it("already made one: a US$30 note for an NZ$30 refund is refused, and nothing is written (ALP-1123)", async () => {
    refunded(3_000);
    voided("n30", 3_000);
    asItStands();
    mocks.verify.mockImplementationOnce(realVerify);
    xeroHolds.invoices = [{ contact: { contactID: "contact-1" }, currencyCode: "NZD" }];
    xeroHolds.creditNotes = [{ creditNoteID: "note-byhand", creditNoteNumber: "CN-0500", status: "AUTHORISED", type: "ACCRECCREDIT", total: 30, currencyCode: "USD", contact: { contactID: "contact-1" } }];
    await refused(answer("n30", MADE, 3_000), 409, expect.stringMatching(/^Credit note CN-0500 is in USD in Xero, not NZD/) as unknown as string);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("none is needed: the reason and the $50 are kept, and no note is queued, recorded or read", async () => {
    voided("n50", 5_000);
    expect(await answer("n50", NONE)).toMatchObject({ answer: "none-needed", amountCents: 5_000, creditNoteNumber: null });
    expect(metadataOf("n50").bankRefundVoid).toEqual({ outcome: "none-needed", at: NOW.toISOString(), memberId: "officer-1", note: "The invoice was voided too", amountCents: 5_000 });
    expect(mocks.audit.mock.calls[0]![0]).toMatchObject({ details: "The invoice was voided too", summary: expect.stringContaining("an officer said no other credit note is needed") });
    for (const never of [mocks.enqueue, mocks.verify, mocks.writeLink, mocks.reread]) expect(never).not.toHaveBeenCalled();
  });

  it("a new note answers what the voided one did: a close's bank refund, a late capture's invoice and intent, or cash", async () => {
    voided("close", 5_000);
    raisedBy = { "note-close": { paidAnotherWayTaskId: "task-1", refundMethod: "internet-banking" } };
    mocks.closeShare.mockResolvedValue({ amountCents: 5_000, coveredCents: 0, cardNoteCoversCents: 0, uncoveredCents: 5_000 });
    refunded(0);
    await answer("close", FRESH);
    expect(mocks.enqueue).toHaveBeenLastCalledWith("pay-1", 5_000, expect.objectContaining({ refundMethod: "internet-banking", noteWording: undefined, paidAnotherWayTaskId: "task-1" }));

    links = [];
    refunded(5_000);
    voided("late", 5_000);
    raisedBy = { "note-late": { paymentIntentId: "pi_late", creditsInvoiceId: "inv-late" } };
    await answer("late", FRESH);
    expect(mocks.enqueue).toHaveBeenLastCalledWith("pay-1", 5_000, expect.objectContaining({ paymentIntentId: "pi_late", creditsInvoiceId: "inv-late", refundMethod: undefined }));

    links = [];
    voided("cash", 5_000);
    raisedBy = { "note-cash": { refundMethod: "internet-banking", noteWording: "cash" } };
    await answer("cash", FRESH);
    expect(mocks.enqueue).toHaveBeenLastCalledWith("pay-1", 5_000, expect.objectContaining({ refundMethod: "internet-banking", noteWording: "cash" }));
  });
});

describe("what an answer leaves of the payment's other voided notes (#6010)", () => {
  /** $80 refunded: the newer $50 note and the older $30 one, both voided. */
  const two = () => {
    refunded(8_000);
    voided("n50", 5_000);
    voided("n30", 3_000, { updatedAt: new Date("2026-06-10T00:00:00.000Z") });
  };

  it("a new note, or one already made, caps the $30 at the $30 it held; none needed leaves it alone", async () => {
    for (const [picked, share] of [[FRESH, 3_000], [MADE, 3_000], [NONE, undefined]] as const) {
      links = [];
      two();
      await answer("n50", picked);
      expect(metadataOf("n30").cardRefundVoidShareCents).toBe(share);
      expect(metadataOf("n30").bankRefundVoid).toBeUndefined();
    }
  });

  it("two notes for one $50 refund: none needed on the first moves $30 of the question to the other, and it keeps the $20 left", async () => {
    voided("n50", 5_000);
    voided("n30", 3_000, { updatedAt: new Date("2026-06-10T00:00:00.000Z") });
    voided("empty", 2_000, { metadata: noneNeeded(2_000), updatedAt: new Date("2026-06-01T00:00:00.000Z") });
    await answer("n50", NONE);
    expect(metadataOf("n50").bankRefundVoid).toMatchObject({ outcome: "none-needed", amountCents: 2_000 });
    expect(metadataOf("n30").bankRefundVoid).toBeUndefined();
    // An older answer with nothing left to hold is marked done with.
    expect(metadataOf("empty").bankRefundVoid).toMatchObject({ outcome: "spare", amountCents: 0 });
  });

  it("MUTATION: an answer about a Paid another way close trims that close's notes only, never an answer about a card refund", async () => {
    voided("card", 4_000, { metadata: noneNeeded(4_000) });
    voided("close", 5_000);
    voided("close-old", 5_000, { metadata: noneNeeded(5_000), updatedAt: new Date("2026-06-10T00:00:00.000Z") });
    raisedBy = { "note-close": { paidAnotherWayTaskId: "task-1" }, "note-close-old": { paidAnotherWayTaskId: "task-1" } };
    mocks.closeShare.mockResolvedValue({ amountCents: 5_000, coveredCents: 0, cardNoteCoversCents: 0, uncoveredCents: 5_000 });
    // $10 of the card's $40 is left: a failure an older release recorded and did not settle.
    refunded(1_000);
    await answer("close", NONE);
    expect(metadataOf("card").bankRefundVoid).toMatchObject({ outcome: "none-needed", amountCents: 4_000 });
    expect(metadataOf("close-old").bankRefundVoid).toMatchObject({ outcome: "spare", amountCents: 0 });
  });
});

describe("an answer about money that then moved (#6010)", () => {
  const tx = db as unknown as Prisma.TransactionClient;

  it("a failure after every refund was answered none needed keeps the answer for the $20 still refunded", async () => {
    voided("n50", 5_000, { metadata: noneNeeded(5_000) });
    refunded(2_000);
    await settleNoneNeededAfterFailure(tx, "pay-1", 3_000);
    expect(metadataOf("n50").bankRefundVoid).toMatchObject({ outcome: "none-needed", amountCents: 2_000 });
  });

  it("with another refund there the answer is taken back, kept to its $50 and shown again with its reason", async () => {
    const said = { outcome: "none-needed", at: "2026-06-25T00:00:00.000Z", memberId: "officer-1", note: "Voided too", amountCents: 5_000 };
    voided("n50", 5_000, { metadata: { bankRefundVoid: said } });
    refunded(5_000, 3_000);
    await settleNoneNeededAfterFailure(tx, "pay-1", 3_000);
    expect(metadataOf("n50")).toEqual({ status: "VOIDED", amountCents: 5_000, cardRefundVoidAskedAgain: said, cardRefundVoidShareCents: 5_000 });
    expect(links[0]!.updatedAt).toEqual(FOUND_VOIDED);
  });

  it("nothing is written for a failure already counted, a payment with no such answer, or a close's note", async () => {
    voided("n50", 5_000, { metadata: noneNeeded(5_000) });
    refunded(5_000, 3_000);
    await settleNoneNeededAfterFailure(tx, "pay-1", 0);
    raisedBy = { "note-n50": { paidAnotherWayTaskId: "task-1" } };
    mocks.closeShare.mockResolvedValue({ amountCents: 5_000, coveredCents: 0, cardNoteCoversCents: 0, uncoveredCents: 5_000 });
    await settleNoneNeededAfterFailure(tx, "pay-1", 3_000);
    expect(metadataOf("n50")).toMatchObject(noneNeeded(5_000));
    links = [];
    voided("n50", 5_000);
    await settleNoneNeededAfterFailure(tx, "pay-1", 3_000);
    expect(metadataOf("n50")).toEqual({ status: "VOIDED", amountCents: 5_000 });
    expect(mocks.calls).toEqual([]);
  });

  describe("the nightly settling of a $50 answer an older release's note, or its failure record, has overtaken", () => {
    /** Settle as the nightly run does, over what the payment then holds; answers what the $50 note's link keeps. */
    const settled = async (excluded: Partial<RefundCreditNoteGap> = {}) => {
      const voids = (await readPaymentVoids(tx, "pay-1"))!;
      await settleOutlivedNoneNeeded(tx, await readOutlivedNoneNeeded(tx, { ...voids, gap: { ...voids.gap, ...excluded } }));
      const { bankRefundVoid, cardRefundVoidAskedAgain, cardRefundVoidShareCents } = metadataOf("n50");
      return { answer: bankRefundVoid, askedAgain: cardRefundVoidAskedAgain, shareCents: cardRefundVoidShareCents };
    };
    const takenBack = (shareCents: number) => ({ answer: undefined, askedAgain: expect.objectContaining({ outcome: "none-needed", amountCents: 5_000 }), shareCents });

    beforeEach(() => {
      voided("n50", 5_000, { metadata: noneNeeded(5_000) });
      refunded(5_000, 5_000);
      refundRows = [{ amountCents: 5_000, status: "succeeded" }];
    });

    it("covered in full, with no money that can come back: it is done with", async () => {
      expect(await settled()).toEqual({ answer: expect.objectContaining({ outcome: "spare", amountCents: 0 }), askedAgain: undefined, shareCents: undefined });
    });

    it.each<[string, () => Partial<RefundCreditNoteGap> | void]>([
      ["a card refund on the payment ever failed", () => void refundRows.push({ amountCents: 3_000, status: "failed" })],
      ["a capture's receipt was retired", () => ({ lateCaptureExcludedCents: 2_000 })],
      ["Xero has no receipt for a capture", () => ({ neverReceivedExcludedCents: 2_000 })],
      ["the refunded total falls short of the refund rows", () => void refundRows.push({ amountCents: 2_000, status: "succeeded" })],
    ])("MUTATION: covered, but %s: the officer is asked again, about all it was about at most", async (_name, given) => {
      expect(await settled(given() ?? {})).toEqual(takenBack(5_000));
    });

    it("MUTATION: still holding $25 of it, perhaps a refund made since: the officer is asked about that $25, never held to it in silence", async () => {
      refunded(7_500, 5_000);
      expect(await settled()).toEqual(takenBack(2_500));
    });

    it("an answer that still fits, or one about what the bank paid, is left alone", async () => {
      refunded(5_000);
      expect(await settled()).toMatchObject({ askedAgain: undefined, answer: { outcome: "none-needed", amountCents: 5_000 } });
      raisedBy = { "note-n50": { paidAnotherWayTaskId: "task-1" } };
      expect(await settled()).toMatchObject({ askedAgain: undefined, answer: { outcome: "none-needed", amountCents: 5_000 } });
      expect(mocks.calls).toEqual([]);
    });
  });
});

describe("what is refused, and that a refusal writes nothing (#6010)", () => {
  const NOT_FOUND = "This credit note is no longer on record here, so nothing was recorded. The list has been refreshed.";
  const ANSWERED = "This credit note has already been answered. The list has been refreshed.";
  const NOTHING = "No refund is waiting on this credit note any more, so nothing was recorded. The list has been refreshed.";
  const ON_ITS_WAY = "Another credit note for this payment is on its way to Xero, so nothing was recorded. It is on the Xero operations list: wait until it has been sent, then answer again.";
  const REVERSAL_NOT_STATED = expect.stringContaining("resolved by hand without saying whether it was made in Xero");
  const STILL_OWED =
    'Nothing was recorded. A card refund on this payment failed, so the amount waiting on this credit note can still change. If that refund is listed on this page under "Card refunds Stripe gave up on", settle it there. If it is already closed, its reversal invoice has not reached Xero yet: check the Xero operations list. Then answer again.';

  beforeEach(() => {
    voided("n50", 5_000);
    asItStands();
  });

  it("404: the note is gone, before the transaction or once it is inside", async () => {
    await refused(answer("no-such-link", FRESH), 404, NOT_FOUND);
    expect(transaction).not.toHaveBeenCalled();
    db.payment.findUnique.mockResolvedValueOnce(null);
    await refused(answer("n50", FRESH), 404, NOT_FOUND);
    // "Already made" looks the payment up before it asks Xero.
    mocks.expectation.mockResolvedValueOnce(null);
    await refused(answer("n50", MADE), 404, NOT_FOUND);
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  it.each([
    ["none needed", noneNeeded(5_000)],
    ["a new note", { bankRefundVoid: { outcome: "fresh-note", at: "2026-06-25T00:00:00.000Z", amountCents: 5_000 } }],
  ])("409: somebody answered it first: %s", async (_name, marker) => {
    Object.assign(links[0]!.metadata, marker);
    asItStands();
    for (const picked of [FRESH, MADE, NONE]) await refused(answer("n50", picked), 409, ANSWERED);
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  it("409: somebody's answer took the row between the read and the write", async () => {
    db.xeroObjectLink.findUnique.mockResolvedValueOnce({ ...links[0]!, metadata: { ...links[0]!.metadata, ...noneNeeded(5_000) } });
    await refused(answer("n50", FRESH), 409, ANSWERED);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("409: nothing waits on it any more, its refund covered by another note, or the note no longer voided", async () => {
    refunded(5_000, 5_000);
    await refused(answer("n50", FRESH), 409, NOTHING);
    refunded(5_000);
    links[0]!.metadata.status = "AUTHORISED";
    asItStands();
    await refused(answer("n50", NONE), 409, NOTHING);
  });

  it("409: the $50 the officer was shown is $30 now", async () => {
    refunded(3_000);
    for (const picked of [FRESH, NONE]) {
      await refused(answer("n50", picked), 409, "The refund waiting on this credit note changed, so nothing was recorded. Check the new amount and answer again.");
    }
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("409: a retired note is never replaced by a new one", async () => {
    links[0]!.metadata = { ...links[0]!.metadata, status: "DELETED", [RETIRED_NOT_FOUND_IN_XERO_KEY]: { tenantId: "tenant-1", actorId: "officer-2" } };
    asItStands();
    await refused(answer("n50", FRESH), 409, RETIRED_NOTE_NO_NEW_NOTE);
    expect(mocks.enqueue).not.toHaveBeenCalled();
    // #5678: voided in Xero since, it is a voided note, which Undo refuses: a new one is its way out.
    links[0]!.metadata = { ...links[0]!.metadata, status: "VOIDED" };
    asItStands();
    await expect(answer("n50", FRESH)).resolves.toMatchObject({ answer: "fresh-note" });
  });

  describe("a card refund on the payment failed and is still owed", () => {
    beforeEach(() => {
      // Its live $30 note covers $30 of this note's money until the failure is settled.
      refunded(8_000, 3_000);
      owed = [OWED_AGAIN];
    });

    it("409 for none needed, while it is owed again or its reversal is on its way", async () => {
      await refused(answer("n50", NONE), 409, STILL_OWED);
      owed = [];
      mocks.pendingReversal.mockResolvedValue(3_000);
      await refused(answer("n50", NONE), 409, STILL_OWED);
      expect(mocks.pendingReversal).toHaveBeenCalledWith(db, "pay-1");
      // MUTATION: nothing owed, it is recorded.
      mocks.pendingReversal.mockResolvedValue(0);
      expect(await answer("n50", NONE)).toMatchObject({ amountCents: 5_000 });
    });

    it("MUTATION: 409 for every answer while its reversal was resolved by hand without saying whether it was made, and none once that is said (ALP-1102)", async () => {
      owed = [];
      mocks.unstatedReversals.mockResolvedValue(["op-reversal"]);
      for (const picked of [FRESH, MADE, NONE]) await refused(answer("n50", picked), 409, REVERSAL_NOT_STATED);
      expect(mocks.verify).not.toHaveBeenCalled();
      expect(mocks.enqueue).not.toHaveBeenCalled();
      mocks.unstatedReversals.mockResolvedValue([]);
      expect(await answer("n50", FRESH)).toMatchObject({ amountCents: 5_000 });
    });

    it("409 for a new note that would cap another voided note below what it can still come to hold, and not otherwise", async () => {
      voided("n30", 3_000, { updatedAt: new Date("2026-06-10T00:00:00.000Z") });
      asItStands();
      await refused(answer("n50", FRESH), 409, STILL_OWED);
      links.pop();
      expect(await answer("n50", FRESH)).toMatchObject({ amountCents: 5_000 });
    });

    it("MUTATION: never for a Paid another way close's note: what the bank paid does not change with a card refund", async () => {
      raisedBy = { "note-n50": { paidAnotherWayTaskId: "task-1" } };
      mocks.closeShare.mockResolvedValue({ amountCents: 5_000, coveredCents: 0, cardNoteCoversCents: 0, uncoveredCents: 5_000 });
      expect(await answer("n50", NONE)).toMatchObject({ amountCents: 5_000 });
    });
  });

  describe("an earlier none needed about more than it holds now, usually an older release's doing", () => {
    const OVERTAKEN =
      'Nothing was recorded. An earlier "None is needed" answer on this payment was about more money than is waiting on it now, and tonight\'s credit check must settle that first. Answer again tomorrow.';
    const JUST_RESOLVED = "Nothing was recorded. A Xero operation on this payment was resolved by hand within the last hour, and that can still be taken back. Answer again in an hour.";
    beforeEach(() => voided("n40", 4_000, { metadata: noneNeeded(4_000), updatedAt: new Date("2026-06-10T00:00:00.000Z") }));

    it("MUTATION: 409 for every answer while it still holds $10, or the money can come back to it", async () => {
      refunded(6_000);
      asItStands();
      for (const picked of [FRESH, MADE, NONE]) await refused(answer("n50", picked), 409, OVERTAKEN);
      refunded(5_000);
      refundRows = [{ amountCents: 5_000, status: "succeeded" }, { amountCents: 4_000, status: "failed" }];
      for (const picked of [FRESH, MADE, NONE]) await refused(answer("n50", picked), 409, OVERTAKEN);
      expect(mocks.enqueue).not.toHaveBeenCalled();
      expect(mocks.verify).not.toHaveBeenCalled();
      // MUTATION: with none that can, it is done with and the answer is taken.
      refundRows = [{ amountCents: 5_000, status: "succeeded" }];
      expect(await answer("n50", NONE)).toMatchObject({ amountCents: 5_000 });
      expect(metadataOf("n40").bankRefundVoid).toMatchObject({ outcome: "spare" });
    });

    it("MUTATION: 409 where it now holds nothing, within an hour of an officer's resolve on the payment, which can still be withdrawn", async () => {
      resolvedAt = [new Date("2026-06-30T23:30:00.000Z")];
      // The transaction undoes the trim, which this stand-in cannot: the real-PostgreSQL suite proves that.
      await expect(answer("n50", FRESH)).rejects.toMatchObject({ status: 409, message: JUST_RESOLVED });
      expect(metadataOf("n50").bankRefundVoid).toBeUndefined();
      expect(mocks.enqueue).not.toHaveBeenCalled();
      expect(mocks.audit).not.toHaveBeenCalled();
    });

    it("MUTATION: the same where the answer would trim itself, two notes standing for one $50 refund", async () => {
      links = links.filter(({ id }) => id !== "n40");
      voided("n50b", 5_000, { updatedAt: new Date("2026-06-10T00:00:00.000Z") });
      resolvedAt = [new Date("2026-06-30T23:30:00.000Z")];
      await expect(answer("n50", NONE)).rejects.toMatchObject({ status: 409, message: JUST_RESOLVED });
      expect(mocks.audit).not.toHaveBeenCalled();
    });

    it("MUTATION: the same where the note shows $20 of its $50, or a new note would cap another at nothing, and never where the answer leaves nothing out", async () => {
      links = links.filter(({ id }) => id !== "n40");
      resolvedAt = [new Date("2026-06-30T23:30:00.000Z")];
      refunded(5_000, 3_000);
      asItStands();
      await refused(answer("n50", NONE, 2_000), 409, JUST_RESOLVED);
      refunded(8_000, 3_000);
      voided("n30", 3_000, { updatedAt: new Date("2026-06-10T00:00:00.000Z") });
      asItStands();
      await refused(answer("n50", FRESH), 409, JUST_RESOLVED);
      // Alone, the note shows its whole $50.
      links.pop();
      expect(await answer("n50", NONE)).toMatchObject({ amountCents: 5_000 });
    });

    it("taken once that resolve is more than an hour old", async () => {
      resolvedAt = [new Date("2026-06-30T22:30:00.000Z")];
      expect(await answer("n50", NONE)).toMatchObject({ amountCents: 5_000 });
    });

    it("the failure is put right first while its refund is still owed, which tonight's check cannot do", async () => {
      refunded(6_000);
      owed = [OWED_AGAIN];
      asItStands();
      await refused(answer("n50", FRESH), 409, STILL_OWED);
    });
  });

  describe("a new note that could not be queued as asked", () => {
    it("409: the payment has no invoice for it to credit, whichever way that is known", async () => {
      const message = 'This payment has no Xero invoice for a credit note to credit, so the app cannot raise one. If you made the credit note in Xero yourself, answer "I\'ve already made one" with its number.';
      for (const credited of [{ receipt: null, invoiceId: null }, { receipt: { kind: "never-received" }, invoiceId: null }]) {
        mocks.creditedInvoice.mockResolvedValue(credited);
        await refused(answer("n50", FRESH), 409, message);
      }
      expect(mocks.enqueue).not.toHaveBeenCalled();
      // A late capture's receipt still on its way to Xero: the note waits for it.
      mocks.creditedInvoice.mockResolvedValue({ receipt: { kind: "recorded" }, invoiceId: null });
      expect(await answer("n50", FRESH)).toMatchObject({ amountCents: 5_000 });
    });

    it("409: the queue raises nothing, and says why", async () => {
      mocks.enqueue.mockResolvedValue({ queueOperationId: null, message: "Xero is not connected." });
      await refused(answer("n50", FRESH), 409, "No new credit note could be queued, so nothing was recorded. Xero is not connected.");
    });

    it.each([
      ["another's row came back", () => { ownRow = false; }],
      ["the row asks for $20, not $50", () => { mocks.enqueue.mockImplementation(async () => { queuedPayload = { refundAmountCents: 2_000 }; return { queueOperationId: "op-1", message: "Queued" }; }); }],
      ["one queued beside it took its place", () => { mocks.enqueue.mockRejectedValue(Object.assign(new Error("unique"), { code: "P2002" })); }],
    ])("409: a note is already on its way: %s", async (_name, arrange) => {
      arrange();
      await refused(answer("n50", FRESH), 409, ON_ITS_WAY);
    });

    it("a fault nobody expected is thrown on as it is", async () => {
      mocks.enqueue.mockRejectedValue(new Error("connection lost"));
      await expect(answer("n50", FRESH)).rejects.toThrow("connection lost");
      expect(links).toEqual(before);
    });
  });

  describe("a note already made that cannot be checked", () => {
    it("409: the payment has not reached Xero yet, so Xero is not asked", async () => {
      mocks.creditedInvoice.mockResolvedValue({ receipt: { kind: "recorded" }, invoiceId: null });
      await refused(answer("n50", MADE), 409, "The payment this refund was made from has not reached Xero yet, so your credit note cannot be checked against its invoice. Nothing was recorded. Wait until it has been sent, then answer again.");
      expect(mocks.verify).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
    });

    it("with no invoice at all it is checked against the owner's Xero contact", async () => {
      mocks.creditedInvoice.mockResolvedValue({ receipt: null, invoiceId: null });
      await answer("n50", MADE);
      expect(mocks.expectation).toHaveBeenCalledWith("pay-1", undefined);
    });

    it("the check's own refusal is passed on, and no lock is taken", async () => {
      mocks.verify.mockRejectedValue(new ManualBookingPaymentError("Xero has no credit note numbered CN-0500.", 409));
      await refused(answer("n50", MADE), 409, "Xero has no credit note numbered CN-0500.");
      expect(transaction).not.toHaveBeenCalled();
    });

    it("409: the note Xero has is for another amount than the refund now held", async () => {
      mocks.verify.mockResolvedValue({ creditNoteId: "note-byhand", creditNoteNumber: "CN-0500", amountCents: 4_000, status: "AUTHORISED", total: 40, updatedDateUTC: null });
      await refused(answer("n50", MADE), 409, "This refund's amount changed while you were answering - refresh and try again.");
    });
  });
});
