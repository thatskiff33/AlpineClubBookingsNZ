import type { LineItem } from "xero-node";
import type { MemberMoneyExportConflictReason } from "@prisma/client";
import { modificationChangeFeeKey } from "../../booking-ledger-posting-keys";
import { providerAmountToCents } from "../../money-provider-amount";
import { invoiceLineItemsTotalCents } from "../../xero-modification-line-items";
import { billsTheSameLines, earlierAttemptsExplainingReply, lineTaxAmountsMatch, lineTaxMismatches, type EarlierXeroAttempt } from "../../xero-line-tax-mismatches";
import type { XeroTaxRendering } from "../../xero-tax-rendering";
import { bookingChargeIdentity } from "./booking-charges";
import { componentKey, liveComponentGross, liveComponentSplit, movedComponents, type PostedRevenueLeg } from "./components";
import {
  billedLinesConflict,
  frozenLineCodes,
  isChangeFeeLine,
  lineCents,
  primaryInvoicePayloadHash,
  splitStayAndFeeCents,
  type PrimaryInvoiceCoverage,
  type TaxAllocation,
  type XeroTaxOverrides,
} from "./primary-invoice-plan";
import { clubTaxRateOfCode } from "../../club-tax-settings";
import { taxLinesFromJournal } from "./tax";

/**
 * THE SUPPLEMENTARY BOOKING INVOICE, PLANNED FROM THE JOURNAL (#4525, Ledger
 * M13; ALP-436). Pure: no database, clock, settings or provider. The sender
 * keeps building and sending its own lines; this says which journal money
 * those lines bill, or why they do not, and the export manifest records it.
 *
 * WHAT A SUPPLEMENTARY INVOICE BILLS. An edit "corrects the whole stay
 * component and charges the remainder" (`booking-charges.ts`), so the stay
 * component is never the edit's alone: the primary invoice billed it as it
 * stood, and each later edit moves it. The invoice therefore covers a SLICE of
 * the stay component, the net movement the edit's own journal event posted,
 * named by that event's key (`sliceKey`). The edit's change fee is a component
 * of its own, created by the edit, and is covered whole.
 *
 * The match, in cents through `invoiceLineItemsTotalCents`: the lines other
 * than the change-fee line equal the event's stay movement, the change-fee
 * line equals the edit's fee component, whose live gross is what the event
 * posted. A second ask (a review task's further share) bills the stay movement
 * of the task's one live review closure and no fee. A reduction netted against
 * a fee bills no component whole or as a slice: a conflict, never a guess.
 *
 * SETTLED REVIEW SHARES. An edit whose lines itemise settled review shares
 * bills the edit's own movement plus each itemised share
 * (`selectModificationDocumentLines`: the stored lines and the shares together
 * explain `priceDiffCents`). Only the shares the sent lines itemise count: a
 * share the single fallback line leaves out, or one settled after the lines
 * were built, is not part of this invoice. Each share's stay movement is posted by its task's
 * review closure (R21), not by the edit's event, so each closure is a slice of
 * its own, keyed by its event: the stay lines equal the sum of the slices, and
 * a closure moves no fee.
 *
 * TAX (#4632). The frozen mapping records the line-amount basis and tax type
 * the sender rendered the invoice with: the booking's own treatment, resolved
 * from its tax anchor (`resolveXeroTaxRendering({ kind: "booking" })`), so an
 * edit to a booking made before a change of treatment records the treatment in
 * force when the booking was made, as its lines carry it. The Xero tax type and
 * the journal's tax codes stay separate namespaces, as on the primary invoice.
 *
 * THE JOURNAL'S GST ON EACH LINE (#5473, after #5208). A COVERED plan for a
 * registered club, with overrides ON, carries each line's `taxAmount`: the
 * summed tax of the stay slices across the stay lines and the edit's fee
 * component's tax on the fee line (`taxLinesFromJournal`). A slice's tax is what
 * its event moved the stay charge's tax by, tax(new stay) − tax(old stay), and an
 * edit's lines can net added and removed nights to a small slice, so the figure
 * is never shared in proportion: each line takes its own GST at the journal's
 * rate and only the residual moves, a cent at most a line
 * (`allocateTaxByLineSplit`). A residual larger than that is TAX_CENTS. PAUSED,
 * unregistered and every conflict send the builders' lines byte for byte. The sender sends the plan's `lines`; the recorder re-plans and
 * holds the result to what was sent and what Xero returned
 * (`confirmBilledSliceDocument`).
 */

