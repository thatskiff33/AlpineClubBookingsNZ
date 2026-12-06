import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { isPrismaKnownUniqueConstraintError } from "@/lib/prisma-known-errors";
import type { LineAmountTypes, LineItem } from "xero-node";
import { buildXeroBookingInvoiceCorrelationKey } from "../../xero-booking-invoice-key";
import { prisma } from "../../prisma";
import { decodeRawRows } from "../../raw-sql-rows";
import logger from "../../logger";
import { providerAmountToCents } from "../../money-provider-amount";
import { storedInvoiceRequestLines } from "../../xero-json";
import { primaryInvoiceLinkedByCreate } from "../../xero-primary-invoice-fee-at-link";
import { readBookingChargeLegs } from "./booking-journal-read";
import {
  confirmBilledPrimaryInvoice,
  planPrimaryBookingInvoice,
  planPrimaryInvoiceUpdate,
  planReplayedPrimaryBookingInvoice,
  type PrimaryInvoicePlan,
  type PrimaryInvoicePlanInput,
} from "./primary-invoice-plan";
import { alreadyCoveredPlan, coverTakenBy } from "./invoice-live-cover";
import {
  COVERED_AFTER_RELEASE,
  coveredAfterReleaseKey,
  isCoverableConflict,
  isCoverageRaceLostTwice,
  readLiveInvoiceCoverage,
  retryLostCoverageRace,
  writeExportManifest,
} from "./store";

/**
 * THE PRIMARY INVOICE'S EXPORT MANIFEST, FOR THE SENDER (#4525, Ledger M13).
 * `createXeroInvoiceForBooking` plans after it builds its lines, sends its own
 * lines, and records the plan once the invoice link is stored, in a short
 * transaction of its own. Nothing here changes what is sent or how the sync
 * operation ends: a failure is logged and swallowed, and the replay path
 * (the invoice id already stored) tries again from the stored request lines.
 * A group child's primary invoice raised while the organiser's combined group
 * invoice covers its components records ALREADY_COVERED, and is covered once
 * that cover is released (#5478).
 * No advisory lock: the manifest changes no booking status or settlement money,
 * and its unique keys are the exclusion.
 */

/** Plan the invoice from the booking's posted charge legs, or null (logged) when they cannot be read. */
export async function planPrimaryInvoiceManifest(input: Omit<PrimaryInvoicePlanInput, "postedLegs">): Promise<PrimaryInvoicePlan | null> {
  try {
    return planPrimaryBookingInvoice({ ...input, postedLegs: await readBookingChargeLegs(prisma, input.bookingId) });
  } catch (error) {
    logger.error({ err: error, bookingId: input.bookingId }, "Could not plan the primary invoice's export manifest");
    return null;
  }
}

export type PrimaryInvoiceManifestSource =
  /** A raise: the plan made before sending, and the lines Xero says the returned invoice bills. */
  | { kind: "BUILT"; bookingId: string; plan: PrimaryInvoicePlan | null; billedLines: LineItem[] }
  /**
   * The replay: the claimed operation's stored `invoices[0].lineItems`, or null
   * when it holds none, and that invoice's stored `lineAmountTypes` (#4632).
   */
  | { kind: "REPLAY"; bookingId: string; storedLines: LineItem[] | null; storedLineAmountTypes: string | null };

type Db = Prisma.TransactionClient;
const ROLE = "PRIMARY_BOOKING_INVOICE" as const;

function writePrimaryManifest(db: Db, bookingId: string, plan: PrimaryInvoicePlan, providerInvoiceId: string) {
  return writeExportManifest(db, {
    documentRole: ROLE,
    legacyKey: plan.legacyKey,
    bookingId,
    outcome: plan.outcome,
    reason: plan.outcome === "CONFLICT" ? plan.reason : null,
    payloadHash: plan.payloadHash,
    frozenMapping: plan.frozenMapping as Prisma.InputJsonObject,
    lineTotalCents: plan.lineTotalCents,
    providerInvoiceId,
    coverage: plan.outcome === "COVERED" ? plan.coverage : [],
  });
}

/**
 * Record the manifest for the invoice just linked. A plan writes COVERED and its
 * coverage, a conflict writes CONFLICT alone; a key already recorded keeps its
 * first row. A component another invoice still covers (a combined group
 * invoice covering this child, #5478) makes the plan ALREADY_COVERED: a visible
 * conflict row, never a refused insert and no row. Once that cover is released
 * the conflict's successor covers the components. Never throws.
 */
