// #4851: a dead refund out of the group organiser's card is settled on Stuck
// States without a new Stripe dashboard refund. Paid another way records a
// refund Stripe already holds, or a bank payment. Try the card again re-arms
// only the newer per-joiner row. The transaction client records every write,
// so a path that should move no money is a path whose lists stay empty.
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  BOOKING_CANCELLATION_REFUND_RECOVERY_PREFIX,
  GROUP_SETTLEMENT_REFUND_RECOVERY_PREFIX,
  ORGANISER_CARD_APPEAL_REFUND_KEY_PREFIX,
  ORGANISER_CHILD_REFUND_KEY_PREFIX,
} from "@/lib/payment-recovery-keys";

// Each row's idempotency key, built from the prefix its writer mints with.
const CHILD_ROW = `${ORGANISER_CHILD_REFUND_KEY_PREFIX}cancel_settle_child-1`;
const APPEAL_ROW = `${ORGANISER_CARD_APPEAL_REFUND_KEY_PREFIX}req-1`;
const LEGACY_ROW = `${GROUP_SETTLEMENT_REFUND_RECOVERY_PREFIX}settle1`;
const CHARGE_ROW = `${BOOKING_CANCELLATION_REFUND_RECOVERY_PREFIX}b-1`;
const FROZEN = new Date("2026-07-01T00:00:00.000Z");

const state = vi.hoisted(() => ({
  operation: null as Record<string, unknown> | null,
  operations: [] as Record<string, unknown>[],
  settlement: null as Record<string, unknown> | null,
  settlements: [] as Record<string, unknown>[],
  refunds: [] as Record<string, unknown>[],
  /** The group's settlement as each numbered transaction reads it (1 first), where that differs from the read before it. */
  settlementUnderLock: {} as Record<number, Record<string, unknown>>,
  transactions: 0,
  /** ALP-1424: the card payments the group's receipts name, and what each took. */
  receipts: {} as Record<string, number>,
  intent: null as Record<string, unknown> | null,
  intentReads: [] as string[],
  owed: null as Record<string, unknown>[] | null,
  refundedBefore: 0,
  claimsAllowed: 1,
  cancelInProgress: false,
  listThrows: false,
  claims: [] as unknown[],
  tasks: [] as { occurrenceKey?: string; amountCents?: number }[],
  events: [] as { type?: string; bookingId?: string }[],
  audits: [] as { action?: string; category?: string; actorMemberId?: string; metadata?: Record<string, unknown> }[],
  ledger: [] as { kind?: string; unitCents?: number }[][],
  enqueues: [] as unknown[],
  alerts: [] as { bookingId?: string; refundCents?: number }[],
  processRefunds: 0,
  paymentUpdates: [] as { data?: { refundedAmountCents?: number } }[],
  paymentUpdateMany: [] as unknown[],
  settlementUpdates: [] as { where?: Record<string, unknown>; data?: { status?: string } }[],
  paymentRefundCreates: 0,
  refundRecords: [] as { refund?: { id?: string } }[],
  /** #4518: what each journal step was asked, and the order of the reservation and the Stripe send. */
  steps: [] as string[],
  reservations: [] as Record<string, unknown>[],
  reservationRefusal: null as Error | null,
  refundCash: [] as { paymentId: string; attemptKeys: ReadonlyMap<string, string> }[],
  bankCloses: [] as Record<string, unknown>[],
  missingBookings: [] as string[],
  /** #5267: payments with no Xero invoice, whose close's plan is `none`. */
  uninvoiced: [] as string[],
  xeroPlans: [] as { operation: Record<string, unknown>; payment: { id: string } }[],
  xeroQueues: [] as { plan: { xeroRefundNote: string }; close: Record<string, unknown> }[],
}));

function reset() {
  state.operation = null;
  state.operations = [];
  state.settlement = null;
  state.settlements = [];
  state.refunds = [];
  state.settlementUnderLock = {};
  state.transactions = 0;
  state.receipts = {};
  state.intent = null;
  state.intentReads = [];
  state.owed = null;
  state.refundedBefore = 0;
  state.claimsAllowed = 1;
  state.cancelInProgress = false;
  state.listThrows = false;
  state.claims = [];
  state.tasks = [];
  state.events = [];
  state.audits = [];
  state.ledger = [];
  state.enqueues = [];
  state.alerts = [];
  state.processRefunds = 0;
  state.paymentUpdates = [];
  state.paymentUpdateMany = [];
  state.settlementUpdates = [];
  state.paymentRefundCreates = 0;
  state.refundRecords = [];
  state.steps = [];
  state.reservations = [];
  state.reservationRefusal = null;
  state.refundCash = [];
  state.bankCloses = [];
  state.missingBookings = [];
  state.uninvoiced = [];
  state.xeroPlans = [];
  state.xeroQueues = [];
}

vi.mock("server-only", () => ({}));
const sharedNotes = vi.hoisted(() => ({ recountAfterCardReturn: vi.fn(async (_paymentId: string, _writer: string) => undefined) }));
vi.mock("@/lib/xero-inbound/shared-note-recount", () => sharedNotes);
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

vi.mock("@/lib/stripe", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/stripe");
  return {
    ...actual,
    listRefundsForPaymentIntent: () => {
      if (state.listThrows) return Promise.reject(new Error("stripe down"));
      return Promise.resolve(state.refunds);
    },
    getPaymentIntent: (id: string) => {
      state.intentReads.push(id);
      return state.intent ? Promise.resolve(state.intent) : Promise.reject(new Error("stripe down"));
    },
    processRefund: () => {
      state.processRefunds += 1;
      return Promise.resolve({ id: "re_sent", amount: 4_500, status: "succeeded" });
    },
  };
});

vi.mock("@/lib/payment-transactions", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/payment-transactions");
  return {
    ...actual,
    lockPaymentForRefundedTotal: () => Promise.resolve(),
    recordStripeRefundLedgerEntry: (input: { refund?: { id?: string } }) => {
      state.refundRecords.push(input);
      return Promise.resolve({ created: true });
    },
    reserveCardRefundAttempt: (_journal: unknown, input: Record<string, unknown>) => {
      if (state.reservationRefusal) return Promise.reject(state.reservationRefusal);
      state.steps.push("reserve");
      state.reservations.push(input);
      return Promise.resolve();
    },
  };
});

// #4518: the journal's own suites own what these post (`member-money-group-refunds.test.ts`); here, what each is asked.
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  resolveBookingMoneyPostingContext: async () => ({ inactive: "unusable-currency", detail: "test" }),
  postCardRefundCash: async (_tx: unknown, _journal: unknown, input: (typeof state.refundCash)[number]) => { state.refundCash.push(input); },
  postPaidAnotherWayClose: async (_tx: unknown, _journal: unknown, input: Record<string, unknown>) => { state.bankCloses.push(input); return 0; },
}));

vi.mock("@/lib/organiser-child-refund", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/organiser-child-refund");
  return {
    ...actual,
    organiserChildRefundedCents: () => Promise.resolve(state.refundedBefore),
  };
});

vi.mock("@/lib/xero-operation-outbox", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-operation-outbox");
  return {
    ...actual,
    enqueueXeroRefundCreditNoteOperation: (...args: unknown[]) => {
      state.enqueues.push(args);
      return Promise.resolve({ queueOperationId: "note-1" });
    },
    kickQueuedXeroOutboxOperationsIfConnected: () => Promise.resolve(),
  };
});

