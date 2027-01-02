import type { Prisma } from "@prisma/client";
import { isPrismaKnownUniqueConstraintError } from "@/lib/prisma-known-errors";
import type { LineItem } from "xero-node";
import type { EarlierXeroAttempt } from "../../xero-line-tax-mismatches";
import { prisma } from "../../prisma";
import logger from "../../logger";
import { isGiveBackNoteScope, isUnpaidAskBilledOffsetNoteScope } from "../../xero-review-task-key";
import type { XeroTaxRendering } from "../../xero-tax-rendering";
import {
  planModificationCreditNote,
  type ModificationCreditNoteAnchor,
  type ModificationCreditNotePlan,
  type ModificationCreditNotePlanInput,
} from "./modification-credit-note-plan";
import { readItemisedShareSliceEvents, readReviewClosure, readSupplementarySliceEvent } from "./supplementary-invoice-manifest";
import { confirmBilledSliceDocument, type SliceEvent } from "./supplementary-invoice-plan";
import { LIVE_COVER_MANIFEST } from "./live-export-cover";
import { isCoverageRaceLostTwice, retryLostCoverageRace, writeExportManifest } from "./store";

/**
 * AN EDIT'S CREDIT NOTE'S EXPORT MANIFEST, FOR THE SENDER (#4525, Ledger M13;
 * ALP-753). `createXeroCreditNoteForModification` records it once its sync
 * operation has completed (or ended PARTIAL: the note exists either way), in a
 * short transaction of its own, as the supplementary invoice's is recorded
 * (`supplementary-invoice-manifest.ts`). Nothing here changes what is sent or
 * how the operation ends: a failure is logged and swallowed.
 *
 * First write wins. The same role and legacy key keeps its first row, and a
 * slice another note of this role still covers (no release on its manifest) is
 * recorded as CONFLICT `ALREADY_COVERED`, with no coverage, as the refund note
 * does (`refund-note-manifest.ts`): a second note for the same reduction never
 * returns it twice. The unique coverage key is the last word: a COVERED
 * note that loses a race to it (P2002) retries once in a fresh transaction, so
 * its precheck sees the winner and it records `ALREADY_COVERED`
 * (`retryLostCoverageRace`, shared with the refund note since #5553); a second
 * P2002 leaves no manifest row, is warned of there, and is swallowed here.
 *
 * No advisory lock: the manifest changes no booking status, capacity or
 * settlement money, so it joins neither `pg_advisory_xact_lock(1)` nor the
 * lodge capacity lock (`INV-LOCK-001`); its unique keys are the exclusion.
 *
 * #5473: the sender plans before it sends (`planModificationCreditNoteLines`)
 * and sends the plan's lines, the journal's GST on each when COVERED and not
 * paused. The recorder re-plans under the mode the send used and holds the
 * result to the lines sent and returned (`confirmBilledSliceDocument`) outside
 * the transaction; the slice precheck and the retry are unchanged.
 */

type Db = Prisma.TransactionClient;

/** The anchor a note's scope names (`reviewTaskKeyParts`): the edit's own, a review task's share, or a give-back or billed offset. */
export function modificationCreditNoteAnchor(modificationId: string, reviewTaskId: string | undefined): ModificationCreditNoteAnchor {
  if (!reviewTaskId) return { kind: "MODIFICATION", modificationId };
  if (isGiveBackNoteScope(reviewTaskId) || isUnpaidAskBilledOffsetNoteScope(reviewTaskId)) {
    return { kind: "OTHER_SCOPE", modificationId, scope: reviewTaskId };
  }
  return { kind: "REVIEW_SHARE", modificationId, taskId: reviewTaskId };
}

async function readNoteSliceEvent(db: Pick<Db, "memberMoneyJournal">, bookingId: string, anchor: ModificationCreditNoteAnchor): Promise<SliceEvent | null | "AMBIGUOUS"> {
  if (anchor.kind === "OTHER_SCOPE") return null;
  if (anchor.kind === "REVIEW_SHARE") return readReviewClosure(db, bookingId, anchor.taskId);
  return readSupplementarySliceEvent(db, bookingId, { kind: "MODIFICATION", modificationId: anchor.modificationId });
}

/** A COVERED plan whose slice another live note of this role already covers becomes CONFLICT `ALREADY_COVERED`. */
async function refuseCoveredSlices(db: Db, plan: ModificationCreditNotePlan): Promise<ModificationCreditNotePlan> {
  if (plan.outcome !== "COVERED") return plan;
  const taken = await db.memberMoneyExportCoverage.findFirst({
    where: {
      documentRole: "MODIFICATION_CREDIT_NOTE",
      OR: plan.coverage.map((c) => ({ account: c.account, chargeIdentity: c.chargeIdentity, sliceKey: c.sliceKey ?? "" })),
      manifest: { ...LIVE_COVER_MANIFEST, NOT: { legacyKey: plan.legacyKey } },
    },
    select: { sliceKey: true, manifest: { select: { providerInvoiceId: true } } },
  });
  if (!taken) return plan;
  return {
    legacyKey: plan.legacyKey, payloadHash: plan.payloadHash, frozenMapping: plan.frozenMapping, lineTotalCents: plan.lineTotalCents, lines: plan.lines,
    outcome: "CONFLICT",
    reason: "ALREADY_COVERED",
    problem: `the slice ${taken.sliceKey} is already returned by credit note ${taken.manifest.providerInvoiceId}`,
  };
}