export async function recordPrimaryInvoiceManifest(source: PrimaryInvoiceManifestSource, providerInvoiceId: string): Promise<void> {
  const { bookingId } = source;
  const context = { bookingId, providerInvoiceId };
  let planOwn: (db: Db) => Promise<PrimaryInvoicePlan | null>;
  if (source.kind === "BUILT") {
    const confirmed = source.plan && confirmBilledPrimaryInvoice(source.plan, source.billedLines);
    planOwn = async () => confirmed;
  } else {
    const { storedLines, storedLineAmountTypes } = source;
    if (!storedLines) return;
    planOwn = async (db) => planReplayedPrimaryBookingInvoice({
      bookingId, storedLines, storedLineAmountTypes, postedLegs: await readBookingChargeLegs(db, bookingId),
    });
  }
  try {
    // 1. The invoice's own row, planned and checked against live invoice cover
    // in one short transaction, and once more if a COVERED plan lost the race
    // for its coverage key (`retryLostCoverageRace`, #5553).
    let mayBeBlocked = true;
    const attempted: { plan: PrimaryInvoicePlan | null } = { plan: null };
    try {
      const written = await retryLostCoverageRace(
        () => prisma.$transaction(async (tx) => {
          attempted.plan = null;
          const plan = await planOwn(tx);
          if (!plan) return null;
          const live = plan.outcome === "COVERED" ? await readLiveInvoiceCoverage(tx, plan.coverage) : [];
          const settled = alreadyCoveredPlan(plan, live, providerInvoiceId);
          attempted.plan = settled;
          return { plan: settled, takenBy: coverTakenBy(plan, live, providerInvoiceId), result: await writePrimaryManifest(tx, bookingId, settled, providerInvoiceId) };
        }),
        () => attempted.plan?.outcome === "COVERED",
        () => ({ role: ROLE, ...context, legacyKey: attempted.plan?.legacyKey ?? null }),
      );
      if (!written) return;
      const { plan, takenBy, result } = written;
      if (result === "WRITTEN" && takenBy) {
        logger.warn({ ...context, coveringRole: takenBy.documentRole, coveringInvoiceId: takenBy.providerInvoiceId, problem: plan.outcome === "CONFLICT" ? plan.problem : null },
          "Another invoice still covers the primary invoice's components; its manifest records an ALREADY_COVERED conflict, covered once that cover is released");
      } else if (plan.outcome === "CONFLICT" && result === "WRITTEN") {
        logger.warn({ ...context, reason: plan.reason, problem: plan.problem }, "The primary invoice's lines do not match the journal; its manifest records a conflict");
      }
      if (result === "KEPT_FIRST") {
        logger.info(context, "The primary invoice's manifest was already recorded differently; the first row stands");
      }
      // A row this run wrote is the conflict only when it planned one.
      mayBeBlocked = result !== "WRITTEN" || (plan.outcome === "CONFLICT" && plan.reason === "ALREADY_COVERED");
    } catch (error) {
      if (!isPrismaKnownUniqueConstraintError(error)) throw error;
      // `retryLostCoverageRace` has already warned of a race lost twice: no first row stands.
      if (!isCoverageRaceLostTwice(error)) {
        logger.info(context, "Another run recorded this primary invoice's manifest at the same moment; the first row stands");
      }
    }
    if (!mayBeBlocked) return;
    // 2. Cover on release: the conflict's successor, once the cover it met has ended.
    await coverPrimaryConflictAfterRelease(bookingId);
  } catch (error) {
    logger.error({ err: error, ...context }, "Could not record the primary invoice's export manifest; a replay tries again");
  }
}

/** What re-planning a primary ALREADY_COVERED conflict came to (#5478). */
export type PrimaryConflictCoverOutcome =
  /** This call wrote the conflict's successor: its components are covered now. */
  | "COVERED"
  /** Nothing written: no coverable conflict, cover still live, or no plan that covers (yet). */
  | "UNCHANGED"
  /** The attempt threw and was logged; the next release or sweep tries again. */
  | "FAILED";

