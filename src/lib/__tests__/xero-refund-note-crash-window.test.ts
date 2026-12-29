/**
 * #3548 (`INV-PAY-111`): the crash window between raising a refund credit note
 * in Xero and completing its operation.
 *
 * Drives the REAL builder with the outbox's own dispatch arguments (a queued
 * row, its watermark) and the REAL retry leg (`retryXeroSyncOperation` on the
 * FAILED row the stale-RUNNING reset leaves), over a stateful ledger and a
 * stateful Xero whose idempotency memory can be FORGOTTEN, as it is days later.
 * The acceptance: exactly one note per refund and exactly one payment per note,
 * the note settled (or its skip recorded), never a SUCCEEDED row with neither,
 * and nothing ever paid twice — not after a lost response, not by two retries
 * at once, not over an officer's own settlement in Xero.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PaymentSource } from "@prisma/client";

type Row = Record<string, unknown>;
type XeroNote = {
  creditNoteID: string;
  creditNoteNumber: string;
  status: string;
  date: string;
  total: number;
  remainingCredit: number;
  payments: Array<{ paymentID: string; amount: number; status: string }>;
};

const state = vi.hoisted(() => ({
  payment: null as Row | null,
  links: [] as Row[],
  operations: [] as Row[],
  eligibleCents: 5000,
  /** #3924 round 8: paid-another-way closes on the payment - record id to amount paid back. */
  closes: {} as Record<string, number>,
  /** #4104 (A-F1): what a card note already in Xero answers of a close, kept on its record. */
  closeCovers: {} as Record<string, number>,
  /** #4104: runs once before the next eligible-cash read - a close committing mid-sizing. */
  beforeEligibleRead: null as (() => void) | null,
  /** #4104: runs once after the next eligible-cash read. */
  afterEligibleRead: null as (() => void) | null,
  resolved: { coveredCents: 0, correlationKeys: [] as string[], operationIds: [] as string[], unreadableOperationIds: [] as string[], countedRows: [] },
  /** Read the officer's resolved rows off the ledger through the real reader. */
  realResolved: false,
  /** Runs when a payment call fails, before it throws: a concurrent winner. */
  onFailedPayment: null as null | (() => void),
  // #4256: runs as a payment call reaches the fake Xero.
  onPayment: null as null | (() => void),
  bankTransferAccount: "090" as string | null,
  crash: null as null | "at-settlement" | "at-completion",
  /**
   * #4656: the next refund-note record's transaction (the one run on the Payment row's 30s budget)
   * cannot get its locks (`lose-wait`, nothing written), or commits and still answers P2028
   * (`commit-then-error`).
   */
  recordFault: null as null | "lose-wait" | "commit-then-error",
  /** #4656 re-lens F1: runs once as the next record's transaction starts - an officer's resolve landing first. */
  beforeRecord: null as null | (() => void),
  xero: {
    notes: new Map<string, XeroNote>(),
    noteKeys: new Map<string, string>(),
    paymentKeys: new Map<string, { paymentID: string; amount: number }>(),
    replayPaymentKeys: true,
    createPaymentsCalls: [] as Array<{ key: string; account?: string; amount: number; creditNoteId: string; date: string }>,
    failNextPayment: null as null | "before-commit" | "after-commit",
    /** #3880 F2: the next credit-note create is refused before Xero raises anything. */
    failNextCreate: false,
    /** #3924 round 9: the next create raises its note in Xero, then its answer is lost. */
    loseNextCreateAnswer: false,
    readBarrier: null as null | { waiting: Array<() => void>; size: number },
  },
}));

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, expected]) => {
    if (expected === undefined) return true;
    // #3880: the in-flight check's shapes - an OR of alternatives, `notIn`, and a date floor.
    if (key === "OR") return (expected as Row[]).some((alternative) => matches(row, alternative));
    // #6010: a note made by hand for a close is matched on two links' keys at once (`handMadeNoteIdsOf`).
    if (key === "AND") return (expected as Row[]).every((part) => matches(row, part));
    const actual = row[key] ?? null;
    if (expected && typeof expected === "object" && !(expected instanceof Date)) {
      if ("in" in expected) return (expected as { in: unknown[] }).in.includes(actual);
      if ("notIn" in expected) return !(expected as { notIn: unknown[] }).notIn.includes(actual);
      if ("not" in expected) return actual !== (expected as { not: unknown }).not;
      if ("gte" in expected) return actual instanceof Date && actual >= (expected as { gte: Date }).gte;
      // #4692 review: the resolved-sibling check's strict floor (`findResolvedSiblingSince`).
      if ("gt" in expected) return actual instanceof Date && actual > (expected as { gt: Date }).gt;
      // A JSON path filter (`paidAnotherWayCloseNoteRowsWhere`): one top-level key.
      if ("path" in expected) {
        const { path, equals } = expected as { path: string[]; equals: unknown };
        return (actual as Row | null)?.[path[0]!] === equals;
      }
      return true;
    }
    return actual === expected;
  });
}

function linkKey(link: Row) {
  return `${link.localId}|${link.role}|${link.xeroObjectId}`;
}

function upsertLink(link: Row) {
  const existing = state.links.find((candidate) => linkKey(candidate) === linkKey(link));
  if (existing) {
    existing.metadata = { ...((existing.metadata as Row) ?? {}), ...((link.metadata as Row) ?? {}) };
  } else {
    state.links.push({ active: true, ...link });
  }
}

const CRASH = new Error("process died");

vi.mock("@/lib/xero-tax-anchors", () => import("./support/xero-tax-anchors-baseline"));
vi.mock("@/lib/prisma", () => {
  const prisma = {
    payment: {
      findUnique: vi.fn(async () => (state.payment ? { ...state.payment } : null)),
      update: vi.fn(async ({ data }: { data: Row }) => {
        state.payment = { ...state.payment!, ...data };
        return state.payment;
      }),
    },
    manualRefundTask: {
      // #4104 (A-F2): the payment's closes, each queued its note `now`.
      findMany: vi.fn(async () =>
        Object.entries(state.closes).map(([id, amountCents]) => ({
          id,
          kind: "CANCELLED_BOOKING_HAND_BACK",
          occurrenceKey: `card-refund-paid-another-way:op_${id}`,
          amountCents,
        })),
      ),
      // #3924 round 8: a paid-another-way close's record, by id.
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id in state.closes
          ? {
              amountCents: state.closes[where.id],
              reviewContext: where.id in state.closeCovers ? { paidAnotherWayCardNoteCover: state.closeCovers[where.id] } : null,
            }
          : null,
      ),
    },
    xeroObjectLink: {
      findMany: vi.fn(async ({ where }: { where?: Row }) => state.links.filter((link) => matches(link, where))),
      findFirst: vi.fn(async ({ where }: { where?: Row }) => state.links.find((link) => matches(link, where)) ?? null),
    },
    xeroSyncOperation: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = state.operations.find((operation) => operation.id === where.id);
        return row ? { ...row } : null;
      }),
      findFirst: vi.fn(async ({ where }: { where?: Row }) => state.operations.find((operation) => matches(operation, where)) ?? null),
      findMany: vi.fn(async ({ where }: { where?: Row }) => state.operations.filter((operation) => matches(operation, where))),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Row }) => {
        const row = state.operations.find((operation) => operation.id === where.id)!;
        Object.assign(row, data);
        return row;
      }),
      // #4256: the PARTIAL repair's claim and give-back. A fixture row reads
      // with the schema's defaults (replayable, unresolved) where it omits them.
      updateMany: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const hits = state.operations.filter((operation) =>
          matches({ replayable: true, manuallyResolvedAt: null, ...operation }, where),
        );
        for (const row of hits) Object.assign(row, data);
        return { count: hits.length };
      }),
    },
    // #4656: the record takes the Payment row first (`lockPaymentForRefundedTotal`); one fake client has nothing to lock.
    $executeRaw: vi.fn(async () => 1),
    // #4656: PostgreSQL's rollback. The record now claims its row before it checks the note fresh, so a
    // refusal must leave nothing it wrote - the row's claim included - as the real transaction does.
    $transaction: vi.fn(async (run: (tx: unknown) => unknown, options?: { timeout?: number }) => {
      const fault = options?.timeout === 30_000 ? state.recordFault : null;
      if (fault) state.recordFault = null;
      const beforeRecord = options?.timeout === 30_000 ? state.beforeRecord : null;
      if (beforeRecord) {
        state.beforeRecord = null;
        beforeRecord();
      }
      const lostWait = () => Object.assign(new Error("Transaction already closed: the timeout for this transaction was 30000 ms"), { code: "P2028" });
      if (fault === "lose-wait") throw lostWait();
      if (fault === "commit-then-error") {
        await run(prisma);
        throw lostWait();
      }
      const payment = state.payment && { ...state.payment };
      const links = state.links.map((link) => ({ ...link }));
      const operations = state.operations.map((operation) => [operation, { ...operation }] as const);
      try {
        return await run(prisma);
      } catch (error) {
        state.payment = payment;
        state.links = links;
        state.operations = operations.map(([operation, before]) => {
          for (const key of Object.keys(operation)) delete operation[key];
          return Object.assign(operation, before);
        });
        throw error;
      }
    }),
  };
  return { prisma };
});

// #4279: the payment manifest the settlement leg records (#4525), observed rather than written.
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  recordRefundNotePaymentManifest: vi.fn(async () => undefined),
}));

vi.mock("@/lib/logger", () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/xero-sync", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-sync");
  let nextId = 0;
  return {
    ...actual,
    startXeroSyncOperation: vi.fn(async (input: Row) => {
      const row = {
        ...input,
        id: `op_started_${++nextId}`,
        status: input.status ?? "RUNNING",
        startedAt: input.status === "PENDING" ? null : new Date(),
        replayable: true,
        manuallyResolvedAt: null,
        xeroObjectId: null,
        responsePayload: null,
        createdAt: new Date(),
      };
      state.operations.push(row);
      return row;
    }),
    completeXeroSyncOperation: vi.fn(
      async (
        claim: { id: string; startedAt: Date | null },
        completion: { status?: string; responsePayload?: unknown; xeroObjectId?: string | null; xeroObjectNumber?: string | null; extraLinks?: Row[] },
        options?: { retryClaim?: true },
      ) => {
        if (state.crash === "at-completion") {
          state.crash = null;
          throw CRASH;
        }
        const row = state.operations.find((operation) => operation.id === claim.id)!;
        // #4356 (`INV-INT-029`): a PARTIAL completion never lands on SUCCEEDED.
        if (completion.status === "PARTIAL" && row.status === "SUCCEEDED") return null;
        // #4256: a retry's completion lands only on its own claim.
        if (options?.retryClaim && !onClaim(row, claim)) return null;
        // #4373: no outcome lands on another claim's RUNNING row.
        if (row.status === "RUNNING" && !onClaim(row, claim)) return null;
        Object.assign(row, {
          status: completion.status ?? "SUCCEEDED",
          responsePayload: JSON.parse(JSON.stringify(completion.responsePayload ?? null)),
          xeroObjectId: completion.xeroObjectId ?? null,
          xeroObjectNumber: completion.xeroObjectNumber ?? null,
        });
        for (const link of completion.extraLinks ?? []) upsertLink(link);
      },
    ),
    failXeroSyncOperation: vi.fn(async (claim: { id: string; startedAt: Date | null }, error?: unknown, _payload?: unknown, options?: { retryClaim?: true }) => {
      const row = state.operations.find((operation) => operation.id === claim.id);
      // #4256: a retry's abandon lands only on its own claim.
      if (options?.retryClaim && !(row && onClaim(row, claim))) return null;
      // #4373: no outcome lands on another claim's RUNNING row.
      if (row?.status === "RUNNING" && !onClaim(row, claim)) return null;
      if (row) Object.assign(row, { status: "FAILED", responsePayload: { error: "failed" }, lastErrorMessage: error instanceof Error ? error.message : null });
    }),
    upsertXeroObjectLink: vi.fn(async (link: Row) => upsertLink(link)),
    findCanonicalPaymentRefundCreditNote: vi.fn(async () => null),
    sumCoveredRefundCreditNoteCents: vi.fn(async () => coveredCents()),
  };
});

