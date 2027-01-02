/**
 * An in-memory Prisma transaction client for the member-money receipt paths (#4516): enough of the delegates the
 * real plan builder, store, receipt hook and receipt census call that a unit test runs them unmocked, and asserts
 * on the journal rows they write. `where` is the shared `prisma-where.ts` evaluator; relations resolve through
 * foreign keys, as PostgreSQL's would. The application-state projection mirrors
 * `member_money_application_state` (migration 20270115130000). The realdb suites prove the database itself: its
 * deferred checks, locks and the real projection. This double models only the unique keys a writer here relies on.
 */
import type { Prisma } from "@prisma/client";
import { CAPTURE_EVIDENCE_KEYS } from "@/lib/member-money/internal/application-read";
import { MemberMoneyApplicationState, type ApplicationState } from "@/lib/member-money/internal/application-state";
import { matchesWhere, type WhereInput } from "./prisma-where";

type Row = Record<string, unknown>;
type Relation = { model: string; many: boolean; local: string; foreign: string };

const COLUMNS: Record<string, readonly string[]> = {
  memberMoneyEvent: ["id", "eventKey", "kind", "origin", "sourceKind", "sourceIdentity", "sourceVersion", "payloadHash", "actorMemberId", "reason", "effectiveAt", "effectiveDate", "recordedAt"],
  memberMoneyJournal: ["id", "eventId", "currency", "policyVersion", "codingVersion", "expectedLineCount", "expectedObligationCount", "expectedApplicationCount", "reversesJournalId"],
  memberMoneySourceLink: ["id", "journalId", "sourceKind", "sourceId", "sourceVersion", "bookingLedgerLineId"],
  memberMoneySourcePosting: ["id", "journalId", "sourceLinkId", "lineId"],
  memberMoneyObligation: ["id", "journalId", "obligationKey", "kind", "debtorKind", "memberId", "organisationId", "faceCents", "evidence"],
  memberMoneyLine: ["id", "journalId", "sourceLinkId", "account", "side", "amountCents", "debtorKind", "memberId", "organisationId", "bookingId", "lodgeId",
    "creditLotId", "chargeIdentity", "refundIdentity", "grossCents", "netCents", "taxCents", "taxCode", "evidence", "originalLineId", "obligationId"],
  memberMoneyApplication: ["id", "applicationKey", "journalId", "sourceLineId", "obligationId", "amountCents", "reversesApplicationId"],
  // #4521: and the figures a pre-ledger payment's missing rows are seeded from.
  payment: ["id", "bookingId", "manuallyMarkedPaidAt", "source", "status", "amountCents", "refundedAmountCents", "stripePaymentIntentId", "stripePaymentMethodId",
    "additionalPaymentIntentId", "additionalAmountCents", "additionalPaymentStatus", "settledByTransactionId", "createdAt"],
  booking: ["id", "lodgeId", "memberId", "organisationId", "createdAt", "parentBookingId", "organiserSettled", "status", "finalPriceCents"],
  paymentTransaction: ["id", "paymentId", "source", "kind", "status", "amountCents", "refundedAmountCents", "paymentMethodId", "stripePaymentIntentId", "reason", "xeroInvoiceId", "createdAt", "insertionSeq"],
  stripeBalanceTransactionEvidence: ["id", "type", "amountCents", "currency", "paymentIntentId", "stripeRefundId", "stripeCreatedAt"],
  bookingLedgerLine: ["id", "bookingId", "lodgeId", "side", "kind", "anchorKind", "anchorId", "reversesLineId", "amountCents", "postedAt", "postingKey"],
  // #4518 (M6a): the group settlement a combined receipt is read from, and the places its census walks.
  groupBooking: ["id", "organiserBookingId"],
  groupBookingJoin: ["id", "groupBookingId", "bookingId"],
  groupBookingSettlement: ["id", "groupBookingId", "source", "status", "amountCents", "paidAt", "stripePaymentIntentId", "xeroInvoiceId", "refundPlan"],
  // #4516 (M4c): reservations and their releases, the card refund rows R12 reads, and the rows a refund's debt is read from.
  memberMoneyRefundReservation: ["id", "attemptKey", "obligationId", "stripePaymentIntentId", "paymentTransactionId", "amountCents", "fundingJournalId", "createdAt"],
  memberMoneyRefundReservationRelease: ["id", "reservationId", "reason", "stripeRefundId", "applicationId", "createdAt"],
  paymentRefund: ["id", "paymentId", "paymentTransactionId", "stripeRefundId", "stripeChargeId", "stripePaymentIntentId", "amountCents", "currency", "status", "reason", "stripeCreatedAt", "createdAt", "updatedAt"],
  paymentRecoveryOperation: ["id", "type", "status", "idempotencyKey", "bookingId", "paymentId", "paymentIntentId", "amountCents", "stripeKeyPrefix", "allocationPlan", "createdAt", "succeededAt"],
  // #5535: which dashboard refund paid which debt, that the refund's journal answer follows.
  cardRefundDashboardAnswer: ["id", "paymentId", "paymentTransactionId", "stripeRefundId", "amountCents", "paymentRecoveryOperationId", "sliceIndex", "answered", "source",
    "answeredByMemberId", "undoneAt", "createdAt"],
  // #4519 (M7): the subscription charge a door reads its recipient and components from.
  // #4521 (M9 part 4a): and what the trial of old bills, the cover rule and the subscription census read of a bill, its season rows and its age-group changes.
  membershipSubscriptionCharge: ["id", "recipientMemberId", "seasonYear", "status", "appOnly", "billingBasis", "chargedAmountCents", "xeroInvoiceId", "xeroInvoiceNumber", "invoiceReference", "createdAt"],
  membershipSubscriptionChargeComponent: ["id", "chargeId", "sortOrder", "label", "chargedAmountCents"],
  membershipSubscriptionChargeCoverage: ["chargeId", "subscriptionId", "releasedAt", "subscriptionStatusAtClose"],
  memberSubscription: ["id", "memberId", "seasonYear", "status", "xeroInvoiceId", "manuallyMarkedPaidAt", "manuallyMarkedPaidByMemberId"],
  memberSubscriptionAgeUpAdjustment: ["id", "chargeId", "seasonChargeId", "kind", "status", "creditInvoiceId", "creditInvoiceAmountCents", "xeroInvoiceStatus", "memberCreditId"],
  // ALP-1394: a joining fee's row, and the member and Xero operation its invoice is traced through (`joining-fee-memory-db.ts`).
  memberJoiningFeeCharge: ["id", "memberId", "chargedCents", "source", "chargedAt", "createdByMemberId", "xeroInvoiceId", "invoiceReadAt"],
  member: ["id", "xeroContactId", "cancelledAt"],
  xeroSyncOperation: ["id", "localModel", "localId", "xeroObjectType", "xeroObjectId", "responsePayload", "createdAt"],
  // #5185: and the columns the hand-back census reads of a booking's tasks.
  manualRefundTask: ["id", "bookingId", "paymentId", "occurrenceKey", "kind", "status", "amountCents", "raisedAmountCents", "partPaymentReviewPaymentId", "reason",
    "lateCaptureApprovalIntentId", "createdAt", "completedAt", "settledAsCreditId", "reviewContext", "dismissalOutcome", "completedByMemberId"],
  // #4521 (M9): the events, edits and credit rows an old booking's history is dated and judged by.
  bookingEvent: ["id", "bookingId", "type", "occurredAt", "amountCents", "reason", "snapshot"],
  bookingModification: ["id", "bookingId", "createdAt"],
  memberCredit: ["id", "memberId", "type", "amountCents", "appliedToBookingId", "sourceBookingId", "description", "restoredFromBookingId", "createdAt", "openingCreditBatchId",
    "approvalRequestId", "requestedById", "approvedById", "outsideSpendConvergedAt", "xeroCreditNoteId", "xeroCashCreditId"],
  // #4521 (M9 part 3): what says who approved a credit row, and what a cancelled deduction gave back. An age-group credit is named on its adjustment, above.
  openingCreditBatch: ["id", "reversedAt"],
  adminCreditAdjustmentRequest: ["id", "memberId", "status", "amountCents", "description", "requestedById", "reviewedById", "grantAccount", "ownMoneyReceiptAccount", "xeroCashCreditId"],
  adminCreditDeductionCorrection: ["id", "requestId", "memberId", "status", "cancelledById", "cancelledAt"],
  adminCreditDeductionCorrectionLine: ["id", "correctionId", "memberCreditId", "xeroCreditNoteId", "amountCents", "completedAt"],
  xeroObjectLink: ["id", "localModel", "localId", "xeroObjectType", "xeroObjectId", "xeroObjectNumber", "xeroObjectUrl", "role", "active", "metadata", "createdAt"],
  // #5724: the export manifests, what each covers, and the release that ends its cover.
  memberMoneyExportManifest: ["id", "documentRole", "legacyKey", "renderRevision", "bookingId", "settlementId", "outcome", "reason", "payloadHash", "frozenMapping", "lineTotalCents", "providerInvoiceId"],
  memberMoneyExportCoverage: ["id", "manifestId", "documentRole", "account", "chargeIdentity", "sliceKey", "coveredCents", "taxCode", "coverageGeneration"],
  memberMoneyExportCoverageRelease: ["id", "manifestId", "reason"],
};