/**
 * #5478: turn a child's primary ALREADY_COVERED conflict into cover once the
 * combined group invoice cover it met is released. Called by the recorder
 * after its own row commits (its step 2), by every release of a combined
 * invoice's cover after that release commits (for each child the released
 * manifests froze), and by the payments cycle's sweep. The recorder's row and
 * the release commit in separate transactions, and each side re-plans after its
 * own commit, so whichever commits second sees the other.
 *
 * The plan comes from the stored request of the child's primary CREATE
 * operation that linked the conflict's invoice (`planFromLinkingCreate`). That
 * operation records the invoice it linked in the same transaction as the
 * payment's link, before the recorder runs, so it is found while the operation
 * is still RUNNING, and after it FAILED or was resolved by hand. Never throws.
 */
export async function coverPrimaryConflictAfterRelease(bookingId: string): Promise<PrimaryConflictCoverOutcome> {
  try {
    return (await coverConflictAfterRelease(bookingId)) ? "COVERED" : "UNCHANGED";
  } catch (error) {
    if (isPrismaKnownUniqueConstraintError(error)) {
      logger.info({ bookingId }, "Another run covered the primary invoice's components first; the first row stands");
      return "UNCHANGED";
    }
    logger.error({ err: error, bookingId }, "Could not cover the primary invoice's components after the cover it met was released");
    return "FAILED";
  }
}

/** One page of the primary-conflict sweep, and how many pages one run reads at most (1,000 conflicts). */
export const PRIMARY_CONFLICT_SWEEP_PAGE_SIZE = 100;
export const PRIMARY_CONFLICT_SWEEP_MAX_PAGES = 10;
const COVERABLE_PRIMARY_CONFLICT_ROW = z.object({ id: z.string(), bookingId: z.string() });

/**
 * One page of the primary invoices' ALREADY_COVERED conflicts that may still
 * become cover, by manifest id: after `range.after` (exclusive) and up to
 * `range.through` (inclusive), each bound optional. Exported for its
 * real-PostgreSQL proof.
 *
 * The work set is `isCoverableConflict`'s rule in SQL (`INV-SSOT`: change both
 * together; `primary-invoice-manifest-combined-cover.realdb.test.ts` holds them
 * to the same rows): a PRIMARY ALREADY_COVERED conflict, not released, with no
 * successor under `coveredAfterReleaseKey`. A healed conflict leaves it; one
 * that cannot be covered yet (its blocking cover carries money, or the
 * booking's charges no longer match the invoice) stays and is re-planned each
 * run.
 */
export async function readCoverablePrimaryConflictPage(range: { after?: string; through?: string }) {
  const after = range.after === undefined ? Prisma.empty : Prisma.sql`AND m."id" > ${range.after}`;
  const through = range.through === undefined ? Prisma.empty : Prisma.sql`AND m."id" <= ${range.through}`;
  const rows = await prisma.$queryRaw`
    SELECT m."id", m."bookingId"
    FROM "MemberMoneyExportManifest" m
    WHERE m."documentRole" = ${ROLE}::"MemberMoneyExportDocumentRole"
      AND m."outcome" = 'CONFLICT'
      AND m."reason" = 'ALREADY_COVERED'
      AND NOT EXISTS (SELECT 1 FROM "MemberMoneyExportCoverageRelease" r WHERE r."manifestId" = m."id")
      AND NOT EXISTS (SELECT 1 FROM "MemberMoneyExportManifest" s
        WHERE s."documentRole" = m."documentRole" AND s."legacyKey" = m."legacyKey" || ${COVERED_AFTER_RELEASE})
      ${after}
      ${through}
    ORDER BY m."id" ASC
    LIMIT ${PRIMARY_CONFLICT_SWEEP_PAGE_SIZE}
  `;
  return decodeRawRows(rows, COVERABLE_PRIMARY_CONFLICT_ROW, "coverable primary invoice conflicts");
}

export interface PrimaryConflictSweepResult {
  checked: number;
  covered: number;
  /** Conflicts whose re-plan threw (each logged); the next run tries them again. */
  failures: number;
  truncated: boolean;
  failed: boolean;
}

/**
 * #5478: heal what no release's own retry reached (a crash between a combined
 * invoice's release and its retry of the children, or an old-colour release
 * while the colours overlap): every primary ALREADY_COVERED conflict that may
 * still become cover is re-planned (`coverPrimaryConflictAfterRelease`), and
 * covered where no other invoice live-covers its components now. The payments
 * cycle runs it inside the combined cover sweep.
 *
 * A run reads at most `PRIMARY_CONFLICT_SWEEP_MAX_PAGES` pages, starting at a
 * random manifest id and wrapping round, so conflicts that stay blocked can
 * never keep the ones after them unread run after run. Never throws: a failed
 * read says so in `failed`, a run that stops at its cap in `truncated`, and a
 * conflict whose re-plan threw counts in `failures`.
 */