/** #4373: the row is RUNNING under this claim (`startedAt` is the claim's token). */
function onClaim(row: Row, claim: { startedAt: Date | null }) {
  const startedAt = row.startedAt as Date | null | undefined;
  return row.status === "RUNNING" && (startedAt?.getTime() ?? null) === (claim.startedAt?.getTime() ?? null);
}

function coveredCents() {
  return state.links
    .filter((link) => link.role === "REFUND_CREDIT_NOTE" && link.active)
    .reduce((sum, link) => sum + Number((link.metadata as Row | undefined)?.amountCents ?? 0), 0);
}

vi.mock("@/lib/xero-resolved-in-xero-fences", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-resolved-in-xero-fences");
  return {
    // #4692 review: the fence reads its row scope and the resolved-sibling check from here.
    ...actual,
    readResolvedRefundCreditNoteCoverage: vi.fn(async (paymentId: string) =>
      state.realResolved ? actual.readResolvedRefundCreditNoteCoverage(paymentId) : state.resolved,
    ),
    sumRefundCreditNoteCoverageCents: vi.fn(
      async (_paymentId: string, resolved: { coveredCents: number }) => coveredCents() + resolved.coveredCents,
    ),
    // #3924 round 8: the same coverage over one close's own rows - the active
    // links of the notes those rows raised.
    sumRefundCreditNoteCoverageOfRowsCents: vi.fn(
      async (_paymentId: string, rowsWhere: { requestPayload: { equals: string } }) => {
        const noteIds = state.operations
          .filter((operation) => (operation.requestPayload as Row | undefined)?.paidAnotherWayTaskId === rowsWhere.requestPayload.equals)
          .flatMap((operation) => (typeof operation.xeroObjectId === "string" ? [operation.xeroObjectId] : []));
        return state.links
          .filter((link) => link.role === "REFUND_CREDIT_NOTE" && link.active && noteIds.includes(String(link.xeroObjectId)))
          .reduce((sum, link) => sum + Number((link.metadata as Row | undefined)?.amountCents ?? 0), 0);
      },
    ),
  };
});

vi.mock("@/lib/refund-note-eligible-cash", () => ({
  resolveRefundNoteEligibleCash: vi.fn(async () => {
    const hook = state.beforeEligibleRead;
    state.beforeEligibleRead = null;
    hook?.();
    const read = {
      evidence: { cashRefundCents: state.eligibleCents, source: "provider-ledger" },
      lateCaptureExcludedCents: 0,
      eligibleCashCents: state.eligibleCents,
    };
    const after = state.afterEligibleRead;
    state.afterEligibleRead = null;
    after?.();
    return read;
  }),
}));

vi.mock("@/lib/late-capture-xero-receipt", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/late-capture-xero-receipt")),
  findLateCapturePaymentIntents: vi.fn(async () => new Set<string>()),
  findKeptLateCaptureInvoiceIdForPayment: vi.fn(async () => null),
}));

async function passReadBarrier() {
  const barrier = state.xero.readBarrier;
  if (!barrier) return;
  await new Promise<void>((resolve) => {
    barrier.waiting.push(resolve);
    if (barrier.waiting.length >= barrier.size) {
      state.xero.readBarrier = null;
      for (const release of barrier.waiting) release();
    }
  });
}

function xeroApi() {
  return {
    createCreditNotes: async (
      _tenant: string,
      body: { creditNotes: Array<{ date: string; lineItems: Array<{ unitAmount: number }> }> },
      _a: unknown,
      _b: unknown,
      key: string,
    ) => {
      if (state.xero.failNextCreate) {
        state.xero.failNextCreate = false;
        throw new Error("Xero 503 on create");
      }
      let id = state.xero.noteKeys.get(key);
      if (!id) {
        id = `cn_${state.xero.notes.size + 1}`;
        const request = body.creditNotes[0]!;
        const total = request.lineItems[0]!.unitAmount;
        state.xero.notes.set(id, {
          creditNoteID: id,
          creditNoteNumber: `CN-${state.xero.notes.size + 1}`,
          status: "AUTHORISED",
          date: request.date,
          total,
          remainingCredit: total,
          payments: [],
        });
        state.xero.noteKeys.set(key, id);
      }
      if (state.xero.loseNextCreateAnswer) {
        state.xero.loseNextCreateAnswer = false;
        throw new Error("socket hang up after Xero raised the note");
      }
      const note = state.xero.notes.get(id)!;
      return { body: { creditNotes: [{ creditNoteID: note.creditNoteID, creditNoteNumber: note.creditNoteNumber }] } };
    },
    getCreditNote: async (_tenant: string, id: string) => {
      const snapshot = state.xero.notes.get(id);
      const copy = snapshot ? JSON.parse(JSON.stringify(snapshot)) : null;
      await passReadBarrier();
      return { body: { creditNotes: copy ? [copy] : [] } };
    },
    createPayments: async (
      _tenant: string,
      body: { payments: Array<{ creditNote: { creditNoteID: string }; account: { code: string }; amount: number; date: string }> },
      _a: unknown,
      key: string,
    ) => {
      const request = body.payments[0]!;
      state.onPayment?.();
      state.xero.createPaymentsCalls.push({
        key,
        account: request.account.code,
        amount: request.amount,
        creditNoteId: request.creditNote.creditNoteID,
        date: request.date,
      });
      const mode = state.xero.failNextPayment;
      if (mode === "before-commit") {
        state.xero.failNextPayment = null;
        state.onFailedPayment?.();
        throw new Error("Xero 503");
      }
      const replayed = state.xero.replayPaymentKeys ? state.xero.paymentKeys.get(key) : undefined;
      if (replayed) return { body: { payments: [replayed] } };
      const note = state.xero.notes.get(request.creditNote.creditNoteID)!;
      if (Math.round(request.amount * 100) > Math.round(note.remainingCredit * 100)) {
        throw new Error("Payment amount exceeds the amount outstanding on this document");
      }
      const payment = { paymentID: `pay_${state.xero.createPaymentsCalls.length}`, amount: request.amount };
      note.payments.push({ ...payment, status: "AUTHORISED" });
      note.remainingCredit = Math.round((note.remainingCredit - request.amount) * 100) / 100;
      if (note.remainingCredit <= 0) note.status = "PAID";
      state.xero.paymentKeys.set(key, payment);
      if (mode === "after-commit") {
        state.xero.failNextPayment = null;
        throw new Error("Xero response lost after commit");
      }
      return { body: { payments: [payment] } };
    },
  };
}

vi.mock("@/lib/xero-api-client", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-client")),
  getAuthenticatedXeroClient: vi.fn(async () => ({ xero: { accountingApi: xeroApi() }, tenantId: "tenant_1" })),
  callXeroApi: vi.fn((run: () => unknown) => run()),
}));

function crashAtSettlement() {
  // The first attempt dies here: after the note is recorded, before any
  // payment call, since the settlement decision is the first thing it runs.
  if (state.crash === "at-settlement") {
    state.crash = null;
    throw CRASH;
  }
}

vi.mock("@/lib/xero-mappings", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-mappings")),
  getResolvedAccountMapping: vi.fn(async (key: string) => {
    if (key === "bankTransferRefundAccount") {
      crashAtSettlement();
      return { code: state.bankTransferAccount, itemCode: null, codeExplicitlyConfigured: state.bankTransferAccount !== null };
    }
    return { code: "200", itemCode: undefined, codeExplicitlyConfigured: false };
  }),
  getAccountMapping: vi.fn(async () => {
    crashAtSettlement();
    return "606";
  }),
}));

vi.mock("@/lib/xero-contacts", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-contacts")),
  retryXeroWriteWithContactRepair: vi.fn((options: { run: (input: { contactId: string }) => unknown }) =>
    options.run({ contactId: "contact_1" }),
  ),
}));

vi.mock("@/lib/organisation-xero-contacts", () => ({
  findOrCreateXeroContactForInvoicedParty: vi.fn(async () => "contact_1"),
  invoicedPartyContactRepair: () => async () => "contact_1",
}));

vi.mock("@/lib/club-time-zone-runtime", () => ({
  readClubTimeZoneOutsideRequest: vi.fn(async () => "Pacific/Auckland"),
}));

import { createXeroCreditNote } from "@/lib/xero-credit-notes";
import {
  REFUND_NOTE_PART_SETTLED_IN_XERO_REASON,
  REFUND_NOTE_RESOLVED_IN_XERO_REASON,
  REFUND_NOTE_SETTLED_IN_XERO_REASON,
  refundCreditNotePaymentIdempotencyKey,
  refundPaymentLinkWhere,
  settleRefundNoteFromXero,
} from "@/lib/xero-refund-note-settlement";
import {
  applyRefundNoteSettlementRepair,
  findUnsettledRefundNoteRows,
} from "@/lib/xero-refund-note-unsettled";
import { REFUND_UNSETTLED_NO_ACCOUNT_REASON } from "@/lib/xero-invoice-payments";
import { PARTIAL_REPAIR_CLAIM_LOST_MESSAGE, retryXeroSyncOperation } from "@/lib/xero-operation-retry";
import { XeroRefundCreditNoteInFlightError, XeroRefundCreditNoteUnansweredError, XeroRefundCreditNoteUnrecordedError } from "@/lib/xero-applied-credit-operation-serialization";
import { XERO_REFUND_NOTE_UNRECORDED_ERROR_CODE, XERO_WRITE_UNANSWERED_ERROR_CODE } from "@/lib/xero-operation-error-codes";
import { addUnsettledRefundCreditNoteFindings } from "@/lib/xero-booking-repair-findings";
import type { BookingXeroRepairAction, MutableFinding } from "@/lib/xero-booking-repair-types";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { RefundNoteNotRecordedError } from "@/lib/xero-refund-note-record";
import { enqueueXeroSyncOperationRetry, processQueuedXeroOperationRetries } from "@/lib/xero-operation-queue";

const PAYMENT_ID = "cmpayment0001xyz";
const NOTE_KEY_5000 = "payment:cmpayment0001xyz:refund-credit-note:5000:v2";

function seedPayment(source: PaymentSource = PaymentSource.STRIPE) {
  state.payment = {
    id: PAYMENT_ID,
    bookingId: "cmbooking0001xyz",
    source,
    xeroInvoiceId: "invoice_1",
    xeroRefundCreditNoteId: null,
    refundedAmountCents: 5000,
    booking: {
      id: "cmbooking0001xyz",
      memberId: "member_1",
      organisationId: null,
      checkIn: new Date("2026-08-16T00:00:00.000Z"),
      checkOut: new Date("2026-08-18T00:00:00.000Z"),
      member: { id: "member_1", firstName: "Ada", lastName: "Lovelace", email: "ada@example.test" },
      organisation: null,
      guests: [],
    },
  };
}

