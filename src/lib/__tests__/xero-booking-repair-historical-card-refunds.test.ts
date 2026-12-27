/**
 * #5269: a card refund on a bank transfer made before the app raised a note
 * for each one. The repair lists it, and recording a note the treasurer
 * already raised in Xero writes once and then lists nothing.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyLinkMetadataMerge, isLinkMetadataMergeStatement, readLinkMetadataMerge } from "./support/xero-link-metadata-merge-double";
import { matchesWhere, type WhereInput } from "./support/prisma-where";

const harness = vi.hoisted(() => ({
  getCreditNotes: vi.fn(),
  getInvoice: vi.fn(),
  cutoverSeconds: Math.floor(Date.parse("2026-06-01T00:00:00.000Z") / 1000),
  lockFail: false,
  periodLockDate: null as Date | null,
  endOfYearLockDate: null as Date | null,
  reconcile: vi.fn(async (_creditNoteId: string) => ({})),
  prisma: {} as Record<string, unknown>,
}));

vi.mock("@/lib/prisma", () => ({ prisma: harness.prisma }));
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/xero-api-client", () => ({
  getAuthenticatedXeroClient: vi.fn(async () => ({
    xero: { accountingApi: { getCreditNotes: harness.getCreditNotes, getInvoice: harness.getInvoice } },
    tenantId: "tenant",
  })),
  callXeroApi: (call: () => unknown) => call(),
}));
vi.mock("@/lib/xero-inbound/credit-note", () => ({ reconcileXeroCreditNote: (id: string) => harness.reconcile(id) }));
vi.mock("@/lib/xero-error-alert", () => ({ notifyXeroSyncError: vi.fn() }));
vi.mock("@/lib/card-refund-own-note-share", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/card-refund-own-note-share");
  return { ...actual, cardRefundNoteCutoverSeconds: async () => harness.cutoverSeconds };
});
vi.mock("@/lib/xero-organisation", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-organisation");
  return {
    ...actual,
    getXeroLockDates: async () => {
      if (harness.lockFail) throw new Error("xero down");
      return { periodLockDate: harness.periodLockDate, endOfYearLockDate: harness.endOfYearLockDate };
    },
  };
});
vi.mock("@/lib/club-time-zone-runtime", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/club-time-zone-runtime");
  const { requireClubTimeZone } = await import("@/lib/club-time/zone");
  return { ...actual, readClubTimeZoneOutsideRequest: async () => requireClubTimeZone("Pacific/Auckland") };
});

type Row = Record<string, unknown> & { id: string };

const LINK_COLUMNS = {
  localModel: null, localId: null, xeroObjectType: null, xeroObjectId: null, xeroObjectNumber: null, xeroObjectUrl: null,
  role: null, active: true, metadata: null, createdAt: null as Date | null,
};
const OPERATION_COLUMNS = {
  direction: null, entityType: null, operationType: null, localModel: null, localId: null, status: null, queueType: null,
  requestPayload: null, responsePayload: null, correlationKey: null, idempotencyKey: null, xeroObjectType: null,
  xeroObjectId: null, xeroObjectNumber: null, manuallyResolvedAt: null, manuallyResolvedReason: null,
  manuallyResolvedById: null, replayable: null, lastErrorCode: null, startedAt: null, completedAt: null, createdAt: null as Date | null,
};

function table() {
  const rows: Row[] = [];
  let seq = 0;
  const nextId = () => `row-${++seq}`;
  const project = (row: Row, select?: Record<string, unknown>): Record<string, unknown> => {
    if (!select) return { ...row };
    const out: Record<string, unknown> = {};
    for (const [key, spec] of Object.entries(select)) {
      if (spec === true) out[key] = row[key];
      else if (spec && typeof spec === "object" && "select" in spec) {
        const child = row[key];
        out[key] = child && typeof child === "object" ? project(child as Row, (spec as { select: Record<string, unknown> }).select) : child ?? null;
      }
    }
    return out;
  };
  const sort = (matched: Row[], orderBy: unknown): Row[] => {
    const orders = Array.isArray(orderBy) ? orderBy : [orderBy];
    return [...matched].sort((left, right) => {
      for (const item of orders) {
        const [key, dir] = Object.entries(item as Record<string, string>)[0]!;
        const av = left[key];
        const bv = right[key];
        if (av === bv) continue;
        const a = av instanceof Date ? av.getTime() : av;
        const b = bv instanceof Date ? bv.getTime() : bv;
        const less = (a as number) < (b as number) || (typeof a === "string" && typeof b === "string" && a < b);
        const cmp = less ? -1 : 1;
        return dir === "desc" ? -cmp : cmp;
      }
      return 0;
    });
  };
  const where = (row: Row, filter: unknown) => !filter || matchesWhere(row, filter as WhereInput);
  return {
    rows,
    async findMany(args: { where?: unknown; select?: Record<string, unknown>; orderBy?: unknown } = {}) {
      let matched = rows.filter((row) => where(row, args.where));
      if (args.orderBy) matched = sort(matched, args.orderBy);
      return matched.map((row) => project(row, args.select));
    },
    async findFirst(args: { where?: unknown; select?: Record<string, unknown>; orderBy?: unknown } = {}) {
      const [first] = await this.findMany(args);
      return first ?? null;
    },
    async findUnique(args: { where: unknown; select?: Record<string, unknown> }) {
      const found = rows.filter((row) => where(row, args.where));
      return found[0] ? project(found[0], args.select) : null;
    },
    async findUniqueOrThrow(args: { where: unknown; select?: Record<string, unknown> }) {
      const found = await this.findUnique(args);
      if (!found) throw new Error("record not found");
      return found;
    },
    async count(args: { where?: unknown } = {}) {
      return rows.filter((row) => where(row, args.where)).length;
    },
    async create(args: { data: Record<string, unknown>; select?: Record<string, unknown> }) {
      const row = { id: nextId(), createdAt: new Date(), ...args.data } as Row;
      rows.push(row);
      return project(row, args.select);
    },
    async createMany(args: { data: Record<string, unknown>[]; skipDuplicates?: boolean }) {
      let count = 0;
      for (const data of args.data) {
        const row = { id: nextId(), createdAt: new Date(), ...data } as Row;
        if (args.skipDuplicates) {
          const key = ["localModel", "localId", "xeroObjectType", "xeroObjectId", "role"];
          const exists = rows.some((existing) => key.every((part) => existing[part] === row[part]));
          if (exists) continue;
        }
        rows.push(row);
        count += 1;
      }
      return { count };
    },
    async updateMany(args: { where: unknown; data: Record<string, unknown> }) {
      let count = 0;
      for (const row of rows) {
        if (!where(row, args.where)) continue;
        Object.assign(row, args.data);
        count += 1;
      }
      return { count };
    },
    async upsert(args: { where: unknown; create: Record<string, unknown>; update: Record<string, unknown> }) {
      const found = rows.find((row) => where(row, args.where));
      if (found) {
        Object.assign(found, args.update);
        return { ...found };
      }
      const row = { id: nextId(), createdAt: new Date(), ...args.create } as Row;
      rows.push(row);
      return { ...row };
    },
    async groupBy(args: { by: string[]; where?: unknown; _sum?: Record<string, boolean>; _count?: { _all?: boolean } }) {
      const matched = rows.filter((row) => where(row, args.where));
      const groups = new Map<string, Row[]>();
      for (const row of matched) {
        const key = args.by.map((field) => String(row[field])).join("\u0000");
        const bucket = groups.get(key) ?? [];
        bucket.push(row);
        groups.set(key, bucket);
      }
      return [...groups.values()].map((bucket) => {
        const out: Record<string, unknown> = {};
        for (const field of args.by) out[field] = bucket[0]![field];
        if (args._sum) {
          const sum: Record<string, number> = {};
          for (const field of Object.keys(args._sum)) {
            sum[field] = bucket.reduce((total, row) => total + (typeof row[field] === "number" ? row[field] : 0), 0);
          }
          out._sum = sum;
        }
        if (args._count) out._count = { _all: bucket.length };
        return out;
      });
    },
  };
}

const links = table();
const operations = table();
// Rows the repair inserts do not pass through `blank`, so a column Prisma would
// leave null is missing, and a filter on it is not a match the harness can ignore.
const createOperation = operations.create.bind(operations);
operations.create = (args) => {
  const data = { ...args.data };
  for (const [key, value] of Object.entries(OPERATION_COLUMNS)) {
    if (!(key in data)) data[key] = value;
  }
  return createOperation({ ...args, data });
};
const payments = table();
const refunds = table();
const tasks = table();
const recoveries = table();
const transactions = table();
const members = table();
const audits = table();
const locks: string[] = [];

function executeRaw(template: TemplateStringsArray, ...values: unknown[]) {
  const sql = template.join("?");
  if (sql.includes("pg_advisory_xact_lock(1)")) locks.push("lock(1)");
  else if (sql.includes("FOR NO KEY UPDATE")) locks.push(`payment:${String(values[0])}`);
  if (!isLinkMetadataMergeStatement(template)) return 1;
  const merge = readLinkMetadataMerge(values);
  const row = links.rows.find((candidate) => candidate.id === merge.linkId);
  if (row) row.metadata = applyLinkMetadataMerge(row.metadata, merge);
  return 1;
}

const memory = {
  payment: payments,
  paymentRefund: refunds,
  xeroObjectLink: links,
  xeroSyncOperation: operations,
  manualRefundTask: tasks,
  paymentRecoveryOperation: recoveries,
  paymentTransaction: transactions,
  member: members,
  auditLog: audits,
  $executeRaw: executeRaw,
  $queryRaw: async () => {
    throw new Error("this test does not run raw reads");
  },
};
const db = memory as typeof memory & {
  $transaction: (fn: (tx: typeof memory) => Promise<unknown>) => Promise<unknown>;
};
db.$transaction = async (fn) => fn(db);
Object.assign(harness.prisma, db);

const { historicalCardRefundRepair } = await import("@/lib/xero-booking-repair-historical-card-refunds");
const { resolveRefundNoteEligibleCash } = await import("@/lib/refund-note-eligible-cash");
const { assertHistoricalCardRefundRecording, recordHistoricalCardRefundNote } = await import(
  "@/lib/xero-booking-repair-historical-card-refund-record"
);
const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
const { ManualBookingPaymentError } = await import("@/lib/manual-booking-payment-error");

const PAYMENT_ID = "pay-1";
const REFUND_ID = "re_hist";
const INTENT = "pi-1";
const INVOICE_ID = "inv-1";
const ACTOR = "officer-1";
const SCOPE = { bookingId: "book-1", paymentId: PAYMENT_ID };

function blank(columns: Record<string, unknown>, data: Record<string, unknown>): Row {
  return { id: "unused", ...columns, ...data } as Row;
}

function reset() {
  for (const model of [links, operations, payments, refunds, tasks, recoveries, transactions, members, audits]) model.rows.length = 0;
  locks.length = 0;
  harness.lockFail = false;
  harness.periodLockDate = null;
  harness.endOfYearLockDate = null;
  harness.cutoverSeconds = Math.floor(Date.parse("2026-06-01T00:00:00.000Z") / 1000);
  harness.reconcile.mockClear();
  harness.getCreditNotes.mockReset();
  harness.getInvoice.mockReset();
  harness.getInvoice.mockResolvedValue({ body: { invoices: [{ contact: { contactID: "contact-sam" } }] } });
  members.rows.push({ id: ACTOR } as Row);
  payments.rows.push(blank(LINK_COLUMNS, {
    id: PAYMENT_ID,
    bookingId: SCOPE.bookingId,
    source: "INTERNET_BANKING",
    refundedAmountCents: 5_000,
    xeroInvoiceId: INVOICE_ID,
    xeroInvoiceNumber: "INV-9",
    xeroRefundCreditNoteId: null,
    booking: { status: "CONFIRMED", member: { xeroContactId: "contact-sam" }, organisation: null },
  }));
  refunds.rows.push(blank(OPERATION_COLUMNS, {
    id: "refund-row",
    paymentId: PAYMENT_ID,
    stripeRefundId: REFUND_ID,
    stripePaymentIntentId: INTENT,
    amountCents: 5_000,
    status: "succeeded",
    stripeCreatedAt: new Date("2026-01-15T00:00:00.000Z"),
    createdAt: new Date("2026-01-15T00:00:00.000Z"),
  }));
  links.rows.push(blank(LINK_COLUMNS, {
    id: "sweep",
    localModel: "Payment",
    localId: PAYMENT_ID,
    xeroObjectType: "PAYMENT",
    xeroObjectId: "xero-pay",
    role: "CREDIT_RELEASE_PAYMENT",
    active: true,
    metadata: { invoiceId: INVOICE_ID, amountCents: 5_000, paymentIntentId: INTENT, notesRefunds: true },
    createdAt: new Date("2026-01-16T00:00:00.000Z"),
  }));
}

function liveNote(over: Record<string, unknown> = {}) {
  return {
    creditNoteID: "cn-1",
    creditNoteNumber: "CN-1",
    status: "AUTHORISED",
    type: "ACCRECCREDIT",
    total: 50,
    updatedDateUTC: new Date("2026-02-01T00:00:00.000Z"),
    contact: { contactID: "contact-sam" },
    allocations: [{ invoice: { invoiceID: INVOICE_ID } }],
    ...over,
  };
}

function addLink(data: Record<string, unknown>) {
  links.rows.push(blank(LINK_COLUMNS, { id: `link-${links.rows.length}`, createdAt: new Date(), ...data }));
}

function addOperation(data: Record<string, unknown>) {
  operations.rows.push(blank(OPERATION_COLUMNS, { id: `op-${operations.rows.length}`, createdAt: new Date(), ...data }));
}

async function report() {
  return historicalCardRefundRepair(SCOPE, memory as never, CLUB_FORMAT_TEST);
}

describe("historical card refunds on the booking repair (#5269)", () => {
  beforeEach(() => {
    reset();
    harness.getCreditNotes.mockResolvedValue({ body: { creditNotes: [liveNote()] } });
  });

  it("lists a missed refund as a missing note, with the booking, invoice, amount and club date", async () => {
    const found = await report();
    expect(found.findings).toHaveLength(1);
    expect(found.findings[0]).toMatchObject({
      code: "HISTORICAL_CARD_REFUND_MISSING_NOTE",
      safeToAutoApply: false,
      details: {
        bookingId: "book-1",
        paymentId: PAYMENT_ID,
        stripeRefundId: REFUND_ID,
        invoiceId: INVOICE_ID,
        invoiceNumber: "INV-9",
        amountCents: 5_000,
        refundAmountCents: 5_000,
        clubDate: "2026-01-15",
        periodLocked: false,
      },
    });
    expect(found.actions).toHaveLength(1);
    expect(found.actions[0]?.safeToAutoApply).toBe(false);
    expect(found.actions[0]?.key).toMatch(/^record:historical-card-refund-note:re_hist:/);
  });

  it("lists nothing once the refund has a note of its own", async () => {
    addOperation({
      direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: PAYMENT_ID,
      xeroObjectId: "cn-own", requestPayload: { cardRefundId: REFUND_ID, queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000 },
      correlationKey: "own",
    });
    addLink({
      localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-own", xeroObjectNumber: "CN-OWN",
      role: "REFUND_CREDIT_NOTE", active: true, metadata: { amountCents: 5_000, status: "AUTHORISED" },
    });
    expect((await report()).findings).toEqual([]);
  });

  it("still lists a missed card refund when a bank hand-back note is larger, and does not shrink the ask to that note", async () => {
    addOperation({
      direction: "OUTBOUND",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "Payment",
      localId: PAYMENT_ID,
      xeroObjectId: "cn-bank",
      requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 30_000, handBackTaskId: "task-bank", paidAnotherWayTaskId: "task-bank" },
    });
    addLink({
      localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-bank", xeroObjectNumber: "CN-BANK",
      role: "REFUND_CREDIT_NOTE", active: true, metadata: { amountCents: 30_000, status: "AUTHORISED", handBackTaskId: "task-bank" },
    });
    const found = await report();
    expect(found.findings).toHaveLength(1);
    expect(found.findings[0]?.code).toBe("HISTORICAL_CARD_REFUND_MISSING_NOTE");
    expect(found.findings[0]?.details).toMatchObject({ amountCents: 5_000, refundAmountCents: 5_000 });
    expect(found.actions).toHaveLength(1);

    links.rows[links.rows.length - 1]!.metadata = { amountCents: 1_000, status: "AUTHORISED", handBackTaskId: "task-bank" };
    const undersized = await report();
    expect(undersized.findings[0]?.code).toBe("HISTORICAL_CARD_REFUND_MISSING_NOTE");
    expect(undersized.findings[0]?.details).toMatchObject({ amountCents: 5_000 });
    expect(undersized.actions).toHaveLength(1);
  });

  it("reports a payment whose other notes already cover the refund, with no action", async () => {
    addLink({
      localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-canon", xeroObjectNumber: "CN-CANON",
      role: "REFUND_CREDIT_NOTE", active: true, metadata: { amountCents: 5_000, status: "AUTHORISED" },
    });
    const found = await report();
    expect(found.actions).toEqual([]);
    expect(found.findings).toHaveLength(1);
    expect(found.findings[0]?.code).toBe("HISTORICAL_CARD_REFUND_MAYBE_COVERED");
    expect(found.findings[0]?.summary).toContain("CN-CANON");
    expect(found.findings[0]?.summary).toContain("$50.00");
  });

  it("lists a refund the app never noted, whenever it was made, and a blocked payment as a check that names the operation", async () => {
    refunds.rows[0]!.stripeCreatedAt = new Date("2026-11-11T00:00:00.000Z");
    refunds.rows[0]!.createdAt = new Date("2026-11-11T00:00:00.000Z");
    expect((await report()).findings[0]?.code).toBe("HISTORICAL_CARD_REFUND_MISSING_NOTE");
    const row = {
      direction: "OUTBOUND",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "Payment",
      localId: PAYMENT_ID,
      status: "PENDING",
      queueType: "REFUND_CREDIT_NOTE",
      replayable: false,
      manuallyResolvedAt: null,
      xeroObjectId: null,
      requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000, cardRefundId: REFUND_ID },
      correlationKey: `payment:${PAYMENT_ID}:refund-credit-note:card-refund:${REFUND_ID}:0:v3`,
    };
    addOperation(row);
    const latest = () => operations.rows[operations.rows.length - 1]!;
    const expectBlocked = async () => {
      const found = await report();
      expect(found.actions).toEqual([]);
      expect(found.findings).toHaveLength(1);
      expect(found.findings[0]?.code).toBe("HISTORICAL_CARD_REFUND_MAYBE_COVERED");
      expect(found.findings[0]?.summary).toContain(String(latest().id));
      expect(found.findings[0]?.summary).toContain("Retry that operation, or mark it resolved, first");
      expect(found.findings[0]?.details).toMatchObject({ blockingOperationId: latest().id });
    };
    await expectBlocked();
    latest().status = "RUNNING";
    await expectBlocked();
    latest().status = "WAITING_PAYMENT";
    await expectBlocked();
    latest().status = "FAILED";
    latest().replayable = false;
    expect((await report()).findings[0]?.code).toBe("HISTORICAL_CARD_REFUND_MISSING_NOTE");
    latest().replayable = true;
    await expectBlocked();
    latest().operationType = "REQUEUE";
    latest().status = "PENDING";
    latest().replayable = false;
    latest().requestPayload = { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000 };
    await expectBlocked();
    latest().operationType = "CREATE";
    latest().status = "SUCCEEDED";
    latest().lastErrorCode = "REFUND_NOTE_UNRECORDED";
    await expectBlocked();
    latest().lastErrorCode = null;
    expect((await report()).findings[0]?.code).toBe("HISTORICAL_CARD_REFUND_MISSING_NOTE");
  });

  it("lists a payment blocked by a replayable failed refund note, naming that operation, with no action", async () => {
    addOperation({
      direction: "OUTBOUND",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "Payment",
      localId: PAYMENT_ID,
      status: "FAILED",
      queueType: "REFUND_CREDIT_NOTE",
      replayable: true,
      manuallyResolvedAt: null,
      xeroObjectId: null,
      requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000 },
    });
    const found = await report();
    expect(found.actions).toEqual([]);
    expect(found.findings).toHaveLength(1);
    expect(found.findings[0]?.code).toBe("HISTORICAL_CARD_REFUND_MAYBE_COVERED");
    expect(found.findings[0]?.summary).toContain("$50.00");
    expect(found.findings[0]?.summary).toContain("operation op-0");
    expect(found.findings[0]?.summary).toContain("Retry that operation, or mark it resolved, first");
    expect(found.findings[0]?.summary).not.toContain("Raise a credit note");
    expect(found.findings[0]?.details).toMatchObject({ blockingOperationId: "op-0", stripeRefundId: REFUND_ID });
  });

  it("ignores a late capture", async () => {
    tasks.rows.push(blank(OPERATION_COLUMNS, {
      id: "task-late", paymentId: PAYMENT_ID, lateCaptureApprovalIntentId: INTENT, reason: null, status: "OPEN",
      kind: null, occurrenceKey: null, amountCents: null, reviewContext: null,
    }));
    expect((await report()).findings).toEqual([]);
  });

  it("names the capture's own receipt, ahead of the sweep's invoice", async () => {
    transactions.rows.push(blank(OPERATION_COLUMNS, {
      id: "pt-1", paymentId: PAYMENT_ID, stripePaymentIntentId: INTENT, amountCents: 5_000, status: "SUCCEEDED", kind: "ADDITIONAL", source: "STRIPE",
    }));
    addLink({
      localModel: "PaymentTransaction", localId: "pt-1", xeroObjectType: "PAYMENT", xeroObjectId: "xero-receipt",
      role: "ADDITIONAL_CAPTURE_PAYMENT", active: true, metadata: { invoiceId: "inv-own", leg: 0 },
    });
    const found = await report();
    expect(found.findings[0]?.details).toMatchObject({ invoiceId: "inv-own" });
  });

  it("shares one payment's uncovered cash across its refunds, oldest first", async () => {
    payments.rows[0]!.refundedAmountCents = 9_000;
    refunds.rows.push(blank(OPERATION_COLUMNS, {
      id: "refund-later", paymentId: PAYMENT_ID, stripeRefundId: "re_later", stripePaymentIntentId: "pi-2",
      amountCents: 4_000, status: "succeeded", stripeCreatedAt: new Date("2026-02-01T00:00:00.000Z"), createdAt: new Date("2026-02-01T00:00:00.000Z"),
    }));
    links.rows.push(blank(LINK_COLUMNS, {
      id: "sweep-2", localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "PAYMENT", xeroObjectId: "xero-pay-2",
      role: "CREDIT_RELEASE_PAYMENT", active: true,
      metadata: { invoiceId: INVOICE_ID, amountCents: 4_000, paymentIntentId: "pi-2", notesRefunds: true },
      createdAt: new Date("2026-02-02T00:00:00.000Z"),
    }));
    addLink({
      localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-part", xeroObjectNumber: "CN-PART",
      role: "REFUND_CREDIT_NOTE", active: true, metadata: { amountCents: 2_000, status: "AUTHORISED" },
    });
    const shared = await report();
    expect(shared.findings.map((finding) => [finding.details.stripeRefundId, finding.code, finding.details.amountCents])).toEqual([
      [REFUND_ID, "HISTORICAL_CARD_REFUND_MISSING_NOTE", 5_000],
      ["re_later", "HISTORICAL_CARD_REFUND_MISSING_NOTE", 2_000],
    ]);
    expect(shared.actions).toHaveLength(2);

    links.rows[links.rows.length - 1]!.metadata = { amountCents: 7_000, status: "AUTHORISED" };
    const waiting = await report();
    expect(waiting.findings.map((finding) => [finding.details.stripeRefundId, finding.code, finding.details.waitingOnOlderRefund])).toEqual([
      [REFUND_ID, "HISTORICAL_CARD_REFUND_MISSING_NOTE", false],
      ["re_later", "HISTORICAL_CARD_REFUND_MAYBE_COVERED", true],
    ]);
    expect(waiting.findings[0]?.details).toMatchObject({ amountCents: 2_000 });
    expect(waiting.findings[1]?.summary).toContain("older refund");
    expect(waiting.findings[1]?.summary).toContain("CN-PART");
    expect(waiting.actions).toHaveLength(1);

    links.rows[links.rows.length - 1]!.metadata = { amountCents: 9_000, status: "AUTHORISED" };
    const covered = await report();
    expect(covered.actions).toEqual([]);
    expect(covered.findings.every((finding) => finding.code === "HISTORICAL_CARD_REFUND_MAYBE_COVERED" && finding.details.waitingOnOlderRefund === false)).toBe(true);
    expect(covered.findings[0]?.summary).toContain("may already be");
  });

  it("does not ask for another note when a paid-another-way note already covers the cash that close added", async () => {
    payments.rows[0]!.refundedAmountCents = 18_000;
    refunds.rows[0]!.amountCents = 10_000;
    tasks.rows.push(blank(OPERATION_COLUMNS, {
      id: "task-paw",
      paymentId: PAYMENT_ID,
      kind: "CANCELLED_BOOKING_HAND_BACK",
      status: "COMPLETED",
      occurrenceKey: "card-refund-paid-another-way:op-paw",
      amountCents: 8_000,
      reviewContext: null,
      reason: null,
      lateCaptureApprovalIntentId: null,
    }));
    addOperation({
      direction: "OUTBOUND",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "Payment",
      localId: PAYMENT_ID,
      queueType: "REFUND_CREDIT_NOTE",
      xeroObjectId: "cn-paw",
      requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 8_000, paidAnotherWayTaskId: "task-paw" },
    });
    addLink({
      localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-card", xeroObjectNumber: "CN-1",
      role: "REFUND_CREDIT_NOTE", active: true, metadata: { amountCents: 10_000, status: "AUTHORISED" },
    });
    addLink({
      localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-paw", xeroObjectNumber: "CN-PAW",
      role: "REFUND_CREDIT_NOTE", active: true, metadata: { amountCents: 8_000, status: "AUTHORISED", paidAnotherWayTaskId: "task-paw" },
    });
    await expect(
      resolveRefundNoteEligibleCash(
        { id: PAYMENT_ID, bookingId: SCOPE.bookingId, refundedAmountCents: 18_000 },
        memory as never,
      ),
    ).resolves.toMatchObject({ eligibleCashCents: 18_000 });
    const found = await report();
    expect(found.actions).toEqual([]);
    expect(found.findings[0]?.code).toBe("HISTORICAL_CARD_REFUND_MAYBE_COVERED");
    expect(found.findings[0]?.summary).toContain("CN-PAW");
    expect(found.findings[0]?.summary).not.toContain("Raise a credit note");
  });

  it("counts a note resolved by hand that has no link, and an unreadable resolved row is only a check", async () => {
    addOperation({
      direction: "OUTBOUND",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "Payment",
      localId: PAYMENT_ID,
      status: "FAILED",
      queueType: "REFUND_CREDIT_NOTE",
      manuallyResolvedAt: new Date("2026-03-01T00:00:00.000Z"),
      xeroObjectId: "cn-resolved",
      xeroObjectNumber: "CN-RESOLVED",
      requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000 },
      correlationKey: "resolved-key",
      idempotencyKey: "resolved-key",
    });
    const covered = await report();
    expect(covered.actions).toEqual([]);
    expect(covered.findings[0]?.code).toBe("HISTORICAL_CARD_REFUND_MAYBE_COVERED");
    expect(covered.findings[0]?.summary).toContain("CN-RESOLVED");

    operations.rows[0]!.requestPayload = { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000, paidAnotherWayTaskId: "task-paw" };
    const paidAnotherWay = await report();
    expect(paidAnotherWay.actions).toEqual([]);
    expect(paidAnotherWay.findings[0]?.code).toBe("HISTORICAL_CARD_REFUND_MAYBE_COVERED");

    operations.rows[0]!.requestPayload = { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000, handBackTaskId: "task-bank" };
    const handBack = await report();
    expect(handBack.findings[0]?.code).toBe("HISTORICAL_CARD_REFUND_MISSING_NOTE");
    expect(handBack.actions).toHaveLength(1);

    operations.rows[0]!.requestPayload = { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000, refundRequestId: "req-1" };
    operations.rows[0]!.correlationKey = `payment:${PAYMENT_ID}:refund-request-credit-note:req-1:v1`;
    const requestNote = await report();
    expect(requestNote.findings[0]?.code).toBe("HISTORICAL_CARD_REFUND_MISSING_NOTE");

    operations.rows[0]!.requestPayload = { queueType: "REFUND_CREDIT_NOTE" };
    operations.rows[0]!.correlationKey = "resolved-key";
    operations.rows[0]!.xeroObjectNumber = "CN-UNREAD-RESOLVED";
    const unreadable = await report();
    expect(unreadable.actions).toEqual([]);
    expect(unreadable.findings[0]?.code).toBe("HISTORICAL_CARD_REFUND_MAYBE_COVERED");
    expect(unreadable.findings[0]?.summary).toContain("cannot read");
  });

  it("still lists a refund made after the cutover when the app has no note for it", async () => {
    harness.cutoverSeconds = Math.floor(Date.parse("2026-12-01T00:00:00.000Z") / 1000);
    refunds.rows[0]!.stripeCreatedAt = new Date("2026-12-02T00:00:00.000Z");
    refunds.rows[0]!.createdAt = new Date("2026-12-02T00:00:00.000Z");
    expect((await report()).findings[0]?.code).toBe("HISTORICAL_CARD_REFUND_MISSING_NOTE");
  });

  it("names the other covering notes on a missing note, and sizes the ask to the smaller gap", async () => {
    addLink({
      localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-part", xeroObjectNumber: "CN-PART",
      role: "REFUND_CREDIT_NOTE", active: true, metadata: { amountCents: 2_000, status: "AUTHORISED" },
    });
    const found = await report();
    expect(found.findings[0]?.code).toBe("HISTORICAL_CARD_REFUND_MISSING_NOTE");
    expect(found.findings[0]?.details).toMatchObject({ amountCents: 3_000 });
    expect(found.findings[0]?.summary).toContain("CN-PART");
    expect(found.actions).toHaveLength(1);
  });

  it("does not ask for a note when another note already covers the eligible cash and a late-capture refund would have inflated the old cap", async () => {
    payments.rows[0]!.refundedAmountCents = 13_000;
    addLink({
      localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-canon", xeroObjectNumber: "CN-CANON",
      role: "REFUND_CREDIT_NOTE", active: true, metadata: { amountCents: 5_000, status: "AUTHORISED" },
    });
    refunds.rows.push(blank(OPERATION_COLUMNS, {
      id: "refund-late", paymentId: PAYMENT_ID, stripeRefundId: "re_late", stripePaymentIntentId: "pi-late",
      amountCents: 8_000, status: "succeeded", stripeCreatedAt: new Date("2026-01-15T00:00:00.000Z"), createdAt: new Date("2026-01-15T00:00:00.000Z"),
    }));
    tasks.rows.push(blank(OPERATION_COLUMNS, {
      id: "task-late", paymentId: PAYMENT_ID, lateCaptureApprovalIntentId: "pi-late", reason: null, status: "OPEN",
      kind: null, occurrenceKey: null, amountCents: null, reviewContext: null,
    }));
    const found = await report();
    expect(found.actions).toEqual([]);
    expect(found.findings.map((finding) => finding.code)).toEqual(["HISTORICAL_CARD_REFUND_MAYBE_COVERED"]);
  });

  it("does not ask for a note when another note already covers the eligible cash and a superseded capture's refund would have inflated the old cap", async () => {
    payments.rows[0]!.refundedAmountCents = 13_000;
    addLink({
      localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-canon", xeroObjectNumber: "CN-CANON",
      role: "REFUND_CREDIT_NOTE", active: true, metadata: { amountCents: 5_000, status: "AUTHORISED" },
    });
    refunds.rows.push(blank(OPERATION_COLUMNS, {
      id: "refund-super", paymentId: PAYMENT_ID, stripeRefundId: "re_super", stripePaymentIntentId: "pi-super",
      amountCents: 8_000, status: "succeeded", stripeCreatedAt: new Date("2026-01-15T00:00:00.000Z"), createdAt: new Date("2026-01-15T00:00:00.000Z"),
    }));
    recoveries.rows.push(blank(OPERATION_COLUMNS, {
      id: "rec-super", bookingId: SCOPE.bookingId, paymentId: null, type: "REFUND_SUPERSEDED_PAYMENT", paymentIntentId: "pi-super",
      idempotencyKey: "superseded-pi-super", status: null, allocationPlan: null,
    }));
    const found = await report();
    expect(found.actions).toEqual([]);
    expect(found.findings.map((finding) => finding.code)).toEqual(["HISTORICAL_CARD_REFUND_MAYBE_COVERED"]);
  });

  it("treats a credit note whose amount cannot be read as maybe covered, with no action", async () => {
    addLink({
      localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-unread", xeroObjectNumber: "CN-UNREAD",
      role: "REFUND_CREDIT_NOTE", active: true, metadata: { status: "AUTHORISED" },
    });
    const found = await report();
    expect(found.actions).toEqual([]);
    expect(found.findings[0]?.code).toBe("HISTORICAL_CARD_REFUND_MAYBE_COVERED");
    expect(found.findings[0]?.summary).toContain("CN-UNREAD");
    expect(found.findings[0]?.summary).toContain("cannot read");
  });

  it("says a refund on the lock date must be dated in an open period, in the locked-period sentence", async () => {
    harness.periodLockDate = new Date("2026-01-15T00:00:00.000Z");
    const found = await report();
    expect(found.findings[0]?.details).toMatchObject({ periodLocked: true, clubDate: "2026-01-15" });
    expect(found.findings[0]?.summary).toContain("Xero refused because the date falls in a period that has been locked.");
    expect(found.findings[0]?.summary).toContain("Date the credit note in an open period.");
    harness.periodLockDate = new Date("2026-01-14T00:00:00.000Z");
    const open = await report();
    expect(open.findings[0]?.details).toMatchObject({ periodLocked: false });
    expect(open.findings[0]?.summary).not.toContain("locked");
  });

  it("still lists the refund when the lock date cannot be read", async () => {
    harness.lockFail = true;
    const found = await report();
    expect(found.findings[0]?.details).toMatchObject({ periodLocked: false, lockDateKnown: false });
    expect(found.findings[0]?.summary).toContain("lock date could not be read");
  });

  it("records nothing when a blocking refund note appears between the dry run and the apply", async () => {
    const found = await report();
    expect(found.findings[0]?.code).toBe("HISTORICAL_CARD_REFUND_MISSING_NOTE");
    const action = { ...found.actions[0]! };
    harness.getCreditNotes.mockImplementation(async () => {
      addOperation({
        direction: "OUTBOUND",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "Payment",
        localId: PAYMENT_ID,
        status: "FAILED",
        queueType: "REFUND_CREDIT_NOTE",
        replayable: true,
        manuallyResolvedAt: null,
        xeroObjectId: null,
        requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000 },
      });
      return { body: { creditNotes: [liveNote()] } };
    });
    await record(action);
    expect(action.status).toBe("skipped");
    expect(action.resultMessage).toBe(
      "A refund note on this payment can still be sent or retried. Nothing was recorded. Check Xero for the note you raised, and run the dry run again once that operation finishes.",
    );
    expect(operations.rows.filter((row) => row.xeroObjectId === "cn-1")).toHaveLength(0);
    expect(links.rows.filter((row) => row.role === "REFUND_CREDIT_NOTE")).toHaveLength(0);
    expect(audits.rows).toHaveLength(0);
    expect(locks).toEqual(["lock(1)", `payment:${PAYMENT_ID}`]);
    const after = await report();
    expect(after.actions).toEqual([]);
    expect(after.findings[0]?.code).toBe("HISTORICAL_CARD_REFUND_MAYBE_COVERED");
    expect(after.findings[0]?.summary).toContain("operation op-0");
  });

  it("records the hand-made note, then a second run lists nothing and writes nothing more", async () => {
    const first = await report();
    const action = { ...first.actions[0]! };
    await record(action);
    expect(action.status).toBe("applied");
    expect(action.resultMessage).toContain("CN-1");
    expect(operations.rows).toHaveLength(1);
    expect(operations.rows[0]).toMatchObject({
      status: "SUCCEEDED",
      queueType: "REFUND_CREDIT_NOTE",
      xeroObjectId: "cn-1",
      replayable: false,
      requestPayload: {
        queueType: "REFUND_CREDIT_NOTE",
        refundAmountCents: 5_000,
        cardRefundId: REFUND_ID,
        refundMethod: "card",
        creditsInvoiceId: INVOICE_ID,
      },
      manuallyResolvedById: ACTOR,
    });
    expect(locks).toEqual(["lock(1)", `payment:${PAYMENT_ID}`]);
    expect(audits.rows).toEqual([
      expect.objectContaining({
        action: "xero.historical_card_refund_note.recorded",
        category: "xero",
        actorMemberId: ACTOR,
        memberId: ACTOR,
        targetId: SCOPE.bookingId,
        outcome: "success",
      }),
    ]);
    expect(harness.reconcile).toHaveBeenCalledWith("cn-1");
    const again = await report();
    expect(again.findings).toEqual([]);
    await record(action);
    expect(action.status).toBe("skipped");
    expect(operations.rows).toHaveLength(1);
    const notes = links.rows.filter((row) => row.role === "REFUND_CREDIT_NOTE" && row.xeroObjectId === "cn-1");
    expect(notes).toHaveLength(1);
  });

  it("refuses a note larger than the gap, one already recorded, a voided one, one on the wrong invoice, and a retired one", async () => {
    harness.getCreditNotes.mockResolvedValue({ body: { creditNotes: [liveNote({ total: 80 })] } });
    const oversized = await reportThenAction();
    await expect(record(oversized)).rejects.toBeInstanceOf(ManualBookingPaymentError);
    await expect(record(oversized)).rejects.toThrow(/not at most/);
    expect(operations.rows).toHaveLength(0);

    harness.getCreditNotes.mockResolvedValue({ body: { creditNotes: [liveNote()] } });
    addLink({
      localModel: "Payment", localId: "pay-other", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-1", role: "REFUND_CREDIT_NOTE",
      active: true, metadata: { amountCents: 5_000, status: "AUTHORISED" },
    });
    await expect(record(await reportThenAction())).rejects.toThrow(/already recorded/);
    links.rows.pop();

    harness.getCreditNotes.mockResolvedValue({ body: { creditNotes: [liveNote({ status: "VOIDED" })] } });
    await expect(record(await reportThenAction())).rejects.toThrow(/voided/);

    harness.getCreditNotes.mockResolvedValue({ body: { creditNotes: [liveNote({ allocations: [{ invoice: { invoiceID: "inv-other" } }] })] } });
    await expect(record(await reportThenAction())).rejects.toThrow(/another invoice/);

    harness.getCreditNotes.mockResolvedValue({ body: { creditNotes: [liveNote()] } });
    addLink({
      localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-1", role: "REFUND_CREDIT_NOTE",
      active: false, metadata: { status: "DELETED", retiredNotFoundInXero: { tenantId: "tenant", actorId: "officer" } },
    });
    // Named as retired, with the way back, never as recorded against another booking.
    await expect(record(await reportThenAction())).rejects.toThrow(
      'so it cannot record this refund and nothing was recorded. Do not make a new credit note in Xero for this refund: a second note would record the one refund twice. '
      + 'Leave this refund out of the command and use Undo retirement instead, on the note\'s row under "Voided or retired card refund notes to answer" on Stuck States, or on the booking\'s Sync from Xero now list. The app checks the note against Xero first.',
    );
    expect(operations.rows).toHaveLength(0);
  });

  it("refuses a US$30 note for a refund of up to NZ$50, and records it in NZD (ALP-1123)", async () => {
    harness.getInvoice.mockResolvedValue({ body: { invoices: [{ contact: { contactID: "contact-sam" }, currencyCode: "NZD" }] } });
    harness.getCreditNotes.mockResolvedValue({ body: { creditNotes: [liveNote({ total: 30, currencyCode: "USD" })] } });
    await expect(record(await reportThenAction())).rejects.toThrow(/^Credit note CN-1 is in USD in Xero, not NZD/);
    expect(operations.rows).toHaveLength(0);
    expect(locks).toEqual([]);

    harness.getCreditNotes.mockResolvedValue({ body: { creditNotes: [liveNote({ total: 30, currencyCode: "NZD" })] } });
    await record(await reportThenAction());
    expect(operations.rows).toHaveLength(1);
  });

  it("refuses, inside the lock, a note that no longer fits because the gap shrank", async () => {
    harness.getCreditNotes.mockImplementation(async () => {
      addLink({
        localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn-canon", xeroObjectNumber: "CN-CANON",
        role: "REFUND_CREDIT_NOTE", active: true, metadata: { amountCents: 4_000, status: "AUTHORISED" },
      });
      return { body: { creditNotes: [liveNote()] } };
    });
    const found = await report();
    await expect(record({ ...found.actions[0]! })).rejects.toThrow(/more than the .* still to record/);
    expect(operations.rows).toHaveLength(0);
  });

  it("requires exactly one historical action and the note's number, and a plain apply never supplies them", () => {
    const key = "record:historical-card-refund-note:re_hist:abc";
    expect(() => assertHistoricalCardRefundRecording({ apply: true, actionKeys: [key, `${key}-2`], creditNoteNumber: "CN-1", actorMemberId: ACTOR })).toThrow(/one historical/);
    expect(() => assertHistoricalCardRefundRecording({ apply: true, actionKeys: [key], creditNoteNumber: "  ", actorMemberId: ACTOR })).toThrow(/--credit-note-number/);
    expect(() => assertHistoricalCardRefundRecording({ apply: true, actionKeys: [key], creditNoteNumber: "CN-1" })).toThrow(/--actor/);
    expect(() => assertHistoricalCardRefundRecording({ apply: true, actionKeys: [], creditNoteNumber: "CN-1", actorMemberId: ACTOR })).toThrow(/only used with one historical/);
    expect(() => assertHistoricalCardRefundRecording({ apply: true, actionKeys: [], creditNoteNumber: undefined, actorMemberId: ACTOR })).toThrow(/--actor/);
    expect(() => assertHistoricalCardRefundRecording({ apply: false, actionKeys: [], creditNoteNumber: undefined })).not.toThrow();
    expect(() => assertHistoricalCardRefundRecording({ apply: true, actionKeys: [key], creditNoteNumber: "CN-1", actorMemberId: ACTOR })).not.toThrow();
  });

  it("records nothing when the actor is not a member", async () => {
    const action = await reportThenAction();
    await record(action, "CN-1", "nobody");
    expect(action.status).toBe("failed");
    expect(action.resultMessage).toContain("nobody");
    expect(operations.rows).toHaveLength(0);
    expect(audits.rows).toHaveLength(0);
    expect(locks).toEqual([]);
  });
});

async function reportThenAction() {
  const found = await report();
  return { ...found.actions[0]! };
}

function record(action: Awaited<ReturnType<typeof reportThenAction>>, creditNoteNumber = "CN-1", actorMemberId = ACTOR) {
  return recordHistoricalCardRefundNote({ action, creditNoteNumber, format: CLUB_FORMAT_TEST, actorMemberId });
}