// #5267: the ordinary close's Xero plan and queue, recorded - their own suites own what they read and write.
vi.mock("@/lib/card-refund-paid-another-way-xero", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/card-refund-paid-another-way-xero");
  return {
    ...actual,
    paidAnotherWayXeroPlan: (_db: unknown, operation: Record<string, unknown>, payment: { id: string }) => {
      state.xeroPlans.push({ operation, payment });
      return Promise.resolve(state.uninvoiced.includes(payment.id) ? { xeroRefundNote: "none" } : { xeroRefundNote: "now" });
    },
    queuePaidAnotherWayXero: (_tx: unknown, plan: { xeroRefundNote: string }, close: Record<string, unknown>) => {
      state.xeroQueues.push({ plan, close });
      return Promise.resolve(plan.xeroRefundNote === "now" ? "refund-note" : "nothing");
    },
  };
});

vi.mock("@/lib/club-time-zone-runtime", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/club-time-zone-runtime");
  return { ...actual, readClubTimeZoneOutsideRequest: async () => "Pacific/Auckland" };
});

vi.mock("@/lib/booking-ledger-settlement-sync", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/booking-ledger-settlement-sync");
  return { ...actual, syncBookingLedgerSettlements: () => Promise.resolve() };
});

vi.mock("@/lib/booking-ledger-write", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/booking-ledger-write");
  return {
    ...actual,
    writeBookingLedgerRows: (_tx: unknown, rows: { kind?: string; unitCents?: number }[]) => {
      state.ledger.push(rows);
      return Promise.resolve(rows.length);
    },
  };
});

vi.mock("@/lib/group-settlement-mirror-hand-back", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/group-settlement-mirror-hand-back");
  return {
    ...actual,
    alertGroupMirrorRefundXeroByHand: (input: { bookingId?: string; refundCents?: number }) => {
      state.alerts.push(input);
      return Promise.resolve();
    },
  };
});

vi.mock("@/lib/group-cancel-in-progress", () => ({
  groupCancelInProgress: () => Promise.resolve(state.cancelInProgress),
}));

vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/audit");
  return {
    ...actual,
    createAuditLog: (entry: { action?: string }) => {
      state.audits.push(entry);
      return Promise.resolve();
    },
    logAudit: (entry: { action?: string }) => {
      state.audits.push(entry);
    },
  };
});

vi.mock("@/lib/xero-token-store", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-token-store");
  return { ...actual, isXeroConnected: () => Promise.resolve(false) };
});

vi.mock("@/lib/club-format-settings", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/club-format-settings");
  return { ...actual, getClubFormat: async () => ({ currencyCode: "NZD", locale: "en-NZ" }) };
});

const holders = vi.hoisted(() => ({ tx: null as Tx | null }));

type Tx = {
  paymentRecoveryOperation: { findUnique: () => Promise<unknown>; updateMany: (args: unknown) => Promise<{ count: number }> };
};

function paymentRow(id: string) {
  return {
    id,
    bookingId: state.operation?.bookingId ?? id,
    booking: {
      id: (state.operation?.bookingId as string | undefined) ?? id,
      organiserSettled: true,
      parentBookingId: "org-booking",
      memberId: "mem-1",
    },
    amountCents: 9_000,
    refundedAmountCents: 0,
    status: "SUCCEEDED",
    xeroInvoiceId: null,
  };
}

vi.mock("@/lib/prisma", () => {
  // The group's receipts, as the journal holds them: each card payment named on its own cash leg.
  const memberMoneyEvent = {
    findMany: () => Promise.resolve(Object.entries(state.receipts).map(([intent, amountCents]) => ({
      eventKey: `group-receipt:settle1:stripe:${intent}`,
      journal: { lines: [{ account: "STRIPE_CLEARING", amountCents, evidence: { stripePaymentIntentId: intent } }] },
    }))),
    findUnique: () => Promise.resolve(null),
  };
  const claim = (args: unknown) => {
    state.claims.push(args);
    const count = state.claimsAllowed > 0 ? 1 : 0;
    if (count === 1) state.claimsAllowed -= 1;
    return Promise.resolve({ count });
  };
  const recordEvent = ({ data }: { data: { type?: string; bookingId?: string } }) => {
    state.events.push(data);
    return Promise.resolve({});
  };
  const tx = {
    $executeRaw: () => Promise.resolve(1),
    paymentRecoveryOperation: {
      findUnique: () => Promise.resolve(state.operation),
      findUniqueOrThrow: () => Promise.resolve(state.operation),
      // The cap's two lists: debts still owed (this row, unless a case says more), and the closed ones.
      findMany: ({ where }: { where: { status: unknown } }) => Promise.resolve(where.status === "SUCCEEDED" ? [] : state.owed ?? [state.operation]),
      updateMany: claim,
    },
    payment: {
      findUnique: ({ where }: { where: { id: string } }) => Promise.resolve(paymentRow(where.id)),
      findUniqueOrThrow: ({ where }: { where: { id: string } }) =>
        Promise.resolve({ ...paymentRow(where.id), amountCents: where.id === "pay-joiner-a" ? 4_500 : 9_000 }),
      update: (args: { data?: { refundedAmountCents?: number } }) => {
        state.paymentUpdates.push(args);
        return Promise.resolve({});
      },
      updateMany: (args: unknown) => {
        state.paymentUpdateMany.push(args);
        return Promise.resolve({ count: 1 });
      },
    },
    booking: {
      findUnique: ({ where }: { where: { id: string } }) => {
        if (state.missingBookings.includes(where.id)) return Promise.resolve(null);
        if (where.id === "joiner-a") {
          return Promise.resolve({
            id: where.id,
            status: "CANCELLED",
            memberId: "joiner-member",
            lodgeId: "lodge-1",
            organiserSettled: true,
            parentBookingId: "org-booking",
            finalPriceCents: 4_500,
            payment: { id: "pay-joiner-a", changeFeeCents: 0 },
          });
        }
        return Promise.resolve({
          id: where.id,
          lodgeId: "lodge-1",
          memberId: "mem-1",
          status: "CANCELLED",
          organiserSettled: where.id === "child-1",
          parentBookingId: "org-booking",
          finalPriceCents: 9_000,
          payment: { id: "pay-1", changeFeeCents: 0 },
        });
      },
    },
    memberMoneyEvent,
    groupBookingSettlement: {
      findUnique: () => Promise.resolve(state.settlementUnderLock[state.transactions] ?? state.settlement),
      findFirst: () => Promise.resolve(state.settlementUnderLock[state.transactions] ?? state.settlement),
      updateMany: (args: { where?: Record<string, unknown>; data?: { status?: string } }) => {
        state.settlementUpdates.push(args);
        return Promise.resolve({ count: 1 });
      },
    },
    manualRefundTask: {
      create: ({ data }: { data: { occurrenceKey?: string; amountCents?: number } }) => {
        state.tasks.push(data);
        return Promise.resolve({ id: "task-1" });
      },
      findMany: () => Promise.resolve([]),
      aggregate: () => Promise.resolve({ _sum: { amountCents: 0 } }),
    },
    bookingEvent: {
      create: recordEvent,
      findFirst: () => Promise.resolve(null),
    },
    bookingLedgerLine: { findFirst: () => Promise.resolve(null) },
    paymentRefund: {
      groupBy: () => Promise.resolve([{ paymentId: "pay-1", _sum: { amountCents: 4_500 } }]),
      // The combined payment's refunds so far; an old plan's joiner has none of its own.
      aggregate: ({ where }: { where: { paymentId?: string } }) => Promise.resolve({ _sum: { amountCents: where.paymentId ? 0 : 4_500 } }),
      create: () => {
        state.paymentRefundCreates += 1;
        return Promise.resolve({ id: "pr-should-not" });
      },
      findUnique: () => Promise.resolve(null),
    },
  };
  holders.tx = tx;
  return {
    prisma: {
      $transaction: (fn: (client: typeof tx) => Promise<unknown>) => { state.transactions += 1; return fn(tx); },
      memberMoneyEvent,
      paymentRecoveryOperation: {
        findUnique: () => Promise.resolve(state.operation),
        findMany: () => Promise.resolve(state.operations),
      },
      // #5631: an old whole-group row's split is read for the list with the close's own planner.
      payment: tx.payment,
      paymentRefund: tx.paymentRefund,
      manualRefundTask: tx.manualRefundTask,
      bookingLedgerLine: tx.bookingLedgerLine,
      // #4492's list reads each listed payment's charges for the charge-backed refusal; group rows use none.
      paymentTransaction: { findMany: () => Promise.resolve([]) },
      groupBookingSettlement: {
        findUnique: () => Promise.resolve(state.settlement),
        findFirst: () => Promise.resolve(state.settlement),
        findMany: () => Promise.resolve(state.settlements),
      },
      bookingEvent: tx.bookingEvent,
      // #5267: an old whole-group row's joiners, whose invoices its Xero promise reads.
      booking: {
        findUnique: tx.booking.findUnique,
        findMany: () => Promise.resolve([{ id: "joiner-a", payment: { id: "pay-joiner-a", xeroInvoiceId: null } }]),
      },
    },
  };
});

import { DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, DeadCardRefundActionError } from "@/lib/card-refund-dead-row";
import { lockDeadCardRefundRow, type DeadCardRefundRowRefusals } from "@/lib/card-refund-dead-row-lock";
import { GROUP_CARD_REFUND_ALREADY_ON_STRIPE, GROUP_CARD_REFUND_STRIPE_UNREADABLE, LEGACY_GROUP_CARD_REFUND_TRY_AGAIN_REFUSAL } from "@/lib/card-refund-group-copy";
import { GROUP_CARD_REFUND_LEGACY_PLAN_MISMATCH, GROUP_CARD_REFUND_NOT_THIS_INTENT_REFUSAL, GROUP_CARD_REFUND_UNKEYED_SAME_AMOUNT } from "@/lib/card-refund-repair-copy";
import { classifyLegacyGroupIntentRefunds, classifyOrganiserChildIntentRefunds, organiserChildRearmAt } from "@/lib/card-refund-group-intent";
import { closeGroupCardRefundPaidAnotherWay } from "@/lib/card-refund-group-paid-another-way";
import { tryOrganiserChildCardRefundAgain } from "@/lib/card-refund-group-try-again";
import { listDeadCardRefunds, PAID_ANOTHER_WAY_MARKER } from "@/lib/card-refund-paid-another-way";
import { GROUP_CANCEL_IN_PROGRESS_MESSAGE } from "@/lib/group-settlement-mirror-hand-back";
import { LEGACY_GROUP_REFUND_PAID_BY_BANK_NOTE } from "@/lib/group-settlement-refund-plan";
import { processOrganiserChildRefundOperation } from "@/lib/organiser-child-refund-executor";
import type { PaymentRecoveryOperation } from "@prisma/client";

const REFUSALS: DeadCardRefundRowRefusals = {
  notOwedKind: "not this kind",
  organiserChild: "child refused",
  closed: "closed",
  notGivenUp: "not given up",
  otherBooking: "other booking",
};

function dead(overrides: Record<string, unknown> = {}) {
  return {
    id: "op-1",
    type: "REFUND_BOOKING_MODIFICATION",
    status: "FAILED",
    attempts: 5,
    idempotencyKey: CHILD_ROW,
    bookingId: "child-1",
    paymentId: "pay-1",
    paymentIntentId: "pi_1",
    paymentTransactionId: null,
    allocationPlan: [{ paymentTransactionId: "organiser-child", amountCents: 4_500 }],
    amountCents: 4_500,
    createdAt: new Date("2026-06-20T00:00:00.000Z"),
    lastError: null,
    stripeKeyPrefix: null,
    ...overrides,
  };
}

function settlement(overrides: Record<string, unknown> = {}) {
  return {
    id: "settle1",
    status: "SUCCEEDED",
    amountCents: 9_000,
    source: "STRIPE",
    stripePaymentIntentId: "pi_1",
    refundPlan: { "joiner-a": 4_500 },
    groupBookingId: "group-1",
    ...overrides,
  };
}

function liveRefund(overrides: Record<string, unknown> = {}) {
  return { id: "re_1", amount: 4_500, status: "succeeded", created: 1_782_000_000, metadata: {}, ...overrides };
}

const closeInput = {
  operationId: "op-1",
  amountCents: 4_500,
  paidBack: "full" as const,
  expectedOwedCents: 4_500,
  note: "Paid the organiser by bank transfer.",
  actingMemberId: "officer-1",
};

beforeEach(() => {
  reset();
  state.operation = dead();
  state.settlement = settlement();
});

describe("classifying the organiser's PaymentIntent", () => {
  it("records a live refund carrying this row's key and ignores another joiner", () => {
    const refunds = [
      liveRefund({ metadata: { organiserChildRefundKey: "organiser_child_refund_other" } }),
      liveRefund({ id: "re_mine", metadata: { organiserChildRefundKey: CHILD_ROW } }),
    ];
    expect(classifyOrganiserChildIntentRefunds(refunds, CHILD_ROW, 4_500)).toBe("keyed");
  });

  it("cannot tell an unkeyed refund of this amount apart from this refund", () => {
    expect(classifyOrganiserChildIntentRefunds([liveRefund()], CHILD_ROW, 4_500)).toBe("unkeyed-same-amount");
    expect(classifyOrganiserChildIntentRefunds([liveRefund({ status: "failed" })], CHILD_ROW, 4_500)).toBe("none");
  });

  it("matches the old whole-group refund only when it is the one live refund of the plan total", () => {
    expect(classifyLegacyGroupIntentRefunds([liveRefund()], 4_500)).toBe("match");
    expect(classifyLegacyGroupIntentRefunds([liveRefund(), liveRefund({ id: "re_2", amount: 100 })], 4_500)).toBe("other");
    expect(classifyLegacyGroupIntentRefunds([liveRefund({ metadata: { organiserChildRefundKey: CHILD_ROW } })], 4_500)).toBe("other");
  });
});