/** A row exactly as `enqueueXeroRefundCreditNoteOperation` writes it; `dispatch` claims it. */
function queueRefundNote(id: string, refundAmountCents: number, watermarkCents: number, refundMethod = "card") {
  state.operations.push({
    id,
    direction: "OUTBOUND",
    entityType: "CREDIT_NOTE",
    operationType: "CREATE",
    localModel: "Payment",
    localId: PAYMENT_ID,
    status: "PENDING",
    startedAt: null,
    replayable: true,
    manuallyResolvedAt: null,
    xeroObjectId: null,
    responsePayload: null,
    queueType: "REFUND_CREDIT_NOTE",
    idempotencyKey: `payment:${PAYMENT_ID}:refund-credit-note:${watermarkCents}:v2`,
    correlationKey: `payment:${PAYMENT_ID}:refund-credit-note:${watermarkCents}:v2`,
    createdAt: new Date(),
    requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents, watermarkCents, refundMethod },
  });
}

/** The outbox's own call for a queued row (`xero-operation-outbox.ts`, REFUND_CREDIT_NOTE). */
function dispatch(id: string) {
  const row = state.operations.find((operation) => operation.id === id)!;
  // The worker's claim (`claimQueuedOutboxOperation`): RUNNING, stamped now.
  row.status = "RUNNING";
  row.startedAt = new Date();
  const payload = row.requestPayload as {
    refundAmountCents: number;
    watermarkCents: number;
    refundMethod: "card" | "internet-banking";
    reviewTaskId?: string;
    paidAnotherWayTaskId?: string;
    creditsInvoiceId?: string;
  };
  // As the outbox's executor passes them (`xero-operation-outbox.ts`).
  return createXeroCreditNote(PAYMENT_ID, payload.refundAmountCents, {
    syncOperation: { id, startedAt: row.startedAt as Date },
    watermarkCents: payload.watermarkCents,
    refundMethod: payload.refundMethod,
    ...(payload.reviewTaskId ? { reviewTaskId: payload.reviewTaskId } : {}),
    ...(payload.paidAnotherWayTaskId ? { paidAnotherWayTaskId: payload.paidAnotherWayTaskId } : {}),
    ...(payload.creditsInvoiceId ? { creditsInvoiceId: payload.creditsInvoiceId } : {}),
  });
}

/** Queue and dispatch a refund, and let the process die between the two persists. */
async function firstAttemptDies(crash: "at-settlement" | "at-completion", refundMethod = "card") {
  queueRefundNote("op_crashed", 5000, 5000, refundMethod);
  state.crash = crash;
  await expect(dispatch("op_crashed")).rejects.toBe(CRASH);
  // The builder's catch writes FAILED, the same end state as a real process
  // death followed by the stale-RUNNING reset (which writes FAILED, not PENDING).
  const row = state.operations.find((operation) => operation.id === "op_crashed")!;
  expect(row.status).toBe("FAILED");
  expect(row.xeroObjectId).toBe("cn_1");
  return row;
}

/** Days later: Xero remembers neither the note's key nor the payment's. */
function xeroForgetsKeys() {
  state.xero.noteKeys.clear();
  state.xero.paymentKeys.clear();
}

function retry(id = "op_crashed") {
  return retryXeroSyncOperation(id, CLUB_FORMAT_TEST);
}

function row(id = "op_crashed") {
  return state.operations.find((operation) => operation.id === id)!;
}

function expectNoSucceededRowWithNeither() {
  for (const operation of state.operations) {
    if (operation.status !== "SUCCEEDED") continue;
    const response = operation.responsePayload as Row;
    expect(
      Boolean(response?.refundPayment) || response?.refundPaymentSkipped === true || response?.coveredByExistingNote === true,
      `row ${operation.id} is SUCCEEDED with neither a payment, the skip flag, nor a covering note`,
    ).toBe(true);
  }
}

beforeEach(() => {
  state.links = [];
  state.operations = [];
  state.eligibleCents = 5000;
  state.closes = {};
  state.closeCovers = {};
  state.beforeEligibleRead = null;
  state.afterEligibleRead = null;
  state.resolved = { coveredCents: 0, correlationKeys: [], operationIds: [], unreadableOperationIds: [], countedRows: [] };
  state.realResolved = false;
  state.onFailedPayment = null;
  state.onPayment = null;
  state.bankTransferAccount = "090";
  state.crash = null;
  state.recordFault = null;
  state.beforeRecord = null;
  state.xero.notes = new Map();
  state.xero.noteKeys = new Map();
  state.xero.paymentKeys = new Map();
  state.xero.replayPaymentKeys = true;
  state.xero.createPaymentsCalls = [];
  state.xero.failNextPayment = null;
  state.xero.failNextCreate = false;
  state.xero.loseNextCreateAnswer = false;
  state.xero.readBarrier = null;
  seedPayment();
});