export async function sweepCoverablePrimaryConflicts(start: string = randomUUID()): Promise<PrimaryConflictSweepResult> {
  const result = await sweepPrimaryConflictsFrom(start);
  if (result.failures > 0) {
    logger.warn({ failures: result.failures, checked: result.checked }, "The sweep could not re-plan some primary invoice ALREADY_COVERED conflicts; each is logged and the next run tries again");
  }
  return result;
}

async function sweepPrimaryConflictsFrom(start: string): Promise<PrimaryConflictSweepResult> {
  const result: PrimaryConflictSweepResult = { checked: 0, covered: 0, failures: 0, truncated: false, failed: false };
  try {
    // From `start` to the end, then from the beginning up to `start`.
    const passes: { after?: string; through?: string }[] = [{ after: start }, { through: start }];
    let pages = 0;
    for (const pass of passes) {
      let after = pass.after;
      for (;;) {
        if (pages === PRIMARY_CONFLICT_SWEEP_MAX_PAGES) return { ...result, truncated: true };
        pages += 1;
        const rows = await readCoverablePrimaryConflictPage({ after, through: pass.through });
        for (const row of rows) {
          result.checked += 1;
          const outcome = await coverPrimaryConflictAfterRelease(row.bookingId);
          if (outcome === "COVERED") result.covered += 1;
          if (outcome === "FAILED") result.failures += 1;
        }
        if (rows.length < PRIMARY_CONFLICT_SWEEP_PAGE_SIZE) break;
        after = rows[rows.length - 1]!.id;
      }
    }
    return result;
  } catch (error) {
    logger.error({ err: error }, "Could not sweep the primary invoices' ALREADY_COVERED conflicts; the next run tries again");
    return { ...result, failed: true };
  }
}

/**
 * The booking's primary ALREADY_COVERED conflict, re-planned in a transaction
 * of its own: when no other invoice live-covers its components now, its
 * successor manifest (`coveredAfterReleaseKey`) records them at the next
 * coverage generation and the conflict stays as history (owner decision,
 * 25 Nov 2026, #4525). While that cover is live nothing is written. True when
 * this call wrote the successor.
 */
async function coverConflictAfterRelease(bookingId: string): Promise<boolean> {
  const conflictKey = buildXeroBookingInvoiceCorrelationKey(bookingId);
  const covered = await prisma.$transaction(async (tx) => {
    if (!(await isCoverableConflict(tx, ROLE, conflictKey))) return null;
    const conflict = await tx.memberMoneyExportManifest.findUnique({
      where: { documentRole_legacyKey: { documentRole: ROLE, legacyKey: conflictKey } },
      select: { providerInvoiceId: true },
    });
    if (!conflict) return null;
    const plan = await planFromLinkingCreate(tx, bookingId, conflict.providerInvoiceId);
    if (plan?.outcome !== "COVERED") return null;
    const successor: PrimaryInvoicePlan = { ...plan, legacyKey: coveredAfterReleaseKey(conflictKey) };
    const live = await readLiveInvoiceCoverage(tx, plan.coverage);
    if (alreadyCoveredPlan(successor, live, conflict.providerInvoiceId).outcome !== "COVERED") return null;
    return { providerInvoiceId: conflict.providerInvoiceId, result: await writePrimaryManifest(tx, bookingId, successor, conflict.providerInvoiceId) };
  });
  if (covered?.result !== "WRITTEN") return false;
  logger.info({ bookingId, providerInvoiceId: covered.providerInvoiceId },
    "The cover the primary invoice's ALREADY_COVERED conflict met was released; its components are covered now");
  return true;
}

/**
 * The plan from the stored lines of the booking's primary CREATE operation
 * that linked `invoiceId`, or null when none stores lines. The operation is
 * known by the invoice its request records as linked
 * (`primaryInvoiceLinkedByCreate`, written with the payment's link) or, for an
 * operation from before that record, by the `xeroObjectId` its completion
 * sets. A row that names the invoice by completion is read first.
 */