describe("lock modes", () => {
  const lock = (accept: "charge-backed" | "organiser-child" | "either-group") =>
    lockDeadCardRefundRow(holders.tx as never, "op-1", REFUSALS, accept);

  it("charge-backed still refuses both group keys", async () => {
    state.operation = dead();
    await expect(lock("charge-backed")).rejects.toMatchObject({ status: 409, message: "child refused" });
    state.operation = dead({ idempotencyKey: LEGACY_ROW, bookingId: "org-booking" });
    await expect(lock("charge-backed")).rejects.toMatchObject({ status: 409, message: "not this kind" });
  });

  it("organiser-child accepts only the per-joiner key", async () => {
    await expect(lock("organiser-child")).resolves.toMatchObject({ operation: { id: "op-1" } });
    state.operation = dead({ idempotencyKey: LEGACY_ROW, bookingId: "org-booking" });
    await expect(lock("organiser-child")).rejects.toMatchObject({ status: 409 });
    state.operation = dead({ idempotencyKey: CHARGE_ROW });
    await expect(lock("organiser-child")).rejects.toMatchObject({ status: 409 });
  });

  it("either-group accepts both group keys and still requires a dead row", async () => {
    await expect(lock("either-group")).resolves.toMatchObject({ operation: { idempotencyKey: CHILD_ROW } });
    state.operation = dead({ idempotencyKey: LEGACY_ROW, bookingId: "org-booking" });
    await expect(lock("either-group")).resolves.toMatchObject({ operation: { idempotencyKey: LEGACY_ROW } });
    state.operation = dead({ idempotencyKey: CHARGE_ROW });
    await expect(lock("either-group")).rejects.toMatchObject({ status: 409, message: "not this kind" });
    state.operation = dead({ attempts: 1 });
    await expect(lock("either-group")).rejects.toMatchObject({ status: 409, message: "not given up" });
    state.operation = dead({ status: "SUCCEEDED" });
    await expect(lock("either-group")).rejects.toMatchObject({ status: 409, message: "closed" });
  });
});

describe("paid another way for a per-joiner refund", () => {
  it("records a keyed live refund and does not send another", async () => {
    state.refunds = [liveRefund({ metadata: { organiserChildRefundKey: CHILD_ROW } })];
    const result = await closeGroupCardRefundPaidAnotherWay(closeInput);
    expect(result.outcome).toBe("recorded-stripe");
    expect(state.processRefunds).toBe(0);
    expect(state.refundRecords.map((row) => row.refund?.id)).toEqual(["re_1"]);
    expect(state.enqueues).toHaveLength(1);
    expect(state.tasks).toHaveLength(0);
    expect(state.alerts).toHaveLength(0);
    expect(state.events.map((event) => event.type)).toEqual(["REFUNDED"]);
    // #4518: the recorder's R12 for Stripe's refund, answering the row's own key; no bank payment is posted.
    expect(state.refundCash).toEqual([{ paymentId: "pay-1", attemptKeys: new Map([["re_1", CHILD_ROW]]) }]);
    expect(state.bankCloses).toEqual([]);
  });

  it.each([
    [CHILD_ROW, { scope: "cancellation", id: "child-1" }],
    [APPEAL_ROW, { scope: "refund-request", id: "req-1" }],
  ])("#4518 (R14): a bank payment of %s pays that debt in the journal, funded from the settlement's receipt", async (idempotencyKey, obligation) => {
    state.operation = dead({ idempotencyKey });
    await closeGroupCardRefundPaidAnotherWay(closeInput);
    expect(state.bankCloses).toEqual([expect.objectContaining({
      bookingId: "child-1", debts: [{ obligation, amountCents: 4_500, restCents: 0 }], amountCents: 4_500, restCents: 0,
      attemptKeys: [idempotencyKey], transactionIds: [], groupSettlementId: "settle1", actorMemberId: "officer-1",
    })]);
    expect(state.refundCash).toEqual([]);
  });

  it("a bank payment raises the mirror and the hand-back, queues the joiner's bank refund note, and writes no card refund", async () => {
    const result = await closeGroupCardRefundPaidAnotherWay(closeInput);
    expect(result).toMatchObject({ outcome: "bank", xeroQueued: "refund-note" });
    expect(state.processRefunds).toBe(0);
    expect(state.paymentRefundCreates).toBe(0);
    expect(state.enqueues).toHaveLength(0);
    expect(state.paymentUpdates[0]?.data?.refundedAmountCents).toBe(4_500);
    expect(state.tasks[0]?.occurrenceKey).toBe("card-refund-paid-another-way:op-1");
    expect(state.ledger.flat().some((row) => row.kind === "BANK_REFUND" && row.unitCents === 4_500)).toBe(true);
    // #5267: planned on the joiner's own payment, queued once for the amount, keyed on the record; no email by hand.
    expect(state.xeroPlans).toEqual([expect.objectContaining({ operation: expect.objectContaining({ id: "op-1", amountCents: 4_500 }), payment: expect.objectContaining({ id: "pay-1" }) })]);
    expect(state.xeroQueues).toEqual([
      expect.objectContaining({ close: expect.objectContaining({ paymentId: "pay-1", bookingId: "child-1", recordId: "task-1", amountCents: 4_500 }) }),
    ]);
    expect(state.alerts).toEqual([]);
    expect(state.claims[0]).toEqual(expect.objectContaining({ data: expect.objectContaining({ lastError: PAID_ANOTHER_WAY_MARKER }) }));
    expect(state.audits.find((row) => row.action === "booking-payment.card-refund.paid-another-way")?.metadata).toMatchObject({
      xeroQueued: "refund-note",
      manualRefundTaskId: "task-1",
    });
  });

  it("#5267: a joiner with no Xero invoice gets the no-note key, nothing queued and no email", async () => {
    state.uninvoiced = ["pay-1"];
    const result = await closeGroupCardRefundPaidAnotherWay(closeInput);
    expect(result).toMatchObject({ outcome: "bank", xeroQueued: "nothing" });
    expect(state.tasks[0]?.occurrenceKey).toBe("card-refund-paid-another-way:op-1:no-xero-note");
    expect(state.alerts).toEqual([]);
  });

  it("an appeal writes no REFUNDED booking event", async () => {
    state.operation = dead({ idempotencyKey: APPEAL_ROW });
    await closeGroupCardRefundPaidAnotherWay(closeInput);
    expect(state.events).toHaveLength(0);
    expect(state.tasks).toHaveLength(1);
  });

  it("refuses a same-amount refund that carries no joiner key", async () => {
    state.refunds = [liveRefund()];
    await expect(closeGroupCardRefundPaidAnotherWay(closeInput)).rejects.toMatchObject({
      status: 409,
      message: GROUP_CARD_REFUND_UNKEYED_SAME_AMOUNT,
    });
    expect(state.tasks).toHaveLength(0);
    expect(state.claims).toHaveLength(0);
  });
});

/** ALP-1424: the organiser has paid again since this refund's payment (`pi_1`, $90.00), by another card payment of $45.00. */
const PAID_AGAIN = { stripePaymentIntentId: "pi_2", amountCents: 4_500 };
const groupIntent = (groupBookingId = "group-1") =>
  ({ id: "pi_1", status: "succeeded", amount_received: 9_000, metadata: { type: "group_settlement", groupBookingId } });

