import type { ClubFormat } from "@/lib/club-format";
import {
  EDIT_PRICE_CHANGED_CODE,
  editQuotedFiguresSchema,
  type EditQuotedFigures,
  type EditQuotedRefundRoute,
} from "@/lib/edit-quoted-figures";
import { editRefundDestinationPhrase } from "@/lib/edit-refund-route";
import { formatCents } from "@/lib/utils";

/**
 * #4924 (`INV-MOD-062`): the save's fresh figures from a 409
 * `EDIT_PRICE_CHANGED` body, or null when the body is any other refusal. A
 * refused linked-move acceptance (#5238) carries a fresh offer to answer
 * instead, read by `readLinkedMoveRefusal`.
 */
export function readEditPriceChangedFigures(data: unknown): EditQuotedFigures | null {
  if (!data || typeof data !== "object") return null;
  const record = data as { code?: unknown; figures?: unknown; linkedMove?: unknown };
  if (record.code !== EDIT_PRICE_CHANGED_CODE || record.linkedMove !== undefined) return null;
  const figures = editQuotedFiguresSchema.safeParse(record.figures);
  return figures.success ? figures.data : null;
}

function describeNetCharge(cents: number, format: ClubFormat): string {
  if (cents > 0) return `an extra charge of ${formatCents(cents, format)}`;
  if (cents < 0) return `a reduction of ${formatCents(-cents, format)}`;
  return "no extra charge or reduction";
}

/**
 * PR #5634 review: where the money now goes, when that moved and no amount did.
 * The member's own card or bank-transfer refund is worded by the one wording of
 * it (`editRefundDestinationPhrase`, `INV-SSOT-001`); the other routes have none.
 */
const REFUND_ROUTE_PHRASE: Record<EditQuotedRefundRoute, string> = {
  NONE: "nothing paid now comes back",
  CARD: `the refund now comes back ${editRefundDestinationPhrase("CARD")}`,
  BANK_TRANSFER: `the refund now comes back ${editRefundDestinationPhrase("BANK_TRANSFER")}`,
  HELD_FOR_DISPUTE: "a payment dispute now holds the money, so the treasurer returns it and no account credit is given",
  ORGANISER_CARD: "the money now goes back to the group organiser's card",
  ORGANISER_BANK_TRANSFER: "the money now goes back to the group organiser by bank transfer",
};

/**
 * #5516 (`INV-MOD-064`): what moved in how a reduction settles, when the price
 * did not: what is set against an unpaid ask, the refund and the account credit
 * offered for what is left (both named, as the member may have chosen either),
 * the applied credit given back, and (PR #5634 review) where the money goes.
 */
function describeSettlementChange(previewed: EditQuotedFigures, fresh: EditQuotedFigures, format: ClubFormat): string | null {
  const moved = (label: string, key: Exclude<keyof EditQuotedFigures, "quotedRefundRoute">) =>
    previewed[key] === fresh[key] ? null : `${label} of ${formatCents(previewed[key], format)} is now ${formatCents(fresh[key], format)}`;
  const changes = [
    moved("the amount set against what you still owe", "unpaidAskOffsetCents"),
    moved("the refund", "refundOfferCents"),
    moved("the account credit", "creditOfferCents"),
    moved("the credit returned to your balance", "appliedCreditGiveBackCents"),
    previewed.quotedRefundRoute === fresh.quotedRefundRoute ? null : REFUND_ROUTE_PHRASE[fresh.quotedRefundRoute],
  ].filter((change): change is string => change !== null);
  return changes.length > 0 ? changes.join(", and ") : null;
}

/**
 * The sentence the panel shows when the save refused because the price moved
 * since the preview: the figure the member approved and what it is now. The
 * amount owed or returned leads, because that is the money that moves; the
 * change fee and the new total are named only when the net is unchanged, and
 * (#5516) how a reduction comes back only when the price is unchanged.
 */
export function editPriceChangedMessage(
  previewed: EditQuotedFigures | null | undefined,
  fresh: EditQuotedFigures,
  format: ClubFormat,
): string {
  const lead = "The price changed since you previewed it";
  const tail = "Review the new figures and save again.";
  let change: string | null = null;
  if (previewed && previewed.netChargeCents !== fresh.netChargeCents) {
    change = `${describeNetCharge(previewed.netChargeCents, format)} is now ${describeNetCharge(fresh.netChargeCents, format)}`;
  } else if (previewed && previewed.changeFeeCents !== fresh.changeFeeCents) {
    change = `the change fee of ${formatCents(previewed.changeFeeCents, format)} is now ${formatCents(fresh.changeFeeCents, format)}`;
  } else if (previewed && previewed.newFinalPriceCents !== fresh.newFinalPriceCents) {
    change = `the new total of ${formatCents(previewed.newFinalPriceCents, format)} is now ${formatCents(fresh.newFinalPriceCents, format)}`;
  } else if (previewed) {
    const settlement = describeSettlementChange(previewed, fresh, format);
    if (settlement) return `What comes back changed since you previewed it: ${settlement}. ${tail}`;
  }
  return change ? `${lead}: ${change}. ${tail}` : `${lead}. ${tail}`;
}