/** The event an invoice's slice is cut from, as the store reads it. */
export interface SliceEvent {
  eventKey: string;
  /** A later journal reversed it: its movement no longer stands. */
  reversed: boolean;
  /** The event's own BOOKING_REVENUE and FEE_REVENUE legs. */
  legs: readonly PostedRevenueLeg[];
}

export type SupplementaryAnchor =
  | { kind: "MODIFICATION"; modificationId: string }
  | { kind: "SECOND_ASK"; modificationId: string; taskId: string };

export interface SupplementaryInvoicePlanInput {
  bookingId: string;
  anchor: SupplementaryAnchor;
  /** The sender's idempotency key (`buildXeroSupplementaryInvoiceKey`): the manifest's legacy key. */
  legacyKey: string;
  /** The lines the sender sent. */
  lines: LineItem[];
  /** The booking's tax rendering the sender built and sent the lines with (#4632). */
  taxRendering: XeroTaxRendering;
  /** How the lines were built (`priceLines` on the sync operation), frozen beside them. */
  priceLines: unknown;
  /**
   * The event this invoice's slice is cut from: the edit's `modification:` event,
   * or a second ask's one review closure. Null when the journal holds none;
   * "AMBIGUOUS" when a second ask's task closed more than once.
   */
  sliceEvent: SliceEvent | null | "AMBIGUOUS";
  /**
   * The closures of the settled review shares this invoice itemised, one per
   * share task, each read as a second ask's is (the one live closure, null or
   * "AMBIGUOUS"). Empty for a second ask, which never itemises shares, for the
   * single fallback line, and for an edit whose lines itemise none.
   */
  shareEvents?: ReadonlyArray<SliceEvent | null | "AMBIGUOUS">;
  /** The booking's posted BOOKING_REVENUE and FEE_REVENUE legs (`readBookingChargeLegs`). */
  postedLegs: readonly PostedRevenueLeg[];
  /**
   * #5473: whether the journal's tax goes on each line (`readXeroTaxOverridePause`),
   * or null when the lines are never touched: an earlier attempt's stored lines,
   * or a document whose plan could not be made before it was sent.
   */
  taxOverrides: XeroTaxOverrides | null;
}

export interface SupplementaryInvoiceCoverage extends PrimaryInvoiceCoverage {
  /** The event whose slice a row bills; absent for a component covered whole. */
  sliceKey?: string;
}

/** What a slice document's plan freezes beside its outcome: the same for an invoice and an edit's credit note (ALP-753). */
interface SliceDocumentRendering {
  legacyKey: string;
  payloadHash: string;
  frozenMapping: Record<string, unknown>;
  lineTotalCents: number;
}

/**
 * A slice document's plan: the slices its lines cover, or the one reason they
 * cover none, and the lines to send (#5473): the builders' own, with the
 * journal's tax on each only when COVERED with overrides ON.
 */
export type SliceDocumentPlan =
  | (SliceDocumentRendering & { outcome: "COVERED"; lines: LineItem[]; coverage: SupplementaryInvoiceCoverage[] })
  | (SliceDocumentRendering & { outcome: "CONFLICT"; lines: LineItem[]; reason: MemberMoneyExportConflictReason; problem: string });