describe("ALP-1424: paid another way after the group was paid again", () => {
  beforeEach(() => {
    state.settlement = settlement(PAID_AGAIN);
    state.receipts = { pi_1: 9_000, pi_2: 4_500 };
  });
  const nothingWritten = () => expect([state.tasks, state.claims, state.paymentUpdates, state.bankCloses, state.refundRecords, state.settlementUpdates, state.audits]).toEqual([[], [], [], [], [], [], []]);

  it("closes a refund out of the earlier payment, on its receipt alone", async () => {
    await expect(closeGroupCardRefundPaidAnotherWay(closeInput)).resolves.toMatchObject({ outcome: "bank", amountCents: 4_500 });
    expect(state.bankCloses).toEqual([expect.objectContaining({ groupSettlementId: "settle1", amountCents: 4_500 })]);
    expect(state.settlementUpdates).toEqual([expect.objectContaining({ where: expect.objectContaining({ id: "settle1", stripePaymentIntentId: "pi_1" }) })]);
    expect(state.intentReads).toEqual([]);
  });

  it("MUTATION: records a refund Stripe already holds without moving the later payment's status", async () => {
    state.refunds = [liveRefund({ metadata: { organiserChildRefundKey: CHILD_ROW } })];
    await expect(closeGroupCardRefundPaidAnotherWay(closeInput)).resolves.toMatchObject({ outcome: "recorded-stripe" });
    // Fenced on the refund's own payment, so a settlement on `pi_2` matches nothing; the status is of $45.00 in $90.00.
    expect(state.settlementUpdates).toEqual([expect.objectContaining({ where: expect.objectContaining({ id: "settle1", stripePaymentIntentId: "pi_1" }), data: { status: "PARTIALLY_REFUNDED" } })]);
  });

  it("closes one from before the ledger on Stripe's own copy of the payment", async () => {
    state.receipts = { pi_2: 4_500 };
    state.intent = groupIntent();
    await expect(closeGroupCardRefundPaidAnotherWay(closeInput)).resolves.toMatchObject({ outcome: "bank" });
    expect(state.intentReads).toEqual(["pi_1"]);
  });

  it("refuses a payment of another group, and writes nothing", async () => {
    state.receipts = { pi_2: 4_500 };
    state.intent = groupIntent("another-group");
    await expect(closeGroupCardRefundPaidAnotherWay(closeInput)).rejects.toMatchObject({ status: 409, message: GROUP_CARD_REFUND_NOT_THIS_INTENT_REFUSAL });
    nothingWritten();
  });

  it("refuses when Stripe cannot be read, before any transaction", async () => {
    state.receipts = {};
    await expect(closeGroupCardRefundPaidAnotherWay(closeInput)).rejects.toMatchObject({ status: 409, message: GROUP_CARD_REFUND_STRIPE_UNREADABLE });
    expect(state.transactions).toBe(0);
    nothingWritten();
  });

  it("refuses when the settlement moved to another payment between the read and the lock", async () => {
    state.settlementUnderLock = { 1: settlement({ stripePaymentIntentId: "pi_3" }) };
    await expect(closeGroupCardRefundPaidAnotherWay(closeInput)).rejects.toMatchObject({ status: 409, message: DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING });
    nothingWritten();
  });
});

describe("the settlement's status moved between the read and the lock (ALP-1454)", () => {
  const CHANGED = { status: 409, message: DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING };

  it.each([["SUCCEEDED", "PARTIALLY_REFUNDED"], ["PARTIALLY_REFUNDED", "REFUNDED"], ["REFUNDED", "PARTIALLY_REFUNDED"]])(
    "MUTATION: a per-joiner close goes ahead from %s to %s on the same payment", async (read, locked) => {
      state.settlement = settlement({ status: read });
      state.settlementUnderLock = { 1: settlement({ status: locked }) };
      await expect(closeGroupCardRefundPaidAnotherWay(closeInput)).resolves.toMatchObject({ outcome: "bank", amountCents: 4_500 });
      expect(state.bankCloses).toHaveLength(1);
    });

  it.each([
    ["another payment", { status: "PARTIALLY_REFUNDED", stripePaymentIntentId: "pi_3" }],
    ["another settlement", { status: "PARTIALLY_REFUNDED", id: "settle2" }],
    ["a payment not taken yet", { status: "PENDING" }],
  ])("a per-joiner close is refused on %s", async (_name, locked) => {
    state.settlementUnderLock = { 1: settlement(locked) };
    await expect(closeGroupCardRefundPaidAnotherWay(closeInput)).rejects.toMatchObject(CHANGED);
    expect([state.claims, state.tasks, state.bankCloses]).toEqual([[], [], []]);
  });

  // #5631: the flip that divides a saved split replaces it in the same update, so the status says the split has changed.
  // From REFUNDED nothing is owed on either side: the amount check passes and only the exact status refuses.
  it.each([["SUCCEEDED", 4_500], ["REFUNDED", 0]])("MUTATION: a whole-group close read at %s is refused once its split was divided underneath it", async (status, owedCents) => {
    state.operation = dead({ idempotencyKey: LEGACY_ROW, bookingId: "org-booking", paymentId: "pay-org" });
    state.settlement = settlement({ status });
    state.settlementUnderLock = { 1: settlement({ status: "PARTIALLY_REFUNDED", refundPlan: { "joiner-a": 1_500, "joiner-b": 3_000, dividedFrom: { "joiner-a": 4_500 } } }) };
    await expect(closeGroupCardRefundPaidAnotherWay({ ...closeInput, amountCents: owedCents, expectedOwedCents: owedCents })).rejects.toMatchObject(CHANGED);
    expect([state.claims, state.tasks, state.paymentUpdateMany, state.settlementUpdates]).toEqual([[], [], [], []]);
  });
});

describe("every Paid another way outcome writes the officer's one audit row", () => {
  const audited = () => state.audits.filter((row) => row.action === "booking-payment.card-refund.paid-another-way");

  it.each([
    ["a per-joiner refund Stripe already has", "child", true, "recorded-stripe"],
    ["a per-joiner bank payment", "child", false, "bank"],
    ["an old whole-group refund Stripe already has", "legacy", true, "recorded-stripe"],
    ["an old whole-group bank payment", "legacy", false, "bank"],
  ] as const)("%s", async (_name, kind, onStripe, outcome) => {
    if (kind === "legacy") state.operation = dead({ idempotencyKey: LEGACY_ROW, bookingId: "org-booking", paymentId: "pay-org" });
    if (onStripe) state.refunds = [liveRefund(kind === "child" ? { metadata: { organiserChildRefundKey: CHILD_ROW } } : {})];
    await closeGroupCardRefundPaidAnotherWay(closeInput);
    expect(audited()).toHaveLength(1);
    expect(audited()[0]).toMatchObject({
      category: "payment",
      actorMemberId: closeInput.actingMemberId,
      metadata: expect.objectContaining({ outcome, organiserCard: true }),
    });
  });

  it("an already-refunded old whole-group settlement is audited too", async () => {
    state.operation = dead({ idempotencyKey: LEGACY_ROW, bookingId: "org-booking", paymentId: "pay-org" });
    state.settlement = settlement({ status: "REFUNDED" });
    await closeGroupCardRefundPaidAnotherWay({ ...closeInput, amountCents: 0, expectedOwedCents: 0 });
    expect(audited()).toEqual([expect.objectContaining({ metadata: expect.objectContaining({ outcome: "mirrors" }) })]);
  });
});