/** Column defaults the schema declares (`@default`), which a seed that omits the column gets, as an insert would. */
const DEFAULTS: Record<string, Row> = {
  paymentRecoveryOperation: { status: "PENDING" },
  manualRefundTask: { status: "OPEN" },
  xeroObjectLink: { active: true },
};

const one = (model: string, local: string, foreign = "id"): Relation => ({ model, many: false, local, foreign });
const many = (model: string, foreign: string, local = "id"): Relation => ({ model, many: true, local, foreign });
const RELATIONS: Record<string, Record<string, Relation>> = {
  memberMoneyEvent: { journal: { model: "memberMoneyJournal", many: false, local: "id", foreign: "eventId" } },
  memberMoneyJournal: { event: one("memberMoneyEvent", "eventId"), reversedBy: { model: "memberMoneyJournal", many: false, local: "id", foreign: "reversesJournalId" },
    sources: many("memberMoneySourceLink", "journalId"), lines: many("memberMoneyLine", "journalId"), applications: many("memberMoneyApplication", "journalId"), obligations: many("memberMoneyObligation", "journalId") },
  membershipSubscriptionCharge: { components: many("membershipSubscriptionChargeComponent", "chargeId"), coverage: many("membershipSubscriptionChargeCoverage", "chargeId"),
    ageUpAdjustment: { model: "memberSubscriptionAgeUpAdjustment", many: false, local: "id", foreign: "chargeId" }, ageUpSeasonAdjustments: many("memberSubscriptionAgeUpAdjustment", "seasonChargeId") },
  membershipSubscriptionChargeCoverage: { charge: one("membershipSubscriptionCharge", "chargeId"), subscription: one("memberSubscription", "subscriptionId") },
  memberSubscription: { member: one("member", "memberId"), chargeCoverage: many("membershipSubscriptionChargeCoverage", "subscriptionId") },
  memberMoneySourceLink: { journal: one("memberMoneyJournal", "journalId"), bookingLedgerLine: one("bookingLedgerLine", "bookingLedgerLineId"), postings: many("memberMoneySourcePosting", "sourceLinkId") },
  bookingLedgerLine: { booking: one("booking", "bookingId"), reversedBy: { model: "bookingLedgerLine", many: false, local: "id", foreign: "reversesLineId" } },
  groupBooking: { joins: many("groupBookingJoin", "groupBookingId"), organiserBooking: one("booking", "organiserBookingId") },
  groupBookingSettlement: { groupBooking: one("groupBooking", "groupBookingId") },
  memberMoneyObligation: { journal: one("memberMoneyJournal", "journalId"), lines: many("memberMoneyLine", "obligationId") },
  memberMoneyLine: { reversedBy: { model: "memberMoneyLine", many: false, local: "id", foreign: "originalLineId" }, applications: many("memberMoneyApplication", "sourceLineId"),
    journal: one("memberMoneyJournal", "journalId"), source: one("memberMoneySourceLink", "sourceLinkId"), obligation: one("memberMoneyObligation", "obligationId") },
  memberMoneyApplication: { journal: one("memberMoneyJournal", "journalId"), obligation: one("memberMoneyObligation", "obligationId"), sourceLine: one("memberMoneyLine", "sourceLineId"),
    reversedBy: { model: "memberMoneyApplication", many: false, local: "id", foreign: "reversesApplicationId" } },
  payment: { booking: one("booking", "bookingId"), transactions: many("paymentTransaction", "paymentId") },
  // #4632: a group place's tax anchor is its organiser's booking (`booking-tax-anchor.ts`).
  booking: { parentBooking: one("booking", "parentBookingId"), payment: { model: "payment", many: false, local: "id", foreign: "bookingId" },
    modifications: many("bookingModification", "bookingId"), manualRefundTasks: many("manualRefundTask", "bookingId"), paymentRecoveryOperations: many("paymentRecoveryOperation", "bookingId") },
  paymentTransaction: { payment: one("payment", "paymentId") },
  paymentRefund: { payment: one("payment", "paymentId") },
  memberMoneyRefundReservation: { obligation: one("memberMoneyObligation", "obligationId"), fundingJournal: one("memberMoneyJournal", "fundingJournalId"),
    release: { model: "memberMoneyRefundReservationRelease", many: false, local: "id", foreign: "reservationId" } },
  memberMoneyRefundReservationRelease: { reservation: one("memberMoneyRefundReservation", "reservationId"), application: one("memberMoneyApplication", "applicationId") },
  memberCredit: { openingCreditBatch: one("openingCreditBatch", "openingCreditBatchId"), approvalRequest: one("adminCreditAdjustmentRequest", "approvalRequestId"),
    ageUpAdjustment: { model: "memberSubscriptionAgeUpAdjustment", many: false, local: "id", foreign: "memberCreditId" },
    deductionCorrectionLine: { model: "adminCreditDeductionCorrectionLine", many: false, local: "id", foreign: "memberCreditId" } },
  adminCreditAdjustmentRequest: { approvedCredit: { model: "memberCredit", many: false, local: "id", foreign: "approvalRequestId" } },
  adminCreditDeductionCorrection: { request: one("adminCreditAdjustmentRequest", "requestId"), lines: many("adminCreditDeductionCorrectionLine", "correctionId") },
  adminCreditDeductionCorrectionLine: { correction: one("adminCreditDeductionCorrection", "correctionId") },
  cardRefundDashboardAnswer: { operation: one("paymentRecoveryOperation", "paymentRecoveryOperationId") },
  memberMoneyExportManifest: { coverage: many("memberMoneyExportCoverage", "manifestId"),
    release: { model: "memberMoneyExportCoverageRelease", many: false, local: "id", foreign: "manifestId" } },
  memberMoneyExportCoverage: { manifest: one("memberMoneyExportManifest", "manifestId") },
};