describe("a refund note interrupted between the two persists (#3548)", () => {
  it("the retry leg settles that note days later: one note, one payment, the row completed on it", async () => {
    await firstAttemptDies("at-settlement");
    xeroForgetsKeys();

    await expect(retry()).resolves.toEqual({
      message: "Repaired Xero refund credit note follow-up actions.",
    });

    expect(state.xero.notes.size).toBe(1);
    expect(state.xero.createPaymentsCalls).toEqual([
      expect.objectContaining({ key: refundCreditNotePaymentIdempotencyKey(PAYMENT_ID, "cn_1"), account: "606", amount: 50, creditNoteId: "cn_1" }),
    ]);
    expect(row()).toMatchObject({ status: "SUCCEEDED", xeroObjectId: "cn_1" });
    expect(row().responsePayload).toMatchObject({
      allocationSkipped: true,
      refundPayment: { paymentID: "pay_1" },
      refundPaymentError: null,
      refundPaymentSkipped: false,
      refundMethod: "card",
      interruptedAttemptCompleted: true,
    });
    expect(state.links).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "REFUND_CREDIT_NOTE", xeroObjectId: "cn_1", metadata: expect.objectContaining({ amountCents: 5000, watermarkCents: 5000 }) }),
        expect.objectContaining({ role: "REFUND_PAYMENT", xeroObjectId: "pay_1", metadata: expect.objectContaining({ creditNoteId: "cn_1", amountCents: 5000 }) }),
      ]),
    );
    expectNoSucceededRowWithNeither();
  });

  it("a second refund landing between the crash and the retry gets its own note, and the retry settles the first", async () => {
    await firstAttemptDies("at-settlement");
    // $30 more is refunded; its row runs before anyone retries the $50.
    state.eligibleCents = 8000;
    queueRefundNote("op_second", 3000, 8000);
    await dispatch("op_second");
    xeroForgetsKeys();

    await retry();

    expect([...state.xero.notes.values()].map((note) => note.total).sort()).toEqual([30, 50]);
    for (const note of state.xero.notes.values()) expect(note.payments).toHaveLength(1);
    expect(state.xero.createPaymentsCalls).toHaveLength(2);
    expect(row()).toMatchObject({ status: "SUCCEEDED", xeroObjectId: "cn_1" });
    expect(row().responsePayload).toMatchObject({ interruptedAttemptCompleted: true });
    expect(row("op_second")).toMatchObject({ status: "SUCCEEDED", xeroObjectId: "cn_2" });
    expectNoSucceededRowWithNeither();
  });

  it("a replayed enqueue of the crashed refund, run before the retry, is covered by the recorded note", async () => {
    await firstAttemptDies("at-settlement");
    // A webhook replay enqueues the same $50 again: the FAILED row is not
    // PENDING or RUNNING, so the enqueue's dedupe does not absorb it.
    queueRefundNote("op_replayed", 5000, 5000);
    xeroForgetsKeys();

    await dispatch("op_replayed");
    await retry();

    expect(state.xero.notes.size).toBe(1);
    expect(state.xero.notes.get("cn_1")!.payments).toHaveLength(1);
    expect(row("op_replayed").responsePayload).toMatchObject({ coveredByExistingNote: true });
    expect(row()).toMatchObject({ status: "SUCCEEDED" });
  });

  it("links the first attempt's payment at the amount it paid, not the amount the row asked for", async () => {
    state.eligibleCents = 3000; // $50 asked, only $30 of cash evidence uncovered
    queueRefundNote("op_capped", 5000, 5000);

    await dispatch("op_capped");

    expect(state.xero.createPaymentsCalls).toEqual([expect.objectContaining({ amount: 30 })]);
    expect(state.links).toEqual(
      expect.arrayContaining([expect.objectContaining({ role: "REFUND_PAYMENT", metadata: expect.objectContaining({ amountCents: 3000 }) })]),
    );
  });

  it("dates the healed payment on the note's own day, read back from Xero", async () => {
    await firstAttemptDies("at-settlement");
    state.xero.notes.get("cn_1")!.date = "2026-06-20";

    await retry();

    expect(state.xero.createPaymentsCalls[0]!.date).toBe("2026-06-20");
  });

  it("records the skip, and no payment, when the settlement says none is due", async () => {
    seedPayment(PaymentSource.INTERNET_BANKING);
    state.bankTransferAccount = null;
    await firstAttemptDies("at-settlement", "internet-banking");

    await retry();

    expect(state.xero.createPaymentsCalls).toEqual([]);
    expect(row()).toMatchObject({ status: "SUCCEEDED" });
    expect(row().responsePayload).toMatchObject({
      refundPayment: null,
      refundPaymentSkipped: true,
      refundPaymentSkipReason: REFUND_UNSETTLED_NO_ACCOUNT_REASON,
    });
  });

  it("never pays twice when the first attempt's payment reached Xero and only its completion was lost", async () => {
    await firstAttemptDies("at-completion");
    expect(state.xero.notes.get("cn_1")!.status).toBe("PAID");
    xeroForgetsKeys();

    await retry();

    expect(state.xero.createPaymentsCalls).toHaveLength(1);
    expect(state.xero.notes.get("cn_1")!.payments).toHaveLength(1);
    expect(row()).toMatchObject({ status: "SUCCEEDED" });
    expect(row().responsePayload).toMatchObject({ refundPayment: { paymentID: "pay_1" }, refundPaymentSkipped: false });
    expect(state.links).toEqual(
      expect.arrayContaining([expect.objectContaining({ role: "REFUND_PAYMENT", xeroObjectId: "pay_1", metadata: expect.objectContaining({ amountCents: 5000 }) })]),
    );
  });

  it("MUTATION (#4279): a repair whose payment went to Xero and whose completion then failed still records the payment's manifest; the replay pays nothing more", async () => {
    const { recordRefundNotePaymentManifest } = await import("@/lib/member-money/doors");
    vi.mocked(recordRefundNotePaymentManifest).mockClear();
    await firstAttemptDies("at-settlement");
    // As a completion that could not get the Payment row in time throws after the payment was sent.
    state.crash = "at-completion";
    await expect(retry()).rejects.toBe(CRASH);
    expect(state.xero.createPaymentsCalls).toHaveLength(1);
    expect(recordRefundNotePaymentManifest).toHaveBeenCalledTimes(1);
    expect(recordRefundNotePaymentManifest).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: PAYMENT_ID, creditNoteId: "cn_1", operationId: "op_crashed", sent: expect.objectContaining({ xeroPaymentId: "pay_1", amountCents: 5000 }) }),
    );

    // The replay reads the payment back as already settled: no second payment, and no second manifest to write.
    await retry();
    expect(state.xero.createPaymentsCalls).toHaveLength(1);
    expect(recordRefundNotePaymentManifest).toHaveBeenCalledTimes(1);
    expect(row()).toMatchObject({ status: "SUCCEEDED" });
  });

  it("a payment committed in Xero whose response was lost ends PARTIAL, and the repair leg records it rather than paying again", async () => {
    queueRefundNote("op_crashed", 5000, 5000);
    state.xero.failNextPayment = "after-commit";
    await dispatch("op_crashed");
    expect(row()).toMatchObject({ status: "PARTIAL", xeroObjectId: "cn_1" });
    xeroForgetsKeys();

    await retry();

    expect(state.xero.notes.get("cn_1")!.payments).toHaveLength(1);
    expect(row()).toMatchObject({ status: "SUCCEEDED" });
    expect(row().responsePayload).toMatchObject({ refundPayment: { paymentID: "pay_1" }, refundPaymentError: null });
  });

  it("a payment that fails on the retry ends PARTIAL under the one note key, and the next repair records it", async () => {
    await firstAttemptDies("at-settlement");
    state.xero.failNextPayment = "before-commit";

    await expect(retry()).rejects.toThrow("Xero 503");
    expect(row()).toMatchObject({ status: "PARTIAL", xeroObjectId: "cn_1" });
    expect(row().responsePayload).toMatchObject({ refundPayment: null, refundPaymentSkipped: false });

    await retry();

    const key = refundCreditNotePaymentIdempotencyKey(PAYMENT_ID, "cn_1");
    expect(key).toBe("payment:cmpayment0001xyz:refund-payment:cn_1:v2");
    expect(state.xero.createPaymentsCalls.map((call) => call.key)).toEqual([key, key]);
    expect(row()).toMatchObject({ status: "SUCCEEDED" });
    expect(state.xero.notes.get("cn_1")!.payments).toHaveLength(1);
  });

  it("two simultaneous retries of the row leave one payment and a completed row", async () => {
    await firstAttemptDies("at-settlement");
    xeroForgetsKeys();
    state.xero.replayPaymentKeys = false; // Xero dedups neither

    const results = await Promise.allSettled([retry(), retry()]);

    // #4256: the retry claims the row first, so the second is refused before Xero.
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(state.xero.createPaymentsCalls).toHaveLength(1);
    expect(state.xero.notes.get("cn_1")!.payments).toHaveLength(1);
    expect(row()).toMatchObject({ status: "SUCCEEDED" });
    expect(row().responsePayload).toMatchObject({ refundPayment: { paymentID: "pay_1" } });
  });

  it("never pays a note an officer allocated by hand in Xero", async () => {
    await firstAttemptDies("at-settlement");
    state.xero.notes.get("cn_1")!.remainingCredit = 0;

    await retry();

    expect(state.xero.createPaymentsCalls).toEqual([]);
    expect(row().responsePayload).toMatchObject({
      refundPayment: null,
      refundPaymentSkipped: true,
      refundPaymentSkipReason: REFUND_NOTE_SETTLED_IN_XERO_REASON,
    });
  });

  it("records every payment of a note part-paid by hand, at the amount paid, and the remainder, never PARTIAL", async () => {
    await firstAttemptDies("at-settlement");
    const note = state.xero.notes.get("cn_1")!;
    note.payments.push({ paymentID: "pay_hand", amount: 20, status: "AUTHORISED" });
    note.remainingCredit = 30;

    await retry();

    expect(state.xero.createPaymentsCalls).toEqual([]);
    expect(row()).toMatchObject({ status: "SUCCEEDED" });
    expect(row().responsePayload).toMatchObject({
      refundPaymentSkipped: true,
      refundPaymentSkipReason: REFUND_NOTE_PART_SETTLED_IN_XERO_REASON,
      refundPaymentRemainingCents: 3000,
    });
    expect(state.links).toEqual(
      expect.arrayContaining([expect.objectContaining({ role: "REFUND_PAYMENT", xeroObjectId: "pay_hand", metadata: expect.objectContaining({ amountCents: 2000 }) })]),
    );
    expect(await findUnsettledRefundNoteRows()).toEqual([
      expect.objectContaining({ creditNoteId: "cn_1", kind: "part-settled", remainingCents: 3000 }),
    ]);
  });

  it("still pays when an officer resolved a DIFFERENT refund note on this payment by hand (INV-INT-025 is amount-based)", async () => {
    await firstAttemptDies("at-settlement");
    state.resolved = { coveredCents: 2000, correlationKeys: ["payment:cmpayment0001xyz:refund-credit-note:2000:v2"], operationIds: ["op_other"], unreadableOperationIds: [], countedRows: [] };

    await retry();

    expect(state.xero.createPaymentsCalls).toHaveLength(1);
    expect(row().responsePayload).toMatchObject({ refundPayment: { paymentID: "pay_1" } });
  });

  it("leaves unpaid a note whose own operation an officer resolved by hand in Xero", async () => {
    await firstAttemptDies("at-settlement");
    state.resolved = { coveredCents: 5000, correlationKeys: [NOTE_KEY_5000], operationIds: ["op_sibling"], unreadableOperationIds: [], countedRows: [] };

    await retry();

    expect(state.xero.createPaymentsCalls).toEqual([]);
    expect(row().responsePayload).toMatchObject({
      refundPaymentSkipped: true,
      refundPaymentSkipReason: REFUND_NOTE_RESOLVED_IN_XERO_REASON,
    });
  });

  it("refuses loudly, and pays nothing, when a resolved note on the payment has no readable amount", async () => {
    await firstAttemptDies("at-settlement");
    state.resolved = { coveredCents: 0, correlationKeys: [], operationIds: [], unreadableOperationIds: ["op_unreadable"], countedRows: [] };

    await expect(retry()).rejects.toThrow(/no readable amount/);
    expect(state.xero.createPaymentsCalls).toEqual([]);
    expect(row().status).toBe("FAILED");
  });

  it("fails visibly, and pays nothing, when the note was voided in Xero", async () => {
    await firstAttemptDies("at-settlement");
    state.xero.notes.get("cn_1")!.status = "VOIDED";

    await expect(retry()).rejects.toThrow(/VOIDED in Xero/);
    expect(state.xero.createPaymentsCalls).toEqual([]);
    expect(row().status).toBe("FAILED");
  });

  it("a replay the recorded note covers closes as covered by it, and pays nothing", async () => {
    queueRefundNote("op_first", 5000, 5000);
    await dispatch("op_first");
    queueRefundNote("op_replay", 5000, 5000);

    await dispatch("op_replay");

    expect(state.xero.notes.size).toBe(1);
    expect(state.xero.createPaymentsCalls).toHaveLength(1);
    expect(row("op_replay")).toMatchObject({ status: "SUCCEEDED", xeroObjectId: "cn_1" });
    expect(row("op_replay").responsePayload).toEqual({ existingCreditNoteId: "cn_1", coveredByExistingNote: true });
    expectNoSucceededRowWithNeither();
  });

  it("MUTATION (#4256 F4): a retry's settlement whose claim an operator took back mid-payment writes nothing over it", async () => {
    await firstAttemptDies("at-settlement");
    // An operator's Mark failed lands while the payment is in flight: the row
    // is no longer this retry's RUNNING claim.
    state.onPayment = () => {
      Object.assign(row(), { status: "FAILED", lastErrorMessage: "marked failed by an operator" });
    };

    await expect(retry()).resolves.toEqual({
      message: PARTIAL_REPAIR_CLAIM_LOST_MESSAGE,
    });

    expect(state.xero.notes.get("cn_1")!.payments).toHaveLength(1);
    expect(row()).toMatchObject({ status: "FAILED", lastErrorMessage: "marked failed by an operator" });
  });

  it("the loser of two retries whose payment call fails never writes PARTIAL over the winner's SUCCEEDED (round 3 R2-6)", async () => {
    await firstAttemptDies("at-settlement");
    state.xero.failNextPayment = "before-commit";
    // While the loser's call is failing, the winner completes the row; its own
    // payment is still in flight, so the loser's re-read sees the note unpaid.
    state.onFailedPayment = () => {
      Object.assign(row(), { status: "SUCCEEDED", responsePayload: { refundPayment: { paymentID: "pay_winner" }, refundPaymentSkipped: false } });
    };

    await expect(retry()).rejects.toThrow("Xero 503");

    expect(row()).toMatchObject({ status: "SUCCEEDED", responsePayload: { refundPayment: { paymentID: "pay_winner" } } });
  });

  it.each([
    ["crashed after the note was recorded", "crash"],
    ["completed PARTIAL", "partial"],
  ])("a note %s and resolved by hand counts once, so a later refund still gets its own note (round 3 R2-2)", async (_label, how) => {
    if (how === "crash") {
      await firstAttemptDies("at-settlement");
    } else {
      queueRefundNote("op_crashed", 5000, 5000);
      state.xero.failNextPayment = "before-commit";
      await dispatch("op_crashed");
      expect(row()).toMatchObject({ status: "PARTIAL", xeroObjectId: "cn_1" });
    }
    row().manuallyResolvedAt = new Date("2026-07-01T00:00:00.000Z");
    state.realResolved = true;
    // A genuine $30 refund on the same payment, later.
    state.eligibleCents = 8000;
    queueRefundNote("op_later", 3000, 8000);

    await dispatch("op_later");

    expect(state.xero.notes.size).toBe(2);
    expect(state.xero.notes.get("cn_2")!.total).toBe(30);
    expect(row("op_later")).toMatchObject({ status: "SUCCEEDED", xeroObjectId: "cn_2" });
  });

  it("the builder never mints over its own row's recorded note (defence; no live path re-dispatches such a row)", async () => {
    await firstAttemptDies("at-settlement");
    // Coverage alone would read the delta as covered and close the row bare;
    // the row's own note is what says it still owes its payment.
    row().status = "RUNNING";
    xeroForgetsKeys();

    await dispatch("op_crashed");

    expect(state.xero.notes.size).toBe(1);
    expect(row()).toMatchObject({ status: "SUCCEEDED" });
    expect(row().responsePayload).toMatchObject({ refundPayment: { paymentID: "pay_1" }, interruptedAttemptCompleted: true });
  });

  it("MUTATION (#4680): a caller's beforePayment answering false, asked after the note read, pays nothing and says it stood down; true pays once", async () => {
    await firstAttemptDies("at-settlement");
    const settle = (beforePayment: () => Promise<boolean>) => settleRefundNoteFromXero({
      paymentId: PAYMENT_ID, creditNoteId: "cn_1", creationKeys: [NOTE_KEY_5000], refundMethod: "card", refundMethodRecorded: true,
      fallbackPaymentDate: async () => "2026-07-01", beforePayment,
    });
    const refused = vi.fn(async () => false);
    await expect(settle(refused)).resolves.toMatchObject({ stoodDown: true, outcome: { refundPaymentResponseBody: null, refundPaymentErr: null } });
    expect(refused).toHaveBeenCalledOnce();
    expect(state.xero.createPaymentsCalls).toEqual([]);

    await expect(settle(async () => true)).resolves.not.toHaveProperty("stoodDown");
    expect(state.xero.createPaymentsCalls).toEqual([expect.objectContaining({ creditNoteId: "cn_1", amount: 50 })]);
  });
});