describe("paid another way for an old whole-group refund", () => {
  beforeEach(() => {
    state.operation = dead({ idempotencyKey: LEGACY_ROW, bookingId: "org-booking", paymentId: "pay-org" });
  });

  it("a matching unkeyed refund flips the settlement, mirrors, and enqueues the card note", async () => {
    state.refunds = [liveRefund()];
    const result = await closeGroupCardRefundPaidAnotherWay(closeInput);
    expect(result.outcome).toBe("recorded-stripe");
    expect(state.processRefunds).toBe(0);
    expect(state.settlementUpdates[0]?.data?.status).toBe("PARTIALLY_REFUNDED");
    expect(state.paymentUpdateMany).toHaveLength(1);
    expect(state.enqueues).toHaveLength(1);
    expect(state.alerts).toHaveLength(0);
    expect(state.paymentRefundCreates).toBe(0);
  });

  it("with no such refund, flips and mirrors, sends no card note, and queues the joiner's bank refund note", async () => {
    const result = await closeGroupCardRefundPaidAnotherWay(closeInput);
    expect(result).toMatchObject({ outcome: "bank", xeroQueued: "refund-note" });
    expect(state.settlementUpdates).toHaveLength(1);
    expect(state.paymentUpdateMany).toHaveLength(1);
    expect(state.enqueues).toHaveLength(0);
    expect(state.alerts).toEqual([]);
    // #5267: the joiner's own record, keyed on the row and the joiner, and its note.
    expect(state.tasks).toEqual([
      expect.objectContaining({ bookingId: "joiner-a", paymentId: "pay-joiner-a", amountCents: 4_500, occurrenceKey: "card-refund-paid-another-way:op-1:child:joiner-a" }),
    ]);
    expect(state.xeroQueues).toEqual([expect.objectContaining({ close: expect.objectContaining({ paymentId: "pay-joiner-a", bookingId: "joiner-a", amountCents: 4_500 }) })]);
    // The plan's refund line is the joiner's bank refund: the record posts no second one.
    expect(state.ledger.flat().filter((row) => row.kind === "BANK_REFUND")).toHaveLength(0);
    // #4851 review: the plan's own note, which the ledger census reads to expect bank refund lines.
    expect(state.claims[0]).toEqual(expect.objectContaining({ data: expect.objectContaining({ lastError: LEGACY_GROUP_REFUND_PAID_BY_BANK_NOTE }) }));
  });

  it("#5267: two joiners each get a note for their share, adding up to what the bank paid", async () => {
    state.settlement = settlement({ refundPlan: { "joiner-a": 4_500, "joiner-b": 3_000 } });
    const result = await closeGroupCardRefundPaidAnotherWay({ ...closeInput, amountCents: 7_500, expectedOwedCents: 7_500 });
    expect(result).toMatchObject({ outcome: "bank", amountCents: 7_500, xeroQueued: "refund-note" });
    expect(state.tasks.map((task) => task.occurrenceKey)).toEqual([
      "card-refund-paid-another-way:op-1:child:joiner-a",
      "card-refund-paid-another-way:op-1:child:joiner-b",
    ]);
    expect(state.xeroQueues.reduce((sum, queued) => sum + (queued.close.amountCents as number), 0)).toBe(7_500);
    expect(state.alerts).toEqual([]);
    // #5466 MUTATION: recount the settlement row's own payment alone and the other joiner's shared notes are left behind.
    expect(new Set(sharedNotes.recountAfterCardReturn.mock.calls.slice(-2).map(([paymentId]) => paymentId)).size).toBe(2);
  });

  it("#5631: a saved split a booking has left is divided among the rest, the stored plan and the audit keeping both", async () => {
    state.settlement = settlement({ refundPlan: { "joiner-a": 1_000, "joiner-b": 2_500, "joiner-gone": 1_000 } });
    state.missingBookings = ["joiner-gone"];
    await expect(closeGroupCardRefundPaidAnotherWay(closeInput)).resolves.toMatchObject({ outcome: "bank", amountCents: 4_500, xeroQueued: "refund-note" });
    // joiner-a is worth $45.00 and joiner-b $90.00 now: one third and two thirds of the $45.00.
    expect(state.tasks.map((task) => [task.occurrenceKey, task.amountCents])).toEqual([
      ["card-refund-paid-another-way:op-1:child:joiner-a", 1_500],
      ["card-refund-paid-another-way:op-1:child:joiner-b", 3_000],
    ]);
    expect(state.xeroQueues.map((queued) => queued.close.amountCents)).toEqual([1_500, 3_000]);
    const savedPlan = { "joiner-a": 1_000, "joiner-b": 2_500, "joiner-gone": 1_000 };
    expect(state.settlementUpdates).toEqual([expect.objectContaining({
      data: { status: "PARTIALLY_REFUNDED", refundPlan: { "joiner-a": 1_500, "joiner-b": 3_000, dividedFrom: savedPlan } },
    })]);
    const audit = state.audits.find((row) => row.action === "booking-payment.card-refund.paid-another-way") as { summary?: string; metadata?: Record<string, unknown> };
    expect(audit.summary).toContain("divided between the joiners in proportion to their current booking value");
    expect(audit.metadata?.division).toEqual({
      savedPlan,
      joiners: [{ bookingId: "joiner-a", valueCents: 4_500, shareCents: 1_500 }, { bookingId: "joiner-b", valueCents: 9_000, shareCents: 3_000 }],
      leftOut: [{ bookingId: "joiner-gone", savedCents: 1_000, reason: "gone" }],
    });
  });

  it("#5631: a saved split that still fits is recorded as saved, with no division written", async () => {
    await closeGroupCardRefundPaidAnotherWay(closeInput);
    expect(state.settlementUpdates).toEqual([expect.objectContaining({ data: { status: "PARTIALLY_REFUNDED" } })]);
    expect(state.audits[0]?.metadata).not.toHaveProperty("division");
  });

  it("#5631: refuses while the group's cancellation is unfinished, writing nothing", async () => {
    state.cancelInProgress = true;
    await expect(closeGroupCardRefundPaidAnotherWay(closeInput)).rejects.toMatchObject({ status: 409, message: GROUP_CANCEL_IN_PROGRESS_MESSAGE });
    expect([state.settlementUpdates, state.claims, state.tasks, state.audits]).toEqual([[], [], [], []]);
  });

  it("#4851 review, #5631: refuses a refund the remaining joiners cannot hold, writing nothing", async () => {
    // joiner-b's booking is gone, and joiner-a's $45.00 payment cannot take the whole $75.00.
    state.settlement = settlement({ refundPlan: { "joiner-a": 4_500, "joiner-b": 3_000 } });
    state.missingBookings = ["joiner-b"];
    await expect(
      closeGroupCardRefundPaidAnotherWay({ ...closeInput, amountCents: 7_500, expectedOwedCents: 7_500 }),
    ).rejects.toMatchObject({ status: 409, message: GROUP_CARD_REFUND_LEGACY_PLAN_MISMATCH });
    expect(state.settlementUpdates).toHaveLength(0);
    expect(state.paymentUpdateMany).toHaveLength(0);
    expect(state.claims).toHaveLength(0);
    expect(state.alerts).toHaveLength(0);
    expect(state.xeroQueues).toHaveLength(0);
    expect(state.audits.filter((row) => row.action === "booking-payment.card-refund.paid-another-way")).toHaveLength(0);
  });

  it("an already-refunded settlement only finishes the mirrors", async () => {
    state.settlement = settlement({ status: "REFUNDED" });
    const result = await closeGroupCardRefundPaidAnotherWay({ ...closeInput, amountCents: 0, expectedOwedCents: 0 });
    expect(result.outcome).toBe("mirrors");
    expect(state.settlementUpdates).toHaveLength(0);
    expect(state.paymentUpdateMany).toHaveLength(1);
    expect(state.alerts).toHaveLength(0);
    expect(state.tasks).toHaveLength(0);
  });

  it("refuses any other live refund", async () => {
    state.refunds = [liveRefund({ amount: 100 })];
    await expect(closeGroupCardRefundPaidAnotherWay(closeInput)).rejects.toBeInstanceOf(DeadCardRefundActionError);
    expect(state.settlementUpdates).toHaveLength(0);
    expect(state.claims).toHaveLength(0);
  });
});