/** What a slice document's planner takes beside its journal reads: the one shape both planners share. */
interface SliceDocumentInput {
  anchor: unknown;
  legacyKey: string;
  lines: LineItem[];
  taxRendering: XeroTaxRendering;
  priceLines: unknown;
  taxOverrides: XeroTaxOverrides | null;
}

export type SupplementaryInvoicePlan = SliceDocumentPlan;

/**
 * The rendering frozen beside a slice document's manifest: its key, the hash
 * and codes of the lines sent, how they were built, the tax treatment they
 * were sent with (#4632: the booking's own, from its tax anchor) and the tax
 * code of each slice covered. The one freeze a supplementary invoice and an
 * edit's credit note share.
 */
function sliceDocumentRendering(
  input: SliceDocumentInput,
  coverage: readonly SupplementaryInvoiceCoverage[],
  renderedLines: LineItem[] = input.lines,
  taxAllocation?: SliceTaxAllocation,
): SliceDocumentRendering {
  return {
    legacyKey: input.legacyKey,
    payloadHash: primaryInvoicePayloadHash(renderedLines),
    frozenMapping: {
      source: "BUILT",
      anchor: input.anchor,
      priceLines: input.priceLines ?? null,
      lineCodes: frozenLineCodes(renderedLines),
      taxType: input.taxRendering.taxType ?? null,
      lineAmountTypes: input.taxRendering.lineAmountTypes,
      componentTaxCodes: coverage.map(({ account, chargeIdentity, sliceKey, taxCode }) =>
        ({ account, chargeIdentity, sliceKey: sliceKey ?? null, taxCode })),
      // #5473, as the primary invoice freezes it (#5208); absent where the lines are never touched.
      ...(taxAllocation === undefined ? {} : { taxAllocation }),
    },
    lineTotalCents: invoiceLineItemsTotalCents(renderedLines),
  };
}

/**
 * What a slice document's plan froze about its lines' tax (#5473): each line's
 * own split and the residual (`JOURNAL_LINE_SPLIT`, never the primary invoice's
 * proportional share), that overrides were paused, or that Xero's reply was an
 * earlier attempt's document under the same key, recorded from that attempt's
 * stored lines.
 */
type SliceTaxAllocation = TaxAllocation<"JOURNAL_LINE_SPLIT"> | "EARLIER_ATTEMPT";

/** A slice document's conflict: the lines as built, so the sender sends Xero's own tax. */
export function sliceDocumentConflict(input: SliceDocumentInput, reason: MemberMoneyExportConflictReason, problem: string): SliceDocumentPlan {
  return { outcome: "CONFLICT", lines: input.lines, reason, problem, ...sliceDocumentRendering(input, []) };
}

/**
 * A slice document that covers what it bills or returns, with the journal's tax
 * on its lines when the overrides apply (#5473): the stay slices' summed tax
 * across the stay lines, the fee's across the fee line. The one rendering a
 * supplementary invoice and an edit's credit note share (`INV-SSOT`), through
 * the primary invoice's renderer (`taxLinesFromJournal`), each group at the rate
 * its journal tax code records, so each line takes its own split first.
 */