describe("#4656: a note Xero made whose record could not get its locks is never reported as a success", () => {
  it("MUTATION: the outbox's create throws RefundNoteNotRecordedError and leaves its row RUNNING - never FAILED, settled or completed", async () => {
    queueRefundNote("op_1", 5000, 5000);
    state.recordFault = "lose-wait";

    const error = await dispatch("op_1").then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(RefundNoteNotRecordedError);
    expect(error).toMatchObject({ outcome: "record-wait-lost", note: { operationId: "op_1", creditNoteId: "cn_1" } });
    expect(row("op_1")).toMatchObject({ status: "RUNNING", xeroObjectId: null });
    expect(state.xero.notes.size).toBe(1);
    expect(state.xero.createPaymentsCalls).toEqual([]);
    expect(state.links).toEqual([]);
    expect(state.payment!.xeroRefundCreditNoteId).toBeNull();
  });

  it("MUTATION (S2): a retry's inline row whose record loses its wait throws to the queue, its row left RUNNING, nothing settled", async () => {
    queueRefundNote("op_1", 5000, 5000);
    state.xero.failNextCreate = true;
    await expect(dispatch("op_1")).rejects.toThrow();
    expect(row("op_1").status).toBe("FAILED");

    state.recordFault = "lose-wait";
    const error = await retry("op_1").then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(RefundNoteNotRecordedError);
    const inline = state.operations.find((operation) => operation.id !== "op_1")!;
    expect((error as RefundNoteNotRecordedError).note.operationId).toBe(inline.id);
    expect(inline).toMatchObject({ status: "RUNNING", xeroObjectId: null });
    expect(state.xero.createPaymentsCalls).toEqual([]);
    expect(state.links).toEqual([]);
  });

  it("MUTATION (nit 6): a record that committed though it answered P2028 is this run's own - it settles and completes the row", async () => {
    queueRefundNote("op_1", 5000, 5000);
    state.recordFault = "commit-then-error";

    await expect(dispatch("op_1")).resolves.toBe("cn_1");
    expect(row("op_1")).toMatchObject({ status: "SUCCEEDED", xeroObjectId: "cn_1" });
    expect(row("op_1").responsePayload).toMatchObject({ refundPayment: { paymentID: "pay_1" } });
    expect(state.xero.createPaymentsCalls).toHaveLength(1);
    expectNoSucceededRowWithNeither();
  });
});

describe("#4656 re-lens F1: a resolve that recorded this very note is nothing to do, never \"not recorded\"", () => {
  /** Mark failed, then "Resolve by hand" recording `creditNoteId` on the RUNNING create row, as the officer does (#4421). */
  function resolveRunningCreateWith(creditNoteId: string) {
    return () => {
      const running = state.operations.find((operation) => operation.operationType === "CREATE" && operation.status === "RUNNING")!;
      Object.assign(running, {
        status: "FAILED",
        manuallyResolvedAt: new Date(),
        xeroObjectType: "CREDIT_NOTE",
        xeroObjectId: creditNoteId,
        xeroObjectNumber: "CN-1",
      });
    };
  }

  it("MUTATION: the outbox's create, answered with the note the resolve recorded, throws resolved-with-this-note - no settlement, nothing written over the officer's row", async () => {
    queueRefundNote("op_1", 5000, 5000);
    state.beforeRecord = resolveRunningCreateWith("cn_1");

    const error = await dispatch("op_1").then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(RefundNoteNotRecordedError);
    expect(error).toMatchObject({ outcome: "resolved-with-this-note", note: { operationId: "op_1", creditNoteId: "cn_1" } });
    expect((error as Error).message).toContain("already records. Nothing more to do.");
    expect((error as Error).message).not.toMatch(/not record|check it in Xero|Do not retry/);
    expect(row("op_1")).toMatchObject({ status: "FAILED", xeroObjectId: "cn_1" });
    expect(state.xero.createPaymentsCalls).toEqual([]);
  });

  it("MUTATION: the real queue closes the REQUEUE row CANCELLED naming the resolve's own note - never SUCCEEDED, never \"unrecorded\"", async () => {
    queueRefundNote("op_1", 5000, 5000);
    state.xero.failNextCreate = true;
    await expect(dispatch("op_1")).rejects.toThrow();
    expect(row("op_1").status).toBe("FAILED");

    const { queueOperationId } = await enqueueXeroSyncOperationRetry("op_1");
    state.beforeRecord = resolveRunningCreateWith("cn_1");
    await expect(processQueuedXeroOperationRetries({ limit: 5 }, CLUB_FORMAT_TEST)).resolves.toMatchObject({ succeeded: 0, failed: 0, skipped: 1 });

    const inline = state.operations.find((operation) => operation.operationType === "CREATE" && operation.id !== "op_1")!;
    expect(row(queueOperationId)).toMatchObject({ status: "CANCELLED" });
    const payload = row(queueOperationId).responsePayload as Row;
    expect(payload).toMatchObject({
      originalOperationId: "op_1",
      retriedOperationId: inline.id,
      skipped: "resolved-in-xero-after-run",
      outcome: "resolved-with-this-note",
      resolvedWithCreditNoteId: "cn_1",
      note: "The retry ran and Xero answered with the note this operation already records. Nothing to do.",
    });
    expect(payload).not.toHaveProperty("unrecordedCreditNoteId");
    expect(String(payload.reason)).not.toMatch(/not record|check it in Xero/);
    expect(inline).toMatchObject({ status: "FAILED", xeroObjectId: "cn_1" });
    expect(state.xero.createPaymentsCalls).toEqual([]);
  });
});

