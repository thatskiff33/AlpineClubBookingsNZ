import type { ClubFormat } from "@/lib/club-format";
import {
  EDIT_PRICE_CHANGED_CODE,
  editQuotedFiguresSchema,
  type EditQuotedFigures,
} from "@/lib/edit-quoted-figures";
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
 * #5516: what moved in how a reduction settles, when the price did not: what is
 * set against an unpaid ask, and the refund or credit left after it.
 */
function describeSettlementChange(previewed: EditQuotedFigures, fresh: EditQuotedFigures, format: ClubFormat): string | null {
  const moved = (label: string, before: number, after: number) =>
    `${label} of ${formatCents(before, format)} is now ${formatCents(after, format)}`;
  if (previewed.unpaidAskOffsetCents !== fresh.unpaidAskOffsetCents) {
    return moved("the amount taken off what you still owe", previewed.unpaidAskOffsetCents, fresh.unpaidAskOffsetCents);
  }
  if (previewed.cardRefundAmountCents !== fresh.cardRefundAmountCents) {
    return moved("the refund", previewed.cardRefundAmountCents, fresh.cardRefundAmountCents);
  }
  if (previewed.accountCreditAmountCents !== fresh.accountCreditAmountCents) {
    return moved("the account credit", previewed.accountCreditAmountCents, fresh.accountCreditAmountCents);
  }
  return null;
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
    if (settlement) return `What you get back changed since you previewed it: ${settlement}. ${tail}`;
  }
  return change ? `${lead}: ${change}. ${tail}` : `${lead}. ${tail}`;
}