export function coveredSliceDocument(
  input: SliceDocumentInput,
  coverage: SupplementaryInvoiceCoverage[],
  journalTax: { stayTaxCents: number; feeTaxCents: number },
): SliceDocumentPlan {
  const { lines } = input;
  // Only a built document for a registered club takes the journal's tax.
  const mode = input.taxRendering.taxType === undefined ? null : input.taxOverrides;
  if (mode === null || coverage.length === 0) return { outcome: "COVERED", lines, coverage, ...sliceDocumentRendering(input, coverage) };
  if (mode === "PAUSED") return { outcome: "COVERED", lines, coverage, ...sliceDocumentRendering(input, coverage, lines, "PAUSED") };
  if (coverage.some((c) => c.taxCode === null)) {
    return sliceDocumentConflict(input, "TAX_CENTS", "the journal records no tax on a slice the document's lines are taxed under");
  }
  const positions = lines.map((_, index) => index);
  const isFee = (index: number) => isChangeFeeLine(lines[index]!);
  // Each group's lines take their own GST at the one rate the journal charged what they cover (`allocateTaxByLineSplit`).
  // A group with lines and no coverage moved no journal money (nights swapped at one price beside a fee): its journal
  // tax is 0 and its lines still take their own splits, at the rate the rest of the document was charged at.
  const rateOf = (account: SupplementaryInvoiceCoverage["account"], hasLines: boolean) => {
    if (!hasLines) return 0;
    const own = coverage.filter((c) => c.account === account);
    const rates = new Set((own.length > 0 ? own : coverage).map((c) => clubTaxRateOfCode(c.taxCode!)));
    return rates.size === 1 ? [...rates][0]! : null;
  };
  const stayRate = rateOf("BOOKING_REVENUE", positions.some((index) => !isFee(index)));
  const feeRate = rateOf("FEE_REVENUE", positions.some(isFee));
  if (stayRate === null || feeRate === null) {
    return sliceDocumentConflict(input, "TAX_CENTS", "the journal records no one rate for what the document's lines bill");
  }
  const taxed = taxLinesFromJournal(lines, lines.map(lineCents), [
    { indexes: positions.filter((index) => !isFee(index)), taxCents: journalTax.stayTaxCents, rateBasisPoints: stayRate, label: "the stay slices' tax cannot be shared across their lines" },
    { indexes: positions.filter(isFee), taxCents: journalTax.feeTaxCents, rateBasisPoints: feeRate, label: "the change fee's tax cannot be shared across its line" },
  ]);
  if ("problem" in taxed) return sliceDocumentConflict(input, "TAX_CENTS", taxed.problem);
  return {
    outcome: "COVERED",
    lines: taxed.lines,
    coverage,
    ...sliceDocumentRendering(input, coverage, taxed.lines, { method: "JOURNAL_LINE_SPLIT", lineTaxCents: taxed.lineTaxCents }),
  };
}

/**
 * Hold a slice document's re-plan to what was sent and what Xero returned
 * (#5473), the slice twin of `confirmBilledPrimaryInvoice`. The recorder
 * re-plans after the send, under the overrides mode the send used.
 *
 * A create replayed under its idempotency key returns the document the FIRST
 * request raised. When Xero's reply is not what this attempt sent, or this
 * attempt sent no tax, and an earlier attempt that sent other line tax
 * bills exactly what the reply bills (`earlierAttemptsExplainingReply`, the
 * safeguard's own test), the manifest is that attempt's: planned from its stored lines, never
 * re-allocated (`replan`, under no overrides), and frozen `EARLIER_ATTEMPT`.
 * That needs evidence the reply is that attempt's document: the attempt is
 * known to have raised one, or it sent line tax and the reply holds exactly
 * that tax, or the reply bills other lines than this attempt sent.
 *
 * Without it (#5473 review) the two cannot be told apart: this attempt sent
 * the journal's tax, the reply holds other tax, and the only earlier attempt
 * that could explain it went without line tax and its outcome is unknown (a
 * lost reply). Either that attempt raised the document and the tax is Xero's
 * own, or this one did and Xero changed the tax sent. The safeguard does not
 * pause on it (the same reasoning as `INV-INT-041`); the manifest records a
 * TAX_CENTS conflict with the lines sent and no coverage, and a warning is
 * logged, as `confirmBilledPrimaryInvoice` records a reply it cannot hold to
 * the journal. No admin screen lists manifest conflicts yet.
 *
 * Otherwise a re-plan whose lines carry other tax than was sent (the journal
 * moved in between) is TAX_CENTS; a reply billing other stay or fee cents is
 * STAY_CENTS or FEE_CENTS; a reply holding other tax on a line that was sent
 * with tax is TAX_CENTS. Each conflict records the lines sent, never the
 * re-plan's, and covers nothing.
 */