describe("try the card again", () => {
  const again = (expectedOwedCents = 4_500) =>
    tryOrganiserChildCardRefundAgain({ operationId: "op-1", expectedOwedCents, actingMemberId: "officer-1" });

  it("re-arms a row Stripe has not refunded, due now, attempts back to 0", async () => {
    const result = await again();
    expect(result.nextRetryAt).toBe(FROZEN.toISOString());
    expect(state.claims[0]).toEqual(
      expect.objectContaining({ data: expect.objectContaining({ status: "PENDING", attempts: 0, nextRetryAt: FROZEN }) }),
    );
    expect(state.audits[0]?.action).toBe("booking-payment.card-refund.try-card-again");
    expect(state.processRefunds).toBe(0);
  });

  it("#4851 review: marks the slice re-armed, keeping every other field, so the recovery audit stays owed", async () => {
    await again();
    expect((state.claims[0] as { data: { allocationPlan: unknown } }).data.allocationPlan).toEqual([
      { paymentTransactionId: "organiser-child", amountCents: 4_500, rearmedAt: FROZEN.toISOString() },
    ]);
  });

  it("does not re-arm when Stripe already has this refund", async () => {
    state.refunds = [liveRefund({ metadata: { organiserChildRefundKey: CHILD_ROW } })];
    await expect(again()).rejects.toMatchObject({ status: 409, message: GROUP_CARD_REFUND_ALREADY_ON_STRIPE });
    expect(state.claims).toHaveLength(0);
  });

  it("a refusal still inside Stripe's replay window is re-armed due then, not now", async () => {
    const created = Math.floor(FROZEN.getTime() / 1000);
    state.refunds = [liveRefund({ status: "failed", created, metadata: { organiserChildRefundKey: CHILD_ROW } })];
    const result = await again();
    const due = organiserChildRearmAt(state.refunds as never, CHILD_ROW, FROZEN);
    expect(due.getTime()).toBeGreaterThan(FROZEN.getTime());
    expect(result.nextRetryAt).toBe(due.toISOString());
  });

  it("refuses the old whole-group key", async () => {
    state.operation = dead({ idempotencyKey: LEGACY_ROW, bookingId: "org-booking" });
    await expect(again()).rejects.toMatchObject({ status: 409, message: LEGACY_GROUP_CARD_REFUND_TRY_AGAIN_REFUSAL });
    expect(state.claims).toHaveLength(0);
  });
});