/** The unique keys a writer here relies on: a replayed event, one source link per identity, one reversal each. */
const UNIQUE: Record<string, readonly (readonly string[])[]> = {
  memberMoneyEvent: [["eventKey"]],
  memberMoneySourceLink: [["sourceKind", "sourceId", "sourceVersion"], ["bookingLedgerLineId"]],
  memberMoneyObligation: [["obligationKey"]],
  memberMoneyJournal: [["eventId"], ["reversesJournalId"]],
  memberMoneyApplication: [["applicationKey"], ["reversesApplicationId"]],
  memberMoneyRefundReservation: [["attemptKey"]],
  memberMoneyRefundReservationRelease: [["reservationId"]],
  paymentRefund: [["stripeRefundId"]],
  paymentTransaction: [["stripePaymentIntentId"]],
  memberJoiningFeeCharge: [["id"], ["xeroInvoiceId"]],
  memberMoneyExportManifest: [["documentRole", "legacyKey"]],
  memberMoneyExportCoverage: [["documentRole", "account", "chargeIdentity", "sliceKey", "coverageGeneration"]],
  memberMoneyExportCoverageRelease: [["manifestId"]],
};

export class MemberMoneyMemoryDb {
  readonly tables: Record<string, Row[]> = Object.fromEntries(Object.keys(COLUMNS).map((model) => [model, []]));
  /** Every write, in order, as `model.operation`. */
  readonly writes: string[] = [];
  readonly tx: Prisma.TransactionClient;
  /** What `assertGlobalLockHeld` reads: whether this transaction holds `pg_advisory_xact_lock(1)`. */
  globalLockHeld = false;
  /** #5535: each open savepoint's tables, as they stood when it was taken. */
  private readonly savepoints = new Map<string, Record<string, Row[]>>();