async function planFromLinkingCreate(db: Db, bookingId: string, invoiceId: string): Promise<PrimaryInvoicePlan | null> {
  const rows = await db.xeroSyncOperation.findMany({
    where: {
      entityType: "INVOICE", operationType: "CREATE", localModel: "Payment",
      correlationKey: buildXeroBookingInvoiceCorrelationKey(bookingId),
    },
    orderBy: { createdAt: "asc" },
    select: { requestPayload: true, xeroObjectId: true },
  });
  const linking = rows
    .filter((row) => row.xeroObjectId === invoiceId || primaryInvoiceLinkedByCreate(row.requestPayload) === invoiceId)
    .sort((a, b) => Number(b.xeroObjectId === invoiceId) - Number(a.xeroObjectId === invoiceId));
  for (const row of linking) {
    const { storedLines, storedLineAmountTypes } = storedInvoiceRequestLines(row.requestPayload);
    if (storedLines && storedLines.length > 0) {
      return planReplayedPrimaryBookingInvoice({ bookingId, storedLines, storedLineAmountTypes, postedLegs: await readBookingChargeLegs(db, bookingId) });
    }
  }
  return null;
}

/**
 * #4525 (ALP-436): record the manifest for an update just sent to an issued
 * primary invoice (`updateXeroBookingInvoiceForBooking`), beside the primary
 * manifest it stands on: an ALREADY_COVERED primary's successor once one
 * covers (#5478), else the primary's own row. Nothing is recorded when the booking's primary
 * invoice has no manifest (raised before M13). Never throws.
 */
export async function recordPrimaryInvoiceUpdateManifest(input: {
  bookingId: string;
  legacyKey: string;
  providerInvoiceId: string;
  lines: LineItem[];
  lineAmountTypes: LineAmountTypes;
  providerTotal: unknown;
}): Promise<void> {
  const { bookingId, providerInvoiceId } = input;
  try {
    const providerTotalCents = providerAmountToCents(input.providerTotal);
    if (providerTotalCents === null) {
      logger.warn({ bookingId, providerInvoiceId }, "Could not record the primary invoice update's manifest without a provider total");
      return;
    }
    const primaryUnder = (legacyKey: string) => prisma.memberMoneyExportManifest.findUnique({
      where: { documentRole_legacyKey: { documentRole: ROLE, legacyKey } },
      select: { id: true, outcome: true, reason: true, lineTotalCents: true, providerInvoiceId: true },
    });
    const primaryKey = buildXeroBookingInvoiceCorrelationKey(bookingId);
    let primary = await primaryUnder(primaryKey);
    // #5478: an ALREADY_COVERED primary covered after release stands on its successor, which carries the cover.
    if (primary?.outcome === "CONFLICT" && primary.reason === "ALREADY_COVERED") {
      primary = (await primaryUnder(coveredAfterReleaseKey(primaryKey))) ?? primary;
    }
    const plan = planPrimaryInvoiceUpdate({ ...input, providerTotalCents, primary });
    if (!plan) return;
    const result = await prisma.$transaction((tx) => writeExportManifest(tx, {
      documentRole: "PRIMARY_BOOKING_INVOICE_UPDATE",
      legacyKey: plan.legacyKey,
      bookingId,
      outcome: plan.outcome,
      reason: plan.outcome === "CONFLICT" ? plan.reason : null,
      payloadHash: plan.payloadHash,
      frozenMapping: plan.frozenMapping as Prisma.InputJsonObject,
      lineTotalCents: plan.lineTotalCents,
      providerInvoiceId,
      coverage: [],
    }));
    if (plan.outcome === "CONFLICT" && result === "WRITTEN") {
      logger.warn({ bookingId, providerInvoiceId, problem: plan.problem }, "The primary invoice's update does not match its manifest; the update's manifest records a conflict");
    }
    if (result === "KEPT_FIRST") {
      logger.info({ bookingId, providerInvoiceId }, "The primary invoice update's manifest was already recorded differently; the first row stands");
    }
  } catch (error) {
    if (isPrismaKnownUniqueConstraintError(error)) {
      logger.info({ bookingId, providerInvoiceId }, "Another run recorded the primary invoice update's manifest first; the first row stands");
      return;
    }
    logger.error({ err: error, bookingId, providerInvoiceId }, "Could not record the primary invoice update's export manifest");
  }
}