export function confirmBilledSliceDocument(
  plan: SliceDocumentPlan,
  attempt: {
    sent: ReadonlyArray<LineItem>;
    billed: ReadonlyArray<LineItem>;
    /** The earlier attempts under the key, newest first (`readEarlierXeroAttempts`). */
    earlierAttempts: ReadonlyArray<EarlierXeroAttempt>;
    /** The same planner over other lines, under no overrides. */
    replan: (lines: LineItem[]) => SliceDocumentPlan;
  },
): SliceDocumentPlan {
  const { sent, billed, earlierAttempts } = attempt;
  const carriesTax = (lines: ReadonlyArray<LineItem>) => lines.some((line) => providerAmountToCents(line.taxAmount) !== null);
  const sentBilled = billsTheSameLines(sent, billed);
  const sentHolds = sentBilled && lineTaxMismatches(sent, billed).length === 0;
  const explaining = earlierAttemptsExplainingReply(earlierAttempts, sent, billed);
  const replayed = explaining.find((earlier) => earlier.outcome === "RAISED" || carriesTax(earlier.lines) || !sentBilled);
  if (replayed) {
    const earlierPlan = attempt.replan([...replayed.lines]);
    return { ...earlierPlan, frozenMapping: { ...earlierPlan.frozenMapping, taxAllocation: "EARLIER_ATTEMPT" } };
  }
  const conflict = (reason: MemberMoneyExportConflictReason, problem: string, mapping = plan.frozenMapping): SliceDocumentPlan => ({
    outcome: "CONFLICT",
    reason,
    problem,
    lines: [...sent],
    legacyKey: plan.legacyKey,
    payloadHash: primaryInvoicePayloadHash(sent),
    lineTotalCents: invoiceLineItemsTotalCents(sent),
    frozenMapping: { ...mapping, lineCodes: frozenLineCodes(sent), componentTaxCodes: [] },
  });
  if (!lineTaxAmountsMatch(plan.lines, sent)) {
    // The re-plan's allocation is not the tax the lines sent carry: it is never frozen beside them.
    const sentMapping = Object.fromEntries(Object.entries(plan.frozenMapping).filter(([key]) => key !== "taxAllocation"));
    return plan.outcome === "CONFLICT" ? conflict(plan.reason, plan.problem, sentMapping)
      : conflict("TAX_CENTS", "the journal's tax moved after the document was sent; the lines sent carry other tax than it now gives", sentMapping);
  }
  // Only an untaxed earlier attempt of unknown outcome is left to explain a reply holding other tax than was sent.
  if (!sentHolds && explaining.length > 0) {
    return conflict("TAX_CENTS", "Xero holds other tax than the journal's tax sent, and an earlier attempt that sent no line tax may have raised the document; which of the two Xero answered with is unknown");
  }
  if (plan.outcome !== "COVERED") return plan;
  const billedOther = billedLinesConflict(sent, billed, { document: "document", expected: "sent" });
  return billedOther ? conflict(billedOther.reason, billedOther.problem) : plan;
}

/**
 * Which way a document moves the stay charge: an invoice BILLS what its events
 * charged, a credit note RETURNS what they reduced (ALP-753). A slice is always
 * covered as positive cents; the direction says which sign of movement counts.
 */
type StaySliceDirection = "BILLS" | "RETURNS";

const DIRECTION_WORDS: Record<StaySliceDirection, { sign: 1 | -1; document: string; verb: string; netted: string }> = {
  BILLS: { sign: 1, document: "invoice", verb: "bill", netted: "the invoice nets a settled review share's give-back against what the edit charges" },
  RETURNS: { sign: -1, document: "note", verb: "return", netted: "the note nets a settled review share's charge against what the edit returns" },
};

type StaySliceMatch =
  | {
    outcome: "MATCHED";
    event: SliceEvent;
    moved: Map<string, number>;
    coverage: SupplementaryInvoiceCoverage[];
    /** #5473: the journal tax the covered slices moved, in the document's direction (`coveredSliceDocument`). */
    stayTaxCents: number;
  }
  | { outcome: "CONFLICT"; reason: MemberMoneyExportConflictReason; problem: string };