  constructor() {
    const delegates = Object.fromEntries(Object.keys(COLUMNS).map((model) => [model, this.delegate(model)]));
    this.tx = {
      ...delegates,
      $executeRaw: async (sql: TemplateStringsArray) => {
        const text = sql.join("?");
        // #5438: the owner-run repair takes `lock(1)` itself; held, `assertGlobalLockHeld` reads it.
        if (text.includes("pg_advisory_xact_lock(hashtext(")) return 1;
        if (text.includes("pg_advisory_xact_lock(1)")) { this.globalLockHeld = true; return 1; }
        // #4521: the deferred checks are PostgreSQL's; the realdb suite proves what they refuse.
        if (text === "SET CONSTRAINTS ALL IMMEDIATE") return 0;
        const savepoint = /^(ROLLBACK TO SAVEPOINT|RELEASE SAVEPOINT|SAVEPOINT) (\w+)$/.exec(text);
        if (savepoint) { this.savepoint(savepoint[1]!, savepoint[2]!); return 0; }
        // #4516: a door's debtor read locks its booking row; one lock call names a row, so it answers 1.
        if (!text.includes(`FROM "Payment"`) && !text.includes(`FROM "Booking"`) && !text.includes(`FROM "MembershipSubscriptionCharge"`) && !text.includes(`FROM "MemberJoiningFeeCharge"`)) throw new Error(`memory db: unmodelled $executeRaw ${text}`);
        return 1;
      },
      $queryRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
        const text = sql.join("?");
        if (text.includes("pg_locks")) return [{ held: this.globalLockHeld }];
        if (text.includes(`AS "settlementId"`)) return this.groupReceiptCashLegs(values.find(Array.isArray) as string[]);
        if (!text.includes("member_money_application_state")) throw new Error(`memory db: unmodelled $queryRaw ${text}`);
        return [{ state: this.applicationState(values[0] as string) }];
      },
    } as unknown as Prisma.TransactionClient;
  }

  /** `readStripeGroupReceiptKeys`' statement (ALP-1367), whose text `stripe-balance-classification.test.ts` pins. */
  private groupReceiptCashLegs(intents: readonly string[]): Row[] {
    return this.tables.memberMoneyLine!.filter((line) => line.account === "STRIPE_CLEARING" && line.side === "DEBIT").flatMap((line) => {
      const event = this.rows("memberMoneyEvent", { journal: { is: { id: line.journalId } } })[0]!;
      const intent = (line.evidence as Row | null)?.[CAPTURE_EVIDENCE_KEYS.receipt];
      return String(event.eventKey).startsWith("group-receipt:") && intents.includes(intent as string) ? [{ intent, eventKey: event.eventKey, settlementId: event.sourceIdentity }] : [];
    });
  }

  /** Rows are only ever added, so a savepoint is each table's rows, and rolling back to it puts them back. */
  private savepoint(statement: string, name: string): void {
    if (statement === "SAVEPOINT") return void this.savepoints.set(name, Object.fromEntries(Object.entries(this.tables).map(([model, rows]) => [model, [...rows]])));
    const held = this.savepoints.get(name);
    if (!held) throw new Error(`memory db: no savepoint ${name}`);
    if (statement === "RELEASE SAVEPOINT") return void this.savepoints.delete(name);
    for (const [model, rows] of Object.entries(held)) this.tables[model]!.splice(0, Infinity, ...rows);
  }

  /** A client whose transactions are always undone, as the member-money trial's are; `opened` counts them (#4521). */
  rollingBack(): { client: Omit<Prisma.TransactionClient, "$transaction"> & { $transaction: (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => Promise<unknown> }; opened: () => number } {
    let opened = 0;
    const $transaction = async (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
      opened += 1;
      const held = Object.fromEntries(Object.entries(this.tables).map(([model, rows]) => [model, [...rows]]));
      try {
        return await work(this.tx);
      } finally {
        for (const [model, rows] of Object.entries(held)) this.tables[model]!.splice(0, Infinity, ...rows);
      }
    };
    return { client: { ...this.tx, $transaction }, opened: () => opened };
  }

  /** Insert fixture rows, every unnamed column null. */
  seed(model: string, ...rows: Row[]): Row[] {
    const full = rows.map((row) => ({ ...Object.fromEntries(COLUMNS[model]!.map((c) => [c, null])), ...DEFAULTS[model], ...row }));
    this.tables[model]!.push(...full);
    return full;
  }

  rows(model: string, where?: WhereInput): Row[] {
    // Prisma reads `relation: null` on a to-one relation as "no related row", the shared evaluator's `is: null`.
    const normal = where && Object.fromEntries(Object.entries(where).map(([key, value]) =>
      [key, value === null && RELATIONS[model]?.[key] && !RELATIONS[model]![key]!.many ? { is: null } : value]));
    return this.tables[model]!.filter((row) => matchesWhere(row, normal, { label: `memory db (${model})`,
      column: (_, key) => COLUMNS[model]!.includes(key),
      relation: (r, key) => {
        const relation = RELATIONS[model]?.[key];
        if (!relation) return undefined;
        const related = this.related(r, relation);
        return { related, matches: (rel, nested) => this.rows(relation.model, nested).includes(rel as Row) };
      } }));
  }

  private related(row: Row, relation: Relation): Row | Row[] | null {
    const found = this.tables[relation.model]!.filter((r) => row[relation.local] !== null && r[relation.foreign] === row[relation.local]);
    return relation.many ? found : found[0] ?? null;
  }

  private project(model: string, row: Row, args: { select?: Row; include?: Row }): Row {
    const out: Row = args.select ? {} : { ...row };
    for (const [key, spec] of Object.entries(args.select ?? args.include ?? {})) {
      if (!spec) continue;
      const relation = RELATIONS[model]?.[key];
      if (!relation) { if (!COLUMNS[model]!.includes(key)) throw new Error(`memory db: ${model}.${key} is not modelled`); out[key] = row[key]; continue; }
      const nested = spec === true ? {} : spec as { where?: WhereInput; select?: Row; include?: Row; orderBy?: unknown };
      const related = this.related(row, relation);
      if (relation.many) {
        const list = this.sorted(relation.model, this.rows(relation.model, nested.where).filter((r) => (related as Row[]).includes(r)), nested.orderBy);
        out[key] = list.map((r) => this.project(relation.model, r, nested));
      } else out[key] = related ? this.project(relation.model, related as Row, nested) : null;
    }
    return out;
  }

  private sorted(model: string, rows: Row[], orderBy: unknown): Row[] {
    type Order = { [key: string]: "asc" | "desc" | Order };
    const order = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []) as Order[];
    /** The column an order names, through its to-one relations, and its direction. */
    const read = (from: string, row: Row | null, o: Order): [string | number, "asc" | "desc"] => {
      const [k, spec] = Object.entries(o)[0]!;
      // `{ sort, nulls: "first" }`, the one such order a reader here uses, either way (ALP-1394, `NEWEST_CLAIM`).
      const sort = typeof spec === "object" && spec.nulls === ("first" as string) ? spec.sort as "asc" | "desc" : null;
      if (sort && row?.[k] === null) return [sort === "asc" ? -Infinity : Infinity, sort];
      const dir = sort ?? spec;
      if (typeof dir === "object") { const relation = RELATIONS[from]![k]!; return read(relation.model, row && this.related(row, relation) as Row | null, dir); }
      const v = row?.[k];
      return [(v instanceof Date ? v.getTime() : v) as string | number, dir];
    };
    return [...rows].sort((a, b) => {
      for (const o of order.flatMap((entry) => Object.entries(entry).map(([k, dir]) => ({ [k]: dir })))) {
        const [[left, dir], [right]] = [read(model, a, o), read(model, b, o)];
        if (left !== right) return (left < right ? -1 : 1) * (dir === "desc" ? -1 : 1);
      }
      return 0;
    });
  }

  private find(model: string, args: { where?: WhereInput; orderBy?: unknown; take?: number; skip?: number; cursor?: { id: string }; distinct?: string[] }): Row[] {
    let rows = this.sorted(model, this.rows(model, args.where), args.orderBy);
    if (args.distinct) rows = rows.filter((row, index) => rows.findIndex((other) => args.distinct!.every((key) => other[key] === row[key])) === index);
    if (args.cursor) rows = rows.slice(rows.findIndex((r) => r.id === args.cursor!.id));
    rows = rows.slice(args.skip ?? 0);
    return args.take === undefined ? rows : rows.slice(0, args.take);
  }

  private insert(model: string, data: Row[], skipDuplicates: boolean): number {
    let count = 0;
    for (const row of data) {
      const clash = (UNIQUE[model] ?? []).some((key) => this.tables[model]!.some((r) => key.every((k) => row[k] !== null && row[k] !== undefined && r[k] === row[k])));
      if (clash && skipDuplicates) continue;
      if (clash) throw new Error(`memory db: unique violation on ${model} ${JSON.stringify(row)}`);
      // The columns the database fills itself, for the one writer here that leaves them out (#4521).
      if (model === "paymentTransaction") {
        const sequence = this.tables[model]!.length + 1;
        this.seed(model, { id: `seeded-tx-${sequence}`, insertionSeq: sequence, createdAt: new Date(Date.UTC(2026, 6, 1) + sequence), ...row });
        count++;
        continue;
      }
      // Recorded in insert order, a millisecond apart from the frozen test day: no wall clock.
      this.seed(model, model === "memberMoneyEvent" ? { recordedAt: new Date(Date.UTC(2026, 6, 1) + this.tables[model]!.length), ...row } : row);
      count++;
    }
    this.writes.push(`${model}.createMany`);
    return count;
  }

  private delegate(model: string) {
    type Args = { where?: WhereInput; select?: Row; include?: Row; orderBy?: unknown; take?: number; skip?: number; cursor?: { id: string }; distinct?: string[] };
    const first = (args: Args) => { const row = this.find(model, args)[0]; return row ? this.project(model, row, args) : null; };
    const orThrow = (args: Args) => { const row = first(args); if (!row) throw new Error(`memory db: no ${model} matches`); return row; };
    return {
      findUnique: async (args: Args) => first(args),
      findFirst: async (args: Args) => first(args),
      findUniqueOrThrow: async (args: Args) => orThrow(args),
      findFirstOrThrow: async (args: Args) => orThrow(args),
      findMany: async (args: Args = {}) => this.find(model, args).map((row) => this.project(model, row, args)),
      count: async (args: Args = {}) => this.rows(model, args.where).length,
      aggregate: async (args: { where?: WhereInput; _min?: Record<string, true>; _sum?: Record<string, true> }) => {
        const rows = this.rows(model, args.where);
        const each = (keys: Record<string, true> | undefined, of: (present: Row[], key: string) => unknown) =>
          Object.fromEntries(Object.keys(keys ?? {}).map((key) => [key, of(rows.filter((r) => r[key] !== null), key) ?? null]));
        return {
          _min: each(args._min, (present, key) => this.sorted(model, present, { [key]: "asc" })[0]?.[key]),
          _sum: each(args._sum, (present, key) => (present.length === 0 ? null : present.reduce((sum, r) => sum + Number(r[key]), 0))),
        };
      },
      groupBy: async (args: { by: string[]; where?: WhereInput; _sum: Record<string, true> }) => {
        const groups = new Map<string, Row[]>();
        for (const row of this.rows(model, args.where)) {
          const key = JSON.stringify(args.by.map((column) => row[column]));
          groups.set(key, [...(groups.get(key) ?? []), row]);
        }
        return [...groups.values()].map((rows) => ({ ...Object.fromEntries(args.by.map((column) => [column, rows[0]![column]])),
          _sum: Object.fromEntries(Object.keys(args._sum).map((key) => [key, rows.reduce((sum, row) => sum + Number(row[key]), 0)])) }));
      },
      createMany: async (args: { data: Row[]; skipDuplicates?: boolean }) => ({ count: this.insert(model, args.data, args.skipDuplicates === true) }),
    };
  }

  /** `member_money_application_state(booking)`, as the SQL function projects it. */
  applicationState(bookingId: string): ApplicationState {
    const links = new Map(this.tables.memberMoneySourceLink!.map((l) => [l.id, l]));
    const journals = new Map(this.tables.memberMoneyJournal!.map((j) => [j.id, j]));
    const lines = this.tables.memberMoneyLine!;
    const sources = lines.filter((l) => l.bookingId === bookingId).map((l) => {
      const link = links.get(l.sourceLinkId as string)!;
      const transaction = link.sourceKind === "PAYMENT" ? this.tables.paymentTransaction!.find((t) => t.id === link.sourceId) : undefined;
      const refund = link.sourceKind === "REFUND" ? this.tables.paymentRefund!.find((r) => r.stripeRefundId === link.sourceId) : undefined;
      // #4518 (M6b): a receipt or refund no row holds keeps its capture as its own line's evidence.
      const evidence = l.evidence as Record<string, string | null> | null;
      const rowless = link.sourceKind === "PROVIDER_FACT" ? evidence?.[CAPTURE_EVIDENCE_KEYS.receipt] : link.sourceKind === "REFUND" && !refund ? evidence?.[CAPTURE_EVIDENCE_KEYS.refund] : null;
      return { id: l.id, sourceKind: link.sourceKind, account: l.account, side: l.side, amountCents: l.amountCents, debtorKind: l.debtorKind,
        memberId: l.memberId, organisationId: l.organisationId, currency: journals.get(l.journalId as string)!.currency, bookingId: l.bookingId,
        obligationId: l.obligationId, capture: (transaction ?? refund)?.stripePaymentIntentId ?? rowless ?? null, reversed: lines.some((r) => r.originalLineId === l.id) };
    });
    const obligations = this.tables.memberMoneyObligation!.filter((o) => lines.some((l) => l.obligationId === o.id && l.bookingId === bookingId))
      .map((o) => ({ id: o.id, key: o.obligationKey, kind: o.kind, faceCents: o.faceCents, debtorKind: o.debtorKind, memberId: o.memberId,
        organisationId: o.organisationId, currency: journals.get(o.journalId as string)!.currency }));
    const applications = this.tables.memberMoneyApplication!.filter((a) => sources.some((s) => s.id === a.sourceLineId))
      .map((a) => ({ id: a.id, sourceLineId: a.sourceLineId, obligationId: a.obligationId, amountCents: a.amountCents, reversesApplicationId: a.reversesApplicationId }));
    // #4516: open reservations (no release) of the booking's obligations, as the SQL function projects them.
    const released = new Set(this.tables.memberMoneyRefundReservationRelease!.map((x) => x.reservationId));
    const reservations = this.tables.memberMoneyRefundReservation!.filter((r) => !released.has(r.id) && obligations.some((o) => o.id === r.obligationId))
      .map((r) => ({ id: r.id, attemptKey: r.attemptKey, obligationId: r.obligationId, capture: r.stripePaymentIntentId, amountCents: r.amountCents }));
    // Through the projection's own schema, so a row this double holds in the wrong shape fails here.
    return MemberMoneyApplicationState.parse({ sources, obligations, applications, reservations });
  }
}