describe("the executor reads Stripe before every send", () => {
  const requests: unknown[] = [];
  beforeEach(() => { requests.length = 0; });
  const seam = {
    getPaymentIntent: async (id: string) => {
      state.intentReads.push(id);
      if (!state.intent) throw new Error("stripe down");
      return state.intent;
    },
    listRefundsForPaymentIntent: async () => state.refunds,
    processRefund: async (request: unknown) => {
      state.processRefunds += 1;
      state.steps.push("send");
      requests.push(request);
      return { id: "re_sent", amount: 4_500, status: "succeeded", metadata: { organiserChildRefundKey: CHILD_ROW } };
    },
  };

  it("an attempt counted as 1 records a live refund for the key and does not call processRefund", async () => {
    state.operation = dead({ attempts: 1 });
    state.refunds = [liveRefund({ metadata: { organiserChildRefundKey: CHILD_ROW } })];
    await processOrganiserChildRefundOperation(state.operation as unknown as PaymentRecoveryOperation, { currencyCode: "NZD", locale: "en-NZ" }, seam as never);
    expect(state.processRefunds).toBe(0);
    expect(state.refundRecords).toHaveLength(1);
    // #4518: nothing is sent, so nothing new is held; the recorded refund answers what the lost request reserved.
    expect(state.reservations).toEqual([]);
    expect(state.refundCash).toEqual([{ paymentId: "pay-1", attemptKeys: new Map([["re_1", CHILD_ROW]]) }]);
  });

  it("#4518: holds the refund against the organiser's payment before Stripe is asked, and asks it for exactly what it always did", async () => {
    state.operation = dead({ attempts: 1 });
    state.refunds = [];
    await processOrganiserChildRefundOperation(state.operation as unknown as PaymentRecoveryOperation, { currencyCode: "NZD", locale: "en-NZ" }, seam as never);
    // MUTATION: skipping the reservation, or sending first, fails here.
    expect(state.steps).toEqual(["reserve", "send"]);
    expect(state.reservations).toEqual([{
      paymentId: "pay-1", obligation: { scope: "cancellation", id: "child-1" }, attemptKey: CHILD_ROW, senderKeyPrefix: CHILD_ROW,
      paymentTransactionId: null, heldByIntent: "pi_1", amountCents: 4_500, planAttemptKeys: [CHILD_ROW], failedRefundFreesKey: true,
    }]);
    expect(requests).toEqual([{
      paymentIntentId: "pi_1", amountCents: 4_500, idempotencyKey: "organiser_child_refund_cancel_settle_child-1",
      metadata: { bookingId: "child-1", groupBookingSettlementId: "settle1", organiserChildRefundKey: "organiser_child_refund_cancel_settle_child-1", reason: "organiser_cancellation" },
    }]);
    expect(state.refundCash).toEqual([{ paymentId: "pay-1", attemptKeys: new Map([["re_sent", CHILD_ROW]]) }]);
  });

  it("#4518: a refund the journal will not hold is never sent and records nothing", async () => {
    state.operation = dead({ attempts: 1 });
    state.refunds = [];
    state.reservationRefusal = new Error("over the cap");
    await expect(processOrganiserChildRefundOperation(state.operation as unknown as PaymentRecoveryOperation, { currencyCode: "NZD", locale: "en-NZ" }, seam as never))
      .rejects.toThrow("over the cap");
    expect(requests).toEqual([]);
    expect(state.refundRecords).toEqual([]);
    expect(state.claims).toEqual([]);
  });

  describe("ALP-1424: after the group was paid again", () => {
    const send = () => processOrganiserChildRefundOperation(state.operation as unknown as PaymentRecoveryOperation, { currencyCode: "NZD", locale: "en-NZ" }, seam as never);
    const nothingMoved = () => expect([requests, state.reservations, state.refundRecords, state.refundCash, state.paymentUpdates, state.settlementUpdates, state.claims]).toEqual([[], [], [], [], [], [], []]);
    beforeEach(() => {
      state.operation = dead({ attempts: 1 });
      state.settlement = settlement(PAID_AGAIN);
      state.receipts = { pi_1: 9_000, pi_2: 4_500 };
    });

    it("MUTATION: sends and records the refund out of its own payment, and leaves the later payment's status alone", async () => {
      await send();
      expect(requests).toEqual([expect.objectContaining({ paymentIntentId: "pi_1", amountCents: 4_500, metadata: expect.objectContaining({ groupBookingSettlementId: "settle1" }) })]);
      expect(state.settlementUpdates).toEqual([expect.objectContaining({ where: expect.objectContaining({ id: "settle1", stripePaymentIntentId: "pi_1" }) })]);
      expect(state.intentReads).toEqual([]);
    });

    it("refuses a payment of another group before anything is reserved or sent", async () => {
      state.receipts = { pi_2: 4_500 };
      state.intent = groupIntent("another-group");
      await expect(send()).rejects.toThrow("does not match its group's combined card payment");
      nothingMoved();
    });

    it("a Stripe read that fails opens no transaction and writes nothing", async () => {
      state.receipts = {};
      await expect(send()).rejects.toThrow("stripe down");
      expect(state.transactions).toBe(0);
      nothingMoved();
    });

    it("sends nothing when more is owed out of the payment than it took", async () => {
      state.owed = [dead(), dead({ id: "op-2", amountCents: 1 })];
      await expect(send()).rejects.toThrow("$90.01 is refunded, owed or paid by bank");
      nothingMoved();
    });

    it("MUTATION: repeats the proof under the lock before it sends", async () => {
      // On `pi_1` when read; moved on before the lock, with nothing that proves `pi_1` any more.
      state.receipts = {};
      state.settlement = settlement();
      state.settlementUnderLock = { 1: settlement(PAID_AGAIN) };
      await expect(send()).rejects.toThrow("does not match its group's combined card payment");
      nothingMoved();
    });

    it("MUTATION: repeats the proof under the lock before it records, leaving the sent refund for the next attempt to find", async () => {
      state.receipts = {};
      state.settlement = settlement();
      state.settlementUnderLock = { 2: settlement(PAID_AGAIN) };
      await expect(send()).rejects.toThrow("does not match its group's combined card payment");
      expect(requests).toHaveLength(1);
      expect([state.refundRecords, state.claims]).toEqual([[], []]);
    });
  });

  it("the first attempt, finding no refund for the key, still sends", async () => {
    state.operation = dead({ attempts: 1 });
    state.refunds = [];
    await processOrganiserChildRefundOperation(state.operation as unknown as PaymentRecoveryOperation, { currencyCode: "NZD", locale: "en-NZ" }, seam as never);
    expect(state.processRefunds).toBe(1);
  });

  // #4851 review: the re-arm restarts attempts at 0, so attempt 1 of a re-armed
  // debt must still say, in the audit trail, that the owed money went back.
  const recovered = () => state.audits.filter((row) => row.action === "booking.payment.refund_recovered");

  it("a re-armed debt whose first attempt sends writes the recovery audit", async () => {
    state.operation = dead({
      attempts: 1,
      allocationPlan: [{ paymentTransactionId: "organiser-child", amountCents: 4_500, rearmedAt: FROZEN.toISOString() }],
    });
    await processOrganiserChildRefundOperation(state.operation as unknown as PaymentRecoveryOperation, { currencyCode: "NZD", locale: "en-NZ" }, seam as never);
    expect(state.processRefunds).toBe(1);
    expect(recovered()).toEqual([expect.objectContaining({ metadata: expect.objectContaining({ rearmed: true, attempts: 1 }) })]);
  });

  it("a first attempt never re-armed writes no recovery audit", async () => {
    state.operation = dead({ attempts: 1 });
    await processOrganiserChildRefundOperation(state.operation as unknown as PaymentRecoveryOperation, { currencyCode: "NZD", locale: "en-NZ" }, seam as never);
    expect(state.processRefunds).toBe(1);
    expect(recovered()).toEqual([]);
  });
});

describe("one row, one winner", () => {
  it("a bank close that commits leaves the re-arm matching nothing", async () => {
    await closeGroupCardRefundPaidAnotherWay(closeInput);
    await expect(
      tryOrganiserChildCardRefundAgain({ operationId: "op-1", expectedOwedCents: 4_500, actingMemberId: "officer-1" }),
    ).rejects.toMatchObject({ status: 409 });
    expect(state.claims).toHaveLength(2);
    expect(state.tasks).toHaveLength(1);
  });
});

describe("the list", () => {
  it("lists a per-joiner row and a legacy row, including one with nothing unsent", async () => {
    const child = { ...dead(), payment: paymentRow("pay-1") };
    const legacyOpen = dead({ id: "op-legacy", idempotencyKey: LEGACY_ROW, bookingId: "org-booking" });
    const legacyDone = dead({ id: "op-done", idempotencyKey: "group_settlement_refund_recovery_settle-done", bookingId: "org-booking" });
    state.operations = [child, legacyOpen, legacyDone];
    state.settlements = [
      settlement(),
      settlement({ id: "settle-done", status: "REFUNDED" }),
    ];
    const rows = await listDeadCardRefunds();
    const byId = new Map(rows.map((row) => [row.operationId, row]));
    expect(byId.get("op-1")).toMatchObject({
      settleKind: "organiser-child",
      owedCents: 4_500,
      wholeAmountOnly: true,
      // #5267: the joiner's invoice is credited, as the close will.
      xeroRefundNote: "now",
      tryCardAgainRefusal: null,
      laterStripeRefunds: [],
      paidAnotherWayRefusal: null,
    });
    expect(byId.get("op-legacy")).toMatchObject({
      settleKind: "legacy-group",
      owedCents: 4_500,
      xeroRefundNote: "all-joiners",
      tryCardAgainRefusal: LEGACY_GROUP_CARD_REFUND_TRY_AGAIN_REFUSAL,
      paidAnotherWayRefusal: null,
    });
    expect(byId.get("op-done")).toMatchObject({ settleKind: "legacy-group", owedCents: 0 });
    state.settlements = [settlement({ refundPlan: { "joiner-a": 2_000, "joiner-b": 2_500 } })];
    expect((await listDeadCardRefunds()).find((row) => row.operationId === "op-legacy")?.xeroRefundNote).toBe("some-joiners");
  });

  it("#5631: the dialog's Xero promise is read from the divided split the close will record, not the saved one", async () => {
    state.operations = [dead({ id: "op-legacy", idempotencyKey: LEGACY_ROW, bookingId: "org-booking" })];
    state.settlements = [settlement({ refundPlan: { "joiner-a": 2_000, "joiner-gone": 2_500 } })];
    state.missingBookings = ["joiner-gone"];
    // The whole $45.00 goes to the one joiner left, who has an invoice. MUTATION: over the saved split this reads "some-joiners".
    expect((await listDeadCardRefunds())[0]).toMatchObject({ owedCents: 4_500, xeroRefundNote: "all-joiners" });
  });
});