/** What the sender knows of the edit's note it builds: the planner's input without the anchor and the journal reads. */
export interface ModificationCreditNotePlanRequest extends Pick<ModificationCreditNotePlanInput, "bookingId" | "legacyKey" | "lines" | "priceLines" | "taxOverrides"> {
  modificationId: string;
  /** The note's scope (`reviewTaskId` on the sender): a review task, a give-back or a billed offset; absent for the edit's own. */
  reviewTaskId?: string;
  /** The booking's tax rendering the note is sent with (#4632), frozen beside its lines. */
  taxRendering: XeroTaxRendering;
  /** The tasks whose settled shares the built lines itemise; empty for the single line. */
  itemisedShareTaskIds: readonly string[];
}

/** Plan the edit's note from the journal as it stands now. */
async function planFromJournal(input: ModificationCreditNotePlanRequest) {
  const { bookingId } = input;
  const anchor = modificationCreditNoteAnchor(input.modificationId, input.reviewTaskId);
  const journal = {
    sliceEvent: await readNoteSliceEvent(prisma, bookingId, anchor),
    shareEvents: anchor.kind === "MODIFICATION"
      ? await readItemisedShareSliceEvents(prisma, bookingId, anchor, input.itemisedShareTaskIds)
      : [],
  };
  return (lines: LineItem[], taxOverrides: ModificationCreditNotePlanInput["taxOverrides"]): ModificationCreditNotePlan =>
    planModificationCreditNote({
      bookingId, anchor, legacyKey: input.legacyKey, lines, taxRendering: input.taxRendering, priceLines: input.priceLines, taxOverrides, ...journal,
    });
}

/**
 * #5473: plan the edit's note before it is sent, so the sender sends the
 * plan's lines. Null (logged) when the journal cannot be read: the sender then
 * sends the builders' lines under no overrides.
 */
export async function planModificationCreditNoteLines(input: ModificationCreditNotePlanRequest): Promise<ModificationCreditNotePlan | null> {
  try {
    return (await planFromJournal(input))(input.lines, input.taxOverrides);
  } catch (error) {
    logger.error({ err: error, bookingId: input.bookingId }, "Could not plan the edit's credit note's lines; it goes with Xero's own tax");
    return null;
  }
}

/** Record the manifest for the edit's credit note just sent. A key already recorded keeps its first row. Never throws. */
export async function recordModificationCreditNoteManifest(input: ModificationCreditNotePlanRequest & {
  /** The lines the note was sent with: the send-time plan's, or the builders' when there was none. */
  sentLines: LineItem[];
  /** The lines Xero says the returned note carries. */
  billedLines: LineItem[];
  /** The earlier attempts under the key, read before this one stored its own (`readEarlierXeroAttempts`). */
  earlierAttempts: EarlierXeroAttempt[];
  providerCreditNoteId: string;
}): Promise<void> {
  const { bookingId, providerCreditNoteId } = input;
  try {
    const replan = await planFromJournal(input);
    const built = confirmBilledSliceDocument(replan(input.lines, input.taxOverrides), {
      sent: input.sentLines,
      billed: input.billedLines,
      earlierAttempts: input.earlierAttempts,
      replan: (lines) => replan(lines, null),
    });
    const record = () => prisma.$transaction(async (tx) => {
      const settled = await refuseCoveredSlices(tx, built);
      const written = await writeExportManifest(tx, {
        documentRole: "MODIFICATION_CREDIT_NOTE",
        legacyKey: settled.legacyKey,
        bookingId,
        outcome: settled.outcome,
        reason: settled.outcome === "CONFLICT" ? settled.reason : null,
        payloadHash: settled.payloadHash,
        frozenMapping: settled.frozenMapping as Prisma.InputJsonObject,
        lineTotalCents: settled.lineTotalCents,
        providerInvoiceId: providerCreditNoteId,
        coverage: settled.outcome === "COVERED" ? settled.coverage : [],
      });
      return { plan: settled, result: written };
    });
    const { plan, result } = await retryLostCoverageRace(record, () => built.outcome === "COVERED", () => ({
      role: "MODIFICATION_CREDIT_NOTE", bookingId, providerObjectId: providerCreditNoteId, legacyKey: built.legacyKey,
      chargeIdentities: built.outcome === "COVERED" ? built.coverage.map((c) => c.chargeIdentity) : [],
    }));
    if (plan.outcome === "CONFLICT" && result === "WRITTEN") {
      const message = plan.reason === "ALREADY_COVERED"
        ? "Another edit credit note already returns this slice; this note's manifest records a conflict with no coverage and the note still sent"
        : "The edit's credit note does not match the journal; its manifest records a conflict and the note still sent";
      logger.warn({ bookingId, providerCreditNoteId, reason: plan.reason, problem: plan.problem }, message);
    }
    if (result === "KEPT_FIRST") {
      logger.info({ bookingId, providerCreditNoteId }, "The edit's credit note's manifest was already recorded differently; the first row stands");
    }
  } catch (error) {
    if (isPrismaKnownUniqueConstraintError(error)) {
      // A race lost twice was already warned of as leaving no manifest row.
      if (isCoverageRaceLostTwice(error)) return;
      logger.info({ bookingId, providerCreditNoteId }, "Another run recorded the edit's credit note's manifest, or covered its slice, first; the first row stands");
      return;
    }
    logger.error({ err: error, bookingId, providerCreditNoteId }, "Could not record the edit's credit note's export manifest; the note is unchanged");
  }
}