/**
 * Match a document's stay lines to the stay slices its events moved (#4525,
 * Ledger M13): the anchor's own event and each itemised settled review share's
 * closure, one slice each, keyed by the event. A missing, reversed or ambiguous
 * event, a share that moves a fee, an event that moves other booking revenue,
 * lines that do not carry exactly the slices' movement, or a slice moving the
 * other way than the document are each a conflict, never partial coverage.
 * The one rule a supplementary invoice and an edit's credit note share.
 */
export function matchStaySlices(input: {
  bookingId: string;
  sliceEvent: SliceEvent | null | "AMBIGUOUS";
  shareEvents: ReadonlyArray<SliceEvent | null | "AMBIGUOUS">;
  /** What the document's stay lines carry, positive whichever way it moves money. */
  stayCents: number;
  direction: StaySliceDirection;
}): StaySliceMatch {
  const { bookingId, sliceEvent, stayCents } = input;
  const { sign, document, verb, netted } = DIRECTION_WORDS[input.direction];
  const conflict = (reason: MemberMoneyExportConflictReason, problem: string): StaySliceMatch => ({ outcome: "CONFLICT", reason, problem });

  if (sliceEvent === "AMBIGUOUS") return conflict("COMPONENT_UNUSABLE", `the review task closed more than once; which closure this ${verb}s is unknown`);
  if (!sliceEvent) return conflict("COMPONENT_UNUSABLE", `the journal holds no event for what this ${document} ${verb}s`);
  if (sliceEvent.reversed) return conflict("COMPONENT_UNUSABLE", `the journal reversed ${sliceEvent.eventKey}`);
  const shareSlices: SliceEvent[] = [];
  for (const share of input.shareEvents) {
    if (share === "AMBIGUOUS") return conflict("COMPONENT_UNUSABLE", `a settled review share's task closed more than once; which closure this ${verb}s is unknown`);
    if (!share) return conflict("COMPONENT_UNUSABLE", `the journal holds no closure for a settled review share this ${document} ${verb}s`);
    if (share.reversed) return conflict("COMPONENT_UNUSABLE", `the journal reversed ${share.eventKey}`);
    shareSlices.push(share);
  }

  // Each slice moves the stay charge and nothing else of booking revenue; together they are what the stay lines carry.
  const stayIdentity = bookingChargeIdentity(bookingId);
  const stayKey = componentKey("BOOKING_REVENUE", stayIdentity);
  const moved = liveComponentGross(sliceEvent.legs);
  const stayMovements: { event: SliceEvent; cents: number }[] = [];
  for (const event of [sliceEvent, ...shareSlices]) {
    const eventMoved = event === sliceEvent ? moved : liveComponentGross(event.legs);
    if (movedComponents(eventMoved, "BOOKING_REVENUE").some(([key]) => key !== stayKey)) return conflict("COMPONENT_UNUSABLE", `${event.eventKey} moves booking revenue other than the stay charge`);
    if (event !== sliceEvent && movedComponents(eventMoved, "FEE_REVENUE").length > 0) {
      return conflict("FEE_CENTS", `${event.eventKey} moves a fee this ${document} does not ${verb}`);
    }
    // In the document's own direction: a note's slice is the reduction, so its movement counts negated.
    stayMovements.push({ event, cents: sign * (eventMoved.get(stayKey) ?? 0) });
  }
  if (stayMovements.reduce((sum, { cents }) => sum + cents, 0) !== stayCents) {
    return conflict("STAY_CENTS", `the stay lines do not ${verb} what ${stayMovements.map(({ event }) => event.eventKey).join(" and ")} moved the stay charge by`);
  }
  if (stayMovements.some(({ cents }) => cents < 0)) return conflict("REDUCTION_NETTED", netted);

  const coverage: SupplementaryInvoiceCoverage[] = [];
  let stayTaxCents = 0;
  for (const { event, cents } of stayMovements) {
    if (cents === 0) continue;
    const slice = liveComponentSplit(event.legs, "BOOKING_REVENUE", stayIdentity);
    if (!slice || "problem" in slice) return conflict("COMPONENT_UNUSABLE", slice ? slice.problem : `${event.eventKey} posts no stay charge`);
    if (slice.bookingId !== bookingId) return conflict("COMPONENT_UNUSABLE", `the stay charge ${stayIdentity} names another booking`);
    coverage.push({ account: "BOOKING_REVENUE", chargeIdentity: stayIdentity, sliceKey: event.eventKey, coveredCents: cents, taxCode: slice.taxCode });
    // A return's event moved the tax down: negated, as its cents are.
    stayTaxCents += sign * slice.taxCents;
  }
  return { outcome: "MATCHED", event: sliceEvent, moved, coverage, stayTaxCents };
}