describe("#3880: one refund note in flight per payment, from coverage read to record", () => {
  /** Two $10 bank-transfer hand-backs on one payment, each its own queued row. */
  function twoHandBacks() {
    seedPayment(PaymentSource.INTERNET_BANKING);
    state.eligibleCents = 2000;
    queueRefundNote("op_a", 1000, 1000, "internet-banking");
    queueRefundNote("op_b", 1000, 1000, "internet-banking");
    for (const [id, task] of [["op_a", "task_a"], ["op_b", "task_b"]] as const) {
      row(id).requestPayload = { ...(row(id).requestPayload as Row), reviewTaskId: task };
    }
  }
  const claimedAgo = (id: string, minutes: number) => {
    row(id).status = "RUNNING";
    row(id).startedAt = new Date(Date.now() - minutes * 60_000);
  };

  it("MUTATION: a hand-back claimed while its sibling is mid-raise waits - no Xero call - then sizes past the sibling's note: two $10 notes for the $20", async () => {
    twoHandBacks();
    claimedAgo("op_a", 0);

    const waited = await dispatch("op_b").then(() => null, (error: unknown) => error);
    expect(waited).toBeInstanceOf(XeroRefundCreditNoteInFlightError);
    expect((waited as Error).message).toContain("op_a");
    expect(state.xero.notes.size).toBe(0);
    // The outbox returns it to PENDING (`isXeroAppliedCreditOperationBusyError`).
    row("op_b").status = "PENDING";

    await dispatch("op_a");
    await dispatch("op_b");

    expect([...state.xero.notes.values()].map((note) => note.total)).toEqual([10, 10]);
    expect(coveredCents()).toBe(2000);
    expect(row("op_a")).toMatchObject({ status: "SUCCEEDED", xeroObjectId: "cn_1" });
    expect(row("op_b")).toMatchObject({ status: "SUCCEEDED", xeroObjectId: "cn_2" });
  });

  it("MUTATION (ALP-1198): a sibling whose note Xero never answered for holds the next with no Xero call, until an officer resolves it", async () => {
    twoHandBacks();
    Object.assign(row("op_a"), { status: "FAILED", lastErrorCode: XERO_WRITE_UNANSWERED_ERROR_CODE, completedAt: new Date() });

    const waited = await dispatch("op_b").then(() => null, (error: unknown) => error);
    expect(waited).toBeInstanceOf(XeroRefundCreditNoteUnansweredError);
    expect((waited as Error).message).toContain("op_a");
    expect(state.xero.notes.size).toBe(0);

    row("op_a").manuallyResolvedAt = new Date();
    row("op_b").status = "PENDING";
    await dispatch("op_b");
    expect(state.xero.notes.size).toBe(1);
  });

  // #4688 (`INV-INT-035`): the note Xero made for op_a whose record lost its wait is in no coverage read.
  it.each([
    ["still RUNNING, past the stale threshold", "RUNNING"],
    ["FAILED by Mark failed, keeping its code", "FAILED"],
  ])("MUTATION (#4688): a sibling whose note is unrecorded - %s - holds every later note back with no Xero call, until its resolve", async (_label, status) => {
    twoHandBacks();
    claimedAgo("op_a", 20);
    Object.assign(row("op_a"), { status, lastErrorCode: XERO_REFUND_NOTE_UNRECORDED_ERROR_CODE });

    const waited = await dispatch("op_b").then(() => null, (error: unknown) => error);
    expect(waited).toBeInstanceOf(XeroRefundCreditNoteUnrecordedError);
    expect((waited as Error).message).toContain("op_a");
    expect(state.xero.notes.size).toBe(0);

    // The officer's Resolve by hand sets the mark (here a plain one, recording the row's amount): the fence lifts.
    row("op_b").status = "PENDING";
    row("op_a").manuallyResolvedAt = new Date();
    await dispatch("op_b");
    expect(state.xero.notes.size).toBe(1);
  });

  it("MUTATION: a review's note on a bank-transfer payment is one of several: its link says so, and it is never written as the payment's one note", async () => {
    twoHandBacks();

    await dispatch("op_a");
    await dispatch("op_b");

    expect(state.links.filter((link) => link.role === "REFUND_CREDIT_NOTE").map((link) => (link.metadata as Row).perDelta)).toEqual([true, true]);
    expect(state.payment!.xeroRefundCreditNoteId).toBeNull();
    // Its payload carries the task, so a retry of the row marks its note alike.
    expect((row("op_a").requestPayload as Row).reviewTaskId).toBe("task_a");
  });

  // #3924 round 7 (C8, M5; `INV-PAY-122`): a paid-another-way close's note.
  it("MUTATION: a paid-another-way close's note is one of several on a bank-transfer payment, credits the invoice it names, and keeps its close on the row", async () => {
    seedPayment(PaymentSource.INTERNET_BANKING);
    state.eligibleCents = 1000;
    state.closes = { close_1: 1000 };
    queueRefundNote("op_a", 1000, 1000, "internet-banking");
    row("op_a").requestPayload = {
      ...(row("op_a").requestPayload as Row),
      paidAnotherWayTaskId: "close_1",
      creditsInvoiceId: "inv_receipt",
    };

    await dispatch("op_a");

    expect(state.links.filter((link) => link.role === "REFUND_CREDIT_NOTE").map((link) => (link.metadata as Row).perDelta)).toEqual([true]);
    expect(state.payment!.xeroRefundCreditNoteId).toBeNull();
    const executed = row("op_a").requestPayload as Row;
    expect((executed.allocation as Row).invoiceId).toBe("inv_receipt");
    expect(executed).toMatchObject({ paidAnotherWayTaskId: "close_1", creditsInvoiceId: "inv_receipt" });
    expect(executed).not.toHaveProperty("paymentIntentId");
  });

  // #3924 round 8 (money review, `INV-PAY-122`): a close's note is sized by its
  // record and answered only by its own notes.
  describe("round 8: a paid-another-way close's note, sized by its record", () => {
    function queueClose(id: string, closeId: string, cents: number, watermarkCents: number) {
      queueRefundNote(id, cents, watermarkCents, "internet-banking");
      row(id).requestPayload = { ...(row(id).requestPayload as Row), paidAnotherWayTaskId: closeId };
    }

    it("MUTATION: earlier notes covering every cent the payment-wide gap sees never shrink or drop it, and it is never closed against their link", async () => {
      seedPayment(PaymentSource.INTERNET_BANKING);
      // An earlier hand-back's note covers 5000, and the gap reads nothing uncovered.
      upsertLink({ localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_hand_back", role: "REFUND_CREDIT_NOTE", metadata: { amountCents: 5000, watermarkCents: 99_999 } });
      state.eligibleCents = 5000;
      state.closes = { close_1: 2500 };
      queueClose("op_close", "close_1", 2500, 7500);

      await dispatch("op_close");

      const minted = [...state.xero.notes.values()];
      expect(minted.map((note) => note.total)).toEqual([25]);
      expect(row("op_close")).toMatchObject({ status: "SUCCEEDED", xeroObjectId: minted[0]!.creditNoteID });
      expect(row("op_close").xeroObjectId).not.toBe("cn_hand_back");
    });

    // #4104 (delta review ML1): a close a card refund note already in Xero
    // partly answers queues its note for the rest only; executed, it is never
    // grown back to the close's whole share.
    it("MUTATION: never bills more than its row asked for", async () => {
      seedPayment(PaymentSource.INTERNET_BANKING);
      state.closes = { close_1: 2500 };
      queueClose("op_close", "close_1", 1000, 1000);

      await dispatch("op_close");

      expect([...state.xero.notes.values()].map((note) => note.total)).toEqual([10]);
    });

    it("MUTATION: once its own note covers it, a second row for it raises nothing and borrows no other note", async () => {
      seedPayment(PaymentSource.INTERNET_BANKING);
      state.closes = { close_1: 2500 };
      queueClose("op_first", "close_1", 2500, 2500);
      await dispatch("op_first");
      queueClose("op_second", "close_1", 2500, 5000);

      await dispatch("op_second");

      expect(state.xero.notes.size).toBe(1);
      expect(row("op_second")).toMatchObject({ status: "SUCCEEDED", xeroObjectId: null });
      expect(row("op_second").responsePayload).toMatchObject({ skippedNothingUncovered: true, closeCoveredCents: 2500 });
    });

    // #4104 delta review (A-F2): a card note queued before its refund failed
  // later, run after a close paid the member back another way, bills nothing
  // for the close's bank cash - only the close's own note answers it.
  it("MUTATION (A-F2): a card note still queued when its refund failed later bills nothing for a close's cash, whichever runs first", async () => {
    seedPayment();
    // The failed refund no longer counts; the close's 2500 does.
    state.eligibleCents = 2500;
    state.closes = { close_1: 2500 };
    queueRefundNote("op_card", 2500, 2500);
    queueClose("op_close", "close_1", 2500, 2500);

    await dispatch("op_card");
    expect(row("op_card").responsePayload).toMatchObject({ skippedNothingUncovered: true, paidAnotherWayUncoveredCents: 2500 });
    await dispatch("op_close");

    expect([...state.xero.notes.values()].map((note) => note.total)).toEqual([25]);
  });

  // #4104 delta review 2 (F1): a close that commits while a card note is being
  // sized must not be read on one side only: its cash counted as eligible but
  // not subtracted would bill the close's bank cash on the card note too.
  it("MUTATION (#4104 F1): a close committing mid-sizing is read on both sides, so the card note bills none of it", async () => {
    seedPayment();
    // The failed refund no longer counts and no close exists yet.
    state.eligibleCents = 0;
    state.closes = {};
    queueRefundNote("op_card", 2500, 2500);
    state.beforeEligibleRead = () => {
      state.closes = { close_1: 2500 };
      state.eligibleCents = 2500;
    };

    await dispatch("op_card");

    expect(row("op_card").responsePayload).toMatchObject({ skippedNothingUncovered: true, paidAnotherWayUncoveredCents: 2500 });
    expect(state.xero.notes.size).toBe(0);
  });

  it("MUTATION (#4104 F1): a close committing just after the cash read does not short a later card refund's note", async () => {
    seedPayment();
    // A later card refund of 3000 counts; the close's 2500 lands mid-sizing.
    state.eligibleCents = 3000;
    state.closes = {};
    queueRefundNote("op_later", 3000, 3000);
    state.afterEligibleRead = () => {
      state.closes = { close_1: 2500 };
      state.eligibleCents = 5500;
    };

    await dispatch("op_later");

    expect([...state.xero.notes.values()].map((note) => note.total)).toEqual([30]);
  });

  // #4104 delta review (A-F1): a close a card note in Xero partly answers keeps
  // that cover on its record, so a later card refund's note is asked in full.
  it("MUTATION (A-F1): after a close its card note partly answers, a later card refund's note is billed in full", async () => {
    seedPayment();
    // The close's 2500 and a later card refund of 3000 count; Xero holds the
    // failed refund's card note (1000) and the close's own note (1500).
    state.eligibleCents = 5500;
    state.closes = { close_1: 2500 };
    state.closeCovers = { close_1: 1000 };
    upsertLink({ localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_failed_card", role: "REFUND_CREDIT_NOTE", metadata: { amountCents: 1000, watermarkCents: 1000 } });
    queueClose("op_close", "close_1", 1500, 2500);
    await dispatch("op_close");
    expect([...state.xero.notes.values()].map((note) => note.total)).toEqual([15]);

    queueRefundNote("op_later", 3000, 5500);
    await dispatch("op_later");

    expect([...state.xero.notes.values()].map((note) => note.total)).toEqual([15, 30]);
  });

  // #3924 round 9: the Xero key is the close's and its own coverage, never
    // the payment-wide watermark another refund's note can move.
    it("MUTATION: round 9: a close's note Xero raised but whose answer was lost is answered by Xero with the same note on retry, though another note landed meanwhile", async () => {
      seedPayment(PaymentSource.INTERNET_BANKING);
      state.closes = { close_1: 2500 };
      queueClose("op_close", "close_1", 2500, 2500);
      state.xero.loseNextCreateAnswer = true;
      await expect(dispatch("op_close")).rejects.toThrow(/socket hang up/);
      expect(row("op_close")).toMatchObject({ status: "FAILED", xeroObjectId: null });
      expect(state.xero.notes.size).toBe(1);
      const [firstKey] = [...state.xero.noteKeys.keys()];
      expect(firstKey).toBe(`payment:${PAYMENT_ID}:refund-credit-note:paid-another-way:close_1:0:v3`);

      // Another refund's note lands on the payment before the retry.
      upsertLink({ localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_other", role: "REFUND_CREDIT_NOTE", active: true, metadata: { amountCents: 3000, watermarkCents: 3000 } });
      row("op_close").status = "PENDING";
      await dispatch("op_close");

      expect(state.xero.notes.size).toBe(1);
      expect(row("op_close")).toMatchObject({ status: "SUCCEEDED", xeroObjectId: [...state.xero.notes.keys()][0] });
    });
  });

  it("MUTATION: a sibling RUNNING past the stale threshold is a dead worker and does not hold the payment", async () => {
    twoHandBacks();
    claimedAgo("op_a", 16);

    await dispatch("op_b");

    expect(row("op_b")).toMatchObject({ status: "SUCCEEDED", xeroObjectId: "cn_1" });
  });

  it("an operator's retry of a refund note on the payment, running, holds it too; an account-credit note does not", async () => {
    twoHandBacks();
    state.operations.push(
      { id: "op_requeue", direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "REQUEUE", localModel: "Payment", localId: PAYMENT_ID, status: "RUNNING", startedAt: new Date(), queueType: null },
      { id: "op_account", direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: PAYMENT_ID, status: "RUNNING", startedAt: new Date(), queueType: "ACCOUNT_CREDIT_NOTE" },
    );

    await expect(dispatch("op_b")).rejects.toThrow("op_requeue");
    row("op_requeue").status = "SUCCEEDED";
    row("op_b").status = "PENDING";

    await dispatch("op_b");
    expect(row("op_b")).toMatchObject({ status: "SUCCEEDED", xeroObjectId: "cn_1" });
  });
});

describe("#3880 F1/F2: a per-refund note is never the payment's canonical one, and its retries stay per-refund", () => {
  /** A bank payment whose cancellation hand-back note H ($50) is its canonical note. */
  function bankPaymentWithCancellationNote() {
    seedPayment(PaymentSource.INTERNET_BANKING);
    state.payment!.xeroRefundCreditNoteId = "cn_handback";
    state.links.push({
      localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_handback", role: "REFUND_CREDIT_NOTE",
      active: true, metadata: { amountCents: 5000, watermarkCents: 5000 },
    });
  }
  /** A review's $30 hand-back on the same payment, queued as the enqueue writes it. */
  function queueReviewHandBack(id = "op_review") {
    state.eligibleCents = 8000;
    queueRefundNote(id, 3000, 8000, "internet-banking");
    row(id).requestPayload = { ...(row(id).requestPayload as Row), reviewTaskId: "task_review" };
  }

  it("MUTATION (F1): the operator's repair of a per-refund note's failed refund payment leaves the payment's canonical note on the cancellation's", async () => {
    bankPaymentWithCancellationNote();
    queueReviewHandBack();
    state.xero.failNextPayment = "before-commit";
    await dispatch("op_review");
    expect(row("op_review")).toMatchObject({ status: "PARTIAL", xeroObjectId: "cn_1" });

    await retryXeroSyncOperation("op_review", CLUB_FORMAT_TEST);

    expect(row("op_review").status).toBe("SUCCEEDED");
    expect(state.payment!.xeroRefundCreditNoteId).toBe("cn_handback");
  });

  it("MUTATION (F1): a run covered by a per-refund note leaves the field alone", async () => {
    seedPayment(PaymentSource.INTERNET_BANKING);
    state.eligibleCents = 3000;
    state.links.push({
      localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_review", role: "REFUND_CREDIT_NOTE",
      active: true, metadata: { amountCents: 3000, watermarkCents: 3000, perDelta: true },
    });
    queueRefundNote("op_single", 3000, 3000, "internet-banking");

    await dispatch("op_single");

    expect(row("op_single")).toMatchObject({ status: "SUCCEEDED", xeroObjectId: "cn_review" });
    expect(state.payment!.xeroRefundCreditNoteId).toBeNull();
  });

  it("MUTATION (F1): a single-refund run never calls a per-refund note the field names its cover", async () => {
    seedPayment(PaymentSource.INTERNET_BANKING);
    state.payment!.xeroRefundCreditNoteId = "cn_review";
    state.links.push({
      localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_review", role: "REFUND_CREDIT_NOTE",
      active: true, metadata: { amountCents: 3000, perDelta: true },
    });

    await createXeroCreditNote(PAYMENT_ID, 5000, { refundMethod: "internet-banking" });

    expect([...state.xero.notes.values()].map((note) => note.total)).toEqual([50]);
  });

  /** The operator's retry ran inline, under a row of its own, and Xero refused it: that row. */
  async function failedInlineRetryRow() {
    state.xero.failNextCreate = true;
    await expect(
      createXeroCreditNote(PAYMENT_ID, 3000, { watermarkCents: 0, refundMethod: "internet-banking", reviewTaskId: "task_review", repairExistingLink: true }),
    ).rejects.toThrow("Xero 503 on create");
    const inline = state.operations.find((operation) => operation.queueType === undefined && operation.status === "FAILED")!;
    expect(inline).toBeDefined();
    return inline;
  }

  it("MUTATION (F2): a retry of the retry's own row is not 'covered' by the cancellation's note - it raises the review's own", async () => {
    bankPaymentWithCancellationNote();
    state.eligibleCents = 8000;
    const inline = await failedInlineRetryRow();
    expect(inline.requestPayload).toMatchObject({ watermarkCents: 8000, perDelta: true, reviewTaskId: "task_review" });

    await retryXeroSyncOperation(inline.id as string, CLUB_FORMAT_TEST);

    expect([...state.xero.notes.values()].map((note) => note.total)).toEqual([30]);
    expect(state.links.find((link) => link.xeroObjectId === "cn_1")?.metadata).toMatchObject({ amountCents: 3000, perDelta: true });
    expect(state.payment!.xeroRefundCreditNoteId).toBe("cn_handback");
    expect(coveredCents()).toBe(8000);
  });

  it("MUTATION (F2): with no note before it, the retried row raises a per-refund note, never the payment's one canonical (v1) note", async () => {
    seedPayment(PaymentSource.INTERNET_BANKING);
    state.eligibleCents = 3000;
    const inline = await failedInlineRetryRow();

    await retryXeroSyncOperation(inline.id as string, CLUB_FORMAT_TEST);

    expect([...state.xero.noteKeys.keys()]).toEqual([expect.stringMatching(/:refund-credit-note:3000:v2$/)]);
    expect(state.links.find((link) => link.xeroObjectId === "cn_1")?.metadata).toMatchObject({ perDelta: true });
    expect(state.payment!.xeroRefundCreditNoteId).toBeNull();
  });
});

describe("rows the pre-#3548 early return closed with neither (report and repair tool)", () => {
  function seedHistoricBareRow() {
    state.xero.notes.set("cn_9", {
      creditNoteID: "cn_9",
      creditNoteNumber: "CN-9",
      status: "AUTHORISED",
      date: "2026-05-02",
      total: 50,
      remainingCredit: 50,
      payments: [],
    });
    state.links.push({ localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_9", role: "REFUND_CREDIT_NOTE", active: true, metadata: { amountCents: 5000 } });
    state.operations.push({
      id: "op_bare",
      direction: "OUTBOUND",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "Payment",
      localId: PAYMENT_ID,
      status: "SUCCEEDED",
      manuallyResolvedAt: null,
      xeroObjectId: "cn_9",
      xeroObjectNumber: "CN-9",
      correlationKey: "payment:cmpayment0001xyz:refund-credit-note:5000:v1",
      idempotencyKey: "payment:cmpayment0001xyz:refund-credit-note:5000:v1",
      createdAt: new Date("2026-05-02T00:00:00.000Z"),
      requestPayload: { allocation: { invoiceId: "invoice_1", amount: 50 }, refundMethod: "card" },
      responsePayload: { existingCreditNoteId: "cn_9" },
    });
  }

  it("lists the row, and the operator-applied settle pays it once on the note's day and clears it", async () => {
    seedHistoricBareRow();

    expect(await findUnsettledRefundNoteRows()).toEqual([
      expect.objectContaining({ operationId: "op_bare", creditNoteId: "cn_9", kind: "unsettled" }),
    ]);

    await expect(
      applyRefundNoteSettlementRepair({ operationId: "op_bare", paymentId: PAYMENT_ID, creditNoteId: "cn_9" }),
    ).resolves.toMatchObject({ status: "applied" });
    await expect(
      applyRefundNoteSettlementRepair({ operationId: "op_bare", paymentId: PAYMENT_ID, creditNoteId: "cn_9" }),
    ).resolves.toMatchObject({ status: "skipped" });

    expect(state.xero.createPaymentsCalls).toEqual([expect.objectContaining({ creditNoteId: "cn_9", date: "2026-05-02" })]);
    expect(await findUnsettledRefundNoteRows()).toEqual([]);
  });

  it("the repair tool raises the finding with a settle action that is never auto-applied", () => {
    seedHistoricBareRow();
    const findings: MutableFinding[] = [];
    const actions = new Map<string, BookingXeroRepairAction>();

    addUnsettledRefundCreditNoteFindings(findings, actions, "cmbooking0001xyz", state.links as never, state.operations as never, state.links as never);

    expect(findings).toEqual([
      expect.objectContaining({ code: "REFUND_CREDIT_NOTE_UNSETTLED", safeToAutoApply: false }),
    ]);
    expect([...actions.values()]).toEqual([
      expect.objectContaining({
        type: "SETTLE_REFUND_CREDIT_NOTE",
        safeToAutoApply: false,
        payload: { operationId: "op_bare", paymentId: PAYMENT_ID, creditNoteId: "cn_9" },
      }),
    ]);
  });

  it("does not list a note whose outcome another row recorded, or a skip by design", async () => {
    seedHistoricBareRow();
    state.operations.push({
      ...row("op_bare"),
      id: "op_raised",
      responsePayload: { refundPaymentSkipped: true, refundPaymentSkipReason: "unsettled by design" },
    });

    expect(await findUnsettledRefundNoteRows()).toEqual([]);
  });

  function seedAccountCreditRow() {
    // A cancellation taken as account credit: an unapplied note on the payment,
    // the same entity, operation and model as a refund note, never paid.
    state.xero.notes.set("cn_acct", {
      creditNoteID: "cn_acct",
      creditNoteNumber: "CN-ACCT",
      status: "AUTHORISED",
      date: "2026-05-02",
      total: 50,
      remainingCredit: 50,
      payments: [],
    });
    state.operations.push({
      id: "op_account_credit",
      direction: "OUTBOUND",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "Payment",
      localId: PAYMENT_ID,
      status: "SUCCEEDED",
      manuallyResolvedAt: null,
      xeroObjectId: "cn_acct",
      xeroObjectNumber: "CN-ACCT",
      queueType: "ACCOUNT_CREDIT_NOTE",
      correlationKey: "payment:cmpayment0001xyz:unapplied-credit-note:5000:v1",
      idempotencyKey: "payment:cmpayment0001xyz:unapplied-credit-note:5000:v1",
      createdAt: new Date("2026-05-02T00:00:00.000Z"),
      requestPayload: { creditNotes: [{ lineItems: [{ unitAmount: 50 }] }] },
      responsePayload: { creditNotes: [{ creditNoteID: "cn_acct" }] },
    });
  }

  it("never lists, flags or settles an account-credit note (round 3 R2-1)", async () => {
    seedAccountCreditRow();
    const findings: MutableFinding[] = [];
    const actions = new Map<string, BookingXeroRepairAction>();

    addUnsettledRefundCreditNoteFindings(findings, actions, "cmbooking0001xyz", state.links as never, state.operations as never, state.links as never);

    expect(await findUnsettledRefundNoteRows()).toEqual([]);
    expect(findings).toEqual([]);
    await expect(
      applyRefundNoteSettlementRepair({ operationId: "op_account_credit", paymentId: PAYMENT_ID, creditNoteId: "cn_acct" }),
    ).resolves.toMatchObject({ status: "failed", message: expect.stringContaining("not a refund credit note") });
    expect(state.xero.createPaymentsCalls).toEqual([]);
  });

  it("the report and the repair tool agree on a note whose payment link a later delta deactivated (round 3 R2-3)", async () => {
    seedHistoricBareRow();
    // The old repair leg completed with only the link recording the payment;
    // a later delta's payment link then deactivated it (single-active per payment).
    state.links.push({ localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "PAYMENT", xeroObjectId: "pay_9", role: "REFUND_PAYMENT", active: false, metadata: { creditNoteId: "cn_9", amountCents: 5000 } });
    const findings: MutableFinding[] = [];

    addUnsettledRefundCreditNoteFindings(findings, new Map(), "cmbooking0001xyz", state.links as never, state.operations as never, state.links as never);

    expect(await findUnsettledRefundNoteRows()).toEqual([]);
    expect(findings).toEqual([]);
    expect(refundPaymentLinkWhere([PAYMENT_ID])).not.toHaveProperty("active");
  });

  function partSettleByHand() {
    const note = state.xero.notes.get("cn_1")!;
    note.payments.push({ paymentID: "pay_hand", amount: 20, status: "AUTHORISED" });
    note.remainingCredit = 30;
  }

  it("a part-settled note clears once the officer settles the remainder in Xero and the action reads it back (round 3 R2-4)", async () => {
    await firstAttemptDies("at-settlement");
    partSettleByHand();
    await retry();
    expect(await findUnsettledRefundNoteRows()).toEqual([expect.objectContaining({ kind: "part-settled" })]);
    const findings: MutableFinding[] = [];
    const actions = new Map<string, BookingXeroRepairAction>();
    addUnsettledRefundCreditNoteFindings(findings, actions, "cmbooking0001xyz", state.links as never, state.operations as never, state.links as never);
    expect([...actions.values()]).toEqual([
      expect.objectContaining({ type: "SETTLE_REFUND_CREDIT_NOTE", safeToAutoApply: false, payload: { operationId: "op_crashed", paymentId: PAYMENT_ID, creditNoteId: "cn_1" } }),
    ]);
    // The officer settles the $30 remainder in Xero by hand.
    const note = state.xero.notes.get("cn_1")!;
    note.payments.push({ paymentID: "pay_hand_2", amount: 30, status: "AUTHORISED" });
    note.remainingCredit = 0;
    note.status = "PAID";

    await expect(
      applyRefundNoteSettlementRepair({ operationId: "op_crashed", paymentId: PAYMENT_ID, creditNoteId: "cn_1" }),
    ).resolves.toMatchObject({ status: "applied" });

    expect(state.xero.createPaymentsCalls).toEqual([]);
    expect(row().responsePayload).not.toHaveProperty("refundPaymentRemainingCents");
    expect(state.links).toEqual(expect.arrayContaining([expect.objectContaining({ role: "REFUND_PAYMENT", xeroObjectId: "pay_hand_2" })]));
    expect(await findUnsettledRefundNoteRows()).toEqual([]);
  });

  it("reading a part-settled note back never pays, even when Xero no longer shows any settlement on it", async () => {
    await firstAttemptDies("at-settlement");
    partSettleByHand();
    await retry();
    const note = state.xero.notes.get("cn_1")!;
    note.payments = [];
    note.remainingCredit = 50;

    await expect(
      applyRefundNoteSettlementRepair({ operationId: "op_crashed", paymentId: PAYMENT_ID, creditNoteId: "cn_1" }),
    ).rejects.toThrow(/shows no settlement in Xero now/);
    expect(state.xero.createPaymentsCalls).toEqual([]);
  });
});

describe("INV-ADDPAY-041 (#4091): the reissue's Xero key names only the voided notes it could replay", () => {
  /** #6010 (`INV-ADDPAY-069`): on a card payment a reissue runs only once an officer asked for a fresh note. */
  const FRESH_NOTE_ASKED = { bankRefundVoid: { outcome: "fresh-note", at: "2026-07-01T00:00:00.000Z" } };

  /** Raise the refund's note, let Xero void it as the inbound sync records it (mirror off, pointer released), and have an officer ask for a fresh one. */
  async function raiseThenVoid() {
    queueRefundNote("op_first", 5000, 5000);
    await dispatch("op_first");
    expect([...state.xero.noteKeys.keys()]).toEqual([NOTE_KEY_5000]);
    const link = state.links.find((candidate) => candidate.role === "REFUND_CREDIT_NOTE" && candidate.xeroObjectId === "cn_1")!;
    link.active = false;
    link.metadata = { ...(link.metadata as Row), status: "VOIDED", ...FRESH_NOTE_ASKED };
    state.xero.notes.get("cn_1")!.status = "VOIDED";
    state.payment = { ...state.payment!, xeroRefundCreditNoteId: null };
  }

  it("MUTATION: a reissue after the void names the voided note in its key, so Xero raises a fresh note rather than replaying the voided one (card payment)", async () => {
    await raiseThenVoid();

    queueRefundNote("op_reissue", 5000, 5000);
    await dispatch("op_reissue");

    // Same watermark as the voided note's create: before #4091 Xero replayed cn_1.
    expect([...state.xero.noteKeys.keys()]).toEqual([NOTE_KEY_5000, `${NOTE_KEY_5000}:after-void:cn_1`]);
    expect(row("op_reissue")).toMatchObject({ status: "SUCCEEDED", xeroObjectId: "cn_2" });
  });

  it("MUTATION: the same on a bank-transfer payment's one note", async () => {
    seedPayment(PaymentSource.INTERNET_BANKING);
    state.xero.notes = new Map();
    queueRefundNote("op_first", 5000, 5000, "internet-banking");
    await dispatch("op_first");
    const link = state.links.find((candidate) => candidate.role === "REFUND_CREDIT_NOTE" && candidate.xeroObjectId === "cn_1")!;
    link.active = false;
    link.metadata = { ...(link.metadata as Row), status: "VOIDED" };
    state.payment = { ...state.payment!, xeroRefundCreditNoteId: null };

    queueRefundNote("op_reissue", 5000, 5000, "internet-banking");
    await dispatch("op_reissue");

    expect([...state.xero.noteKeys.keys()]).toEqual([NOTE_KEY_5000, `${NOTE_KEY_5000}:after-void:cn_1`]);
    expect(row("op_reissue")).toMatchObject({ xeroObjectId: "cn_2" });
  });

  it("MUTATION: a sibling note voided between a close's lost attempt and its retry leaves the retry's key alone - no duplicate in Xero", async () => {
    seedPayment(PaymentSource.INTERNET_BANKING);
    // The payment's own refund note, beside a "Paid another way" close.
    upsertLink({ localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_C", role: "REFUND_CREDIT_NOTE", metadata: { amountCents: 5000, watermarkCents: 5000 } });
    state.eligibleCents = 7500;
    state.closes = { close_1: 2500 };
    queueRefundNote("op_close", 2500, 7500, "internet-banking");
    row("op_close").requestPayload = { ...(row("op_close").requestPayload as Row), paidAnotherWayTaskId: "close_1" };
    // Xero raises the close's note but the answer is lost.
    state.xero.loseNextCreateAnswer = true;
    await expect(dispatch("op_close")).rejects.toThrow(/socket hang up/);
    const firstKey = [...state.xero.noteKeys.keys()];

    // Xero voids the OTHER note before anyone retries the close.
    const sibling = state.links.find((link) => link.xeroObjectId === "cn_C")!;
    sibling.active = false;
    sibling.metadata = { ...(sibling.metadata as Row), status: "VOIDED" };
    await dispatch("op_close");

    // The retry sends the same key, so Xero answers with the note it raised.
    expect([...state.xero.noteKeys.keys()]).toEqual(firstKey);
    expect(state.xero.notes.size).toBe(1);
    expect(row("op_close")).toMatchObject({ status: "SUCCEEDED", xeroObjectId: "cn_1" });
  });

  it("MUTATION (final lens F1): a reissue whose base lands on a LIVE note's key names that note - Xero never hands the live note back to be relabelled", async () => {
    // A ($50, watermark 5000), then B ($30, watermark 8000).
    state.eligibleCents = 8000;
    queueRefundNote("op_a", 5000, 5000);
    await dispatch("op_a");
    queueRefundNote("op_b", 3000, 8000);
    await dispatch("op_b");
    // Xero voids A: coverage drops to B's 3000, so A's reissue lands on watermark 8000 - B's key.
    const a = state.links.find((link) => link.role === "REFUND_CREDIT_NOTE" && link.xeroObjectId === "cn_1")!;
    a.active = false;
    a.metadata = { ...(a.metadata as Row), status: "VOIDED", ...FRESH_NOTE_ASKED };
    state.payment = { ...state.payment!, xeroRefundCreditNoteId: "cn_2" };

    queueRefundNote("op_reissue", 5000, 8000);
    await dispatch("op_reissue");

    expect([...state.xero.noteKeys.keys()]).toEqual([
      NOTE_KEY_5000,
      "payment:cmpayment0001xyz:refund-credit-note:8000:v2",
      "payment:cmpayment0001xyz:refund-credit-note:8000:v2:after-void:cn_2",
    ]);
    expect(row("op_reissue")).toMatchObject({ status: "SUCCEEDED", xeroObjectId: "cn_3" });
    const b = state.links.find((link) => link.role === "REFUND_CREDIT_NOTE" && link.xeroObjectId === "cn_2")!;
    expect(b.metadata).toMatchObject({ amountCents: 3000, watermarkCents: 8000 });
  });

  describe("final lens: Xero's answer to a create is checked before anything is recorded", () => {
    it("MUTATION: a VOIDED note handed back is refused - the row fails loudly and neither the pointer nor a link is written", async () => {
      await raiseThenVoid();
      // A Xero that answers the reissue's key with the voided note.
      state.xero.noteKeys.set(`${NOTE_KEY_5000}:after-void:cn_1`, "cn_1");
      const linksBefore = JSON.stringify(state.links);

      queueRefundNote("op_reissue", 5000, 5000);
      await expect(dispatch("op_reissue")).rejects.toThrow(/VOIDED or DELETED note, which is never re-adopted \(INV-ADDPAY-041\)/);

      expect(row("op_reissue")).toMatchObject({ status: "FAILED", xeroObjectId: null });
      expect(row("op_reissue").lastErrorMessage).toMatch(/INV-ADDPAY-041/);
      expect(state.payment!.xeroRefundCreditNoteId).toBeNull();
      expect(JSON.stringify(state.links)).toBe(linksBefore);
    });

    it("MUTATION: a note another create row already raised is refused - it is never relabelled as this refund's", async () => {
      queueRefundNote("op_a", 5000, 5000);
      await dispatch("op_a");
      state.eligibleCents = 8000;
      // A Xero that answers the next refund's key with the first refund's note.
      state.xero.noteKeys.set("payment:cmpayment0001xyz:refund-credit-note:8000:v2", "cn_1");
      const linksBefore = JSON.stringify(state.links);

      queueRefundNote("op_b", 3000, 8000);
      await expect(dispatch("op_b")).rejects.toThrow(/operation op_a already raised it/);

      expect(row("op_b")).toMatchObject({ status: "FAILED", xeroObjectId: null });
      expect(row("op_b").lastErrorMessage).toMatch(/INV-ADDPAY-041/);
      expect(JSON.stringify(state.links)).toBe(linksBefore);
    });
  });

  it("with no note voided the key is byte-identical to before", async () => {
    queueRefundNote("op_first", 5000, 5000);
    await dispatch("op_first");
    state.eligibleCents = 8000;
    queueRefundNote("op_second", 3000, 8000);
    await dispatch("op_second");

    expect([...state.xero.noteKeys.keys()]).toEqual([NOTE_KEY_5000, "payment:cmpayment0001xyz:refund-credit-note:8000:v2"]);
  });
});

describe("#4195 (INV-ADDPAY-041): a refund request's own note, voided in Xero", () => {
  const REQUEST_KEY = `payment:${PAYMENT_ID}:refund-request-credit-note:rr_1:v1`;
  /** The operator's retry of the request's row, run inline as `xero-operation-retry.ts` runs it. */
  function retryRequestNote(refundRequestId = "rr_1") {
    return createXeroCreditNote(PAYMENT_ID, 5000, { refundRequestId, refundMethod: "internet-banking", repairExistingLink: true });
  }
  /** Xero voids the note; its mirror records VOIDED but stays active - the shape a pre-#4195 sync left. */
  function voidInXero(noteId: string) {
    state.xero.notes.get(noteId)!.status = "VOIDED";
    const link = state.links.find((candidate) => candidate.xeroObjectId === noteId)!;
    link.metadata = { ...(link.metadata as Row), status: "VOIDED" };
  }
  const requestLinks = () =>
    state.links
      .filter((link) => link.role === "REFUND_REQUEST_CREDIT_NOTE")
      .map((link) => ({ id: link.xeroObjectId, requestId: (link.metadata as Row).refundRequestId, status: (link.metadata as Row).status ?? null }));

  beforeEach(() => seedPayment(PaymentSource.INTERNET_BANKING));

  it("a live own note still covers its request: the retry raises nothing", async () => {
    expect(await retryRequestNote()).toBe("cn_1");
    expect(await retryRequestNote()).toBe("cn_1");
    expect([...state.xero.noteKeys.keys()]).toEqual([REQUEST_KEY]);
  });

  it("MUTATION: a voided own note never covers the request - the retry raises a fresh note under a key naming it", async () => {
    await retryRequestNote();
    voidInXero("cn_1");

    // Before #4195 the lookup took the active, voided mirror as the request's cover.
    expect(await retryRequestNote()).toBe("cn_2");

    // And without the key's suffix Xero would have replayed cn_1 for the same key.
    expect([...state.xero.noteKeys.keys()]).toEqual([REQUEST_KEY, `${REQUEST_KEY}:after-void:cn_1`]);
    expect(requestLinks()).toEqual([
      { id: "cn_1", requestId: "rr_1", status: "VOIDED" },
      { id: "cn_2", requestId: "rr_1", status: null },
    ]);
    expect(state.payment!.xeroRefundCreditNoteId).toBeNull();
    // Once the fresh note is live it covers the request.
    expect(await retryRequestNote()).toBe("cn_2");
    expect(state.xero.notes.size).toBe(2);
  });

  it("MUTATION: a Xero that hands the voided note back for the new key is refused, and nothing is recorded", async () => {
    await retryRequestNote();
    voidInXero("cn_1");
    state.xero.noteKeys.set(`${REQUEST_KEY}:after-void:cn_1`, "cn_1");
    const linksBefore = JSON.stringify(state.links);

    await expect(retryRequestNote()).rejects.toThrow(/VOIDED or DELETED note, which is never re-adopted \(INV-ADDPAY-041\)/);

    expect(JSON.stringify(state.links)).toBe(linksBefore);
  });

  it("another request's voided note neither covers this request nor changes its key", async () => {
    await retryRequestNote("rr_other");
    voidInXero("cn_1");

    expect(await retryRequestNote()).toBe("cn_2");
    expect([...state.xero.noteKeys.keys()]).toEqual([`payment:${PAYMENT_ID}:refund-request-credit-note:rr_other:v1`, REQUEST_KEY]);
  });
});