/** Plan the supplementary invoice the sender sends: its lines, and their coverage or conflict. */
export function planSupplementaryBookingInvoice(input: SupplementaryInvoicePlanInput): SupplementaryInvoicePlan {
  const { bookingId, anchor, lines, sliceEvent, postedLegs } = input;
  const { stayCents, feeCents } = splitStayAndFeeCents(lines);
  const conflict = (reason: MemberMoneyExportConflictReason, problem: string): SupplementaryInvoicePlan =>
    sliceDocumentConflict(input, reason, problem);

  if (stayCents < 0) return conflict("REDUCTION_NETTED", "the invoice nets a price reduction against a fee");
  const matched = matchStaySlices({
    bookingId,
    sliceEvent,
    shareEvents: anchor.kind === "MODIFICATION" ? input.shareEvents ?? [] : [],
    stayCents,
    direction: "BILLS",
  });
  if (matched.outcome === "CONFLICT") return conflict(matched.reason, matched.problem);
  const { coverage, moved } = matched;

  // A second ask bills a review's share, never a fee; an edit bills its own fee and no other.
  const ownFee = anchor.kind === "MODIFICATION" ? modificationChangeFeeKey(anchor.modificationId) : null;
  const feesMoved = movedComponents(moved, "FEE_REVENUE");
  if (feesMoved.some(([key]) => ownFee === null || key !== componentKey("FEE_REVENUE", ownFee))) {
    return conflict("FEE_CENTS", `${matched.event.eventKey} moves a fee this invoice does not bill`);
  }
  const feeMoved = feesMoved.reduce((sum, [, cents]) => sum + cents, 0);
  if (feeMoved !== feeCents) return conflict("FEE_CENTS", "the change-fee line does not bill the fee the edit posted");
  let feeTaxCents = 0;
  if (feeCents > 0 && ownFee !== null) {
    const fee = liveComponentSplit(postedLegs, "FEE_REVENUE", ownFee);
    if (!fee || "problem" in fee) return conflict("COMPONENT_UNUSABLE", fee ? fee.problem : `the journal holds no fee ${ownFee}`);
    if (fee.bookingId !== bookingId) return conflict("COMPONENT_UNUSABLE", `the fee ${ownFee} names another booking`);
    if (fee.grossCents !== feeCents) return conflict("FEE_CENTS", `the fee ${ownFee} no longer carries what the edit posted`);
    coverage.push({ account: "FEE_REVENUE", chargeIdentity: ownFee, coveredCents: feeCents, taxCode: fee.taxCode });
    feeTaxCents = fee.taxCents;
  }
  if (coverage.reduce((sum, c) => sum + c.coveredCents, 0) !== invoiceLineItemsTotalCents(lines)) {
    return conflict("STAY_CENTS", "the lines' total is not what the slice and fee carry");
  }
  return coveredSliceDocument(input, coverage, { stayTaxCents: matched.stayTaxCents, feeTaxCents });
}
