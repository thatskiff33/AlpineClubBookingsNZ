/**
 * #5268: what Stuck States says about a dead card refund none of its buttons
 * can settle. One home (`INV-SSOT`), so the buttons, the row's hint, the held
 * row's note and the repair tool agree on where a developer is sent.
 *
 * Every sentence here that asks for a developer names a procedure of the
 * written, tested repair (`docs/MAINTENANCE.md`, the section named below; the
 * tool is `scripts/card-refund-dead-row-repair.ts`). A refusal that is only a
 * wrong button names the right one and asks for nobody. The census
 * (`card-refund-developer-census.test.ts`) fails on a card refund sentence
 * that asks for a developer and is not built here.
 */

/** The section of `docs/MAINTENANCE.md` holding the three procedures. */
export const DEAD_CARD_REFUND_REPAIR_SECTION = "Repair a card refund Stuck States cannot settle";

/** The command the procedures run. Dry run unless `--apply` is given. */
export const DEAD_CARD_REFUND_REPAIR_COMMAND = "pnpm run card-refund:dead-row-repair";

/**
 * A: a superseded payment's refund whose charge holds less than the row owes.
 * B: nothing owed on the payment and no Stripe refund matched to the row.
 * C: report only, for a row neither A nor B may write: an old whole-group
 *    refund that cannot be divided between its joiners (#5631), an unmatched refund on an organiser's card (#4361
 *    stage 3), and a superseded refund whose payment as a whole holds less
 *    than both the refund and its charge (#5656; the report goes to the owner).
 */
export type DeadCardRefundRepairProcedure = "A" | "B" | "C";

/** "procedure A of ... in docs/MAINTENANCE.md": the one way a procedure is named to a person. */
export function deadCardRefundRepairPointer(procedure: DeadCardRefundRepairProcedure): string {
  return `procedure ${procedure} of "${DEAD_CARD_REFUND_REPAIR_SECTION}" in docs/MAINTENANCE.md`;
}

const askDeveloper = (procedure: DeadCardRefundRepairProcedure) =>
  `Ask a developer to follow ${deadCardRefundRepairPointer(procedure)}.`;

/** "Paid another way" on a superseded payment's refund whose charge does not hold exactly what the row owes. */
export const SUPERSEDED_CHARGE_GAP_CLOSE_REFUSAL = `This superseded payment's refund no longer matches what its charge still holds, so it cannot be closed here. Part of it may already have gone back to the member, so check before paying. ${askDeveloper("A")}`;

/**
 * The same close where the payment as a whole reads as holding less than both
 * the row's own unsent amount and its charge (`supersededCloseShortfall`:
 * `payment-short`). Lowering the row to its charge (A) would not settle it,
 * and the figures do not say which of them is wrong, so the row is reported
 * (C) and settling it is #5656. Only what the figures show is said: the tests
 * reach the state only by setting the figures directly (an open hand-back
 * counted first, or a payment's refunded total read above its charges'
 * refunds), so no cause is named to the officer.
 */
export const SUPERSEDED_PAYMENT_GAP_CLOSE_REFUSAL = `This superseded payment's refund cannot be closed here: its payment as a whole reads as holding less than both this refund and its charge, and the figures do not say which is wrong. Do not pay it yet (issue #5656). ${askDeveloper("C")}`;

/** What "Try the card again" adds to its refusal where "Paid another way" cannot close the row either: the charge holds less than the row owes, or another state procedure A names. */
export const SUPERSEDED_CHARGE_GAP_HINT = `Paid another way cannot close it either, so ask a developer to follow ${deadCardRefundRepairPointer("A")}.`;

/** The same, where the payment as a whole holds less than both the row and its charge (`SUPERSEDED_PAYMENT_GAP_CLOSE_REFUSAL`). */
export const SUPERSEDED_PAYMENT_SHORT_HINT = `Paid another way cannot close it either, because its payment as a whole reads as holding less than both this refund and its charge (issue #5656). Ask a developer to follow ${deadCardRefundRepairPointer("C")}.`;

/** "Nothing left owed" where nothing is owed and no Stripe refund is matched to the row. */
export const NOTHING_OWED_NO_REFUND_MATCHED_REFUSAL = `No Stripe refund on this payment is matched to this card refund, so it cannot be closed here. ${askDeveloper("B")}`;

/**
 * #5535: an officer who finds the member has already had what a held row still reads as owing. A bank transfer nobody has
 * recorded comes first: left off the row, the next officer pays it again, so each cent of it is recorded once, shared between
 * the rows it paid. A part of it is noted at once and waits for the rest, so that one close covers both. For anything else "Paid another way" would record a payment nobody made, and procedure
 * B refuses a row that owes anything. The two are one text, so no message gives the second without the first.
 */
export const HELD_ROW_ALREADY_PAID_ADVICE =
  "If a bank transfer has already been made for this card refund and no card refund records that money yet, do not pay it again: record it with Paid another way. If one transfer paid more than one card refund, record on each only its own share. If it was for only part and they are still short, write it in Comments on the member's record now, pay the rest, then record both together. If it was for only part and they are not still short, record that part and choose that the club keeps the rest. Where Stuck States does not offer Paid another way, write it in Comments. Otherwise, if they have already had it all, including by money another card refund records, never use Paid another way: close it with Nothing left owed where Stuck States offers that, and otherwise leave it there";

/** The end of a held row's note: a refund that failed after a "Paid another way" close that paid back everything. */
export const HELD_ROW_NOTHING_LEFT_OWED_ADVICE = `If nothing is left owed, there is nothing to close there: ask a developer to follow ${deadCardRefundRepairPointer("B")}`;

/**
 * What an Exhausted recovery operations row says of a given-up card refund
 * that is not on "Card refunds Stripe gave up on". The list leaves out only a
 * refund with nothing owed and no Stripe refund matched (`listDeadCardRefunds`).
 */
export const EXHAUSTED_CARD_REFUND_NOT_LISTED_HINT = `Nothing is left owed on it, so no button closes it: ask a developer to follow ${deadCardRefundRepairPointer("B")}.`;

/**
 * The row's booking is not its payment's booking. No writer of either makes
 * that (`card-refund-other-booking-census.test.ts`), so the guard is kept and
 * the row is only reported.
 */
export const DEAD_CARD_REFUND_OTHER_BOOKING_REFUSAL = `This card refund is recorded against a different booking from its payment, which should not happen, so nothing was changed. ${askDeveloper("C")}`;

/** A single-booking button asked to settle a row it never shows: a stale screen or a direct request. Nobody's repair. */
export const DEAD_CARD_REFUND_WRONG_BUTTON_REFUSAL =
  "This card refund is not settled with this button. Refresh the list and use the buttons shown on its row.";

/** A single-booking button asked to settle a refund out of the group organiser's card: its own row's buttons do. */
export const ORGANISER_CARD_REFUND_WRONG_BUTTON_REFUSAL =
  "This refund comes out of the group organiser's card payment. Refresh the list and use Try the card again or Paid another way on its own row.";

/** A group refund whose recorded card payment is not the organiser's one. Reported, never written. */
export const GROUP_CARD_REFUND_NOT_THIS_INTENT_REFUSAL = `This refund does not match the group organiser's card payment, so it cannot be settled here. Nothing was written. ${askDeveloper("C")}`;

/**
 * #5631: an old whole-group bank close whose saved split no longer fits its
 * bookings is divided between the joiners by their current booking value
 * (owner decision, 30 Nov 2026; `INV-PAY-197`). This is what the
 * close says where that cannot be done: no joiner left to take it, a share
 * above what a joiner's payment still holds, or a refund already on a joiner's
 * ledger. Procedure C's report names which.
 */
export const GROUP_CARD_REFUND_LEGACY_PLAN_MISMATCH = `This old whole-group refund's saved split no longer matches its cancelled bookings, and it cannot be divided between them by what each is worth now, so a bank payment cannot be recorded from here. Nothing was written. ${askDeveloper("C")}`;

/**
 * A live refund of this row's amount with no joiner key. It cannot be told
 * apart from this refund. Do not point the officer at the other button.
 * Matching a Stripe dashboard refund to a refund here is #4361 stage 3's; until
 * it ships, procedure C reports what Stripe holds and writes nothing.
 */
export const GROUP_CARD_REFUND_UNKEYED_SAME_AMOUNT = `Stripe holds a refund for this amount on the organiser's card that cannot be told apart from this refund, so nothing was written. ${askDeveloper("C")}`;

/** A live refund on the old whole-group intent that is not the frozen plan's one refund. #4361 stage 3's too. */
export const GROUP_CARD_REFUND_LEGACY_OTHER_LIVE = `Stripe holds another refund on the organiser's card, so this old whole-group refund cannot be settled from here. Nothing was written. ${askDeveloper("C")}`;

/**
 * What `lastError` says on a row "Nothing left owed" closed (`closeCardRefundNothingLeftOwed`), for a person reading it.
 * This one and procedure B's below are also matched, whole, by the refund appeal reading (`backingOfCardRefundRows`,
 * ALP-1200): both doors send nothing, so such a row counts only for the refunds behind it. Rows already closed keep the
 * words they were written with, so changing either sentence would stop those rows being recognised.
 */
export const NOTHING_LEFT_OWED_MARKER = "Closed by the treasurer: nothing left owed, a later Stripe refund covers it (#4368)";

/** What `lastError` says on a row procedure B closed. Matched whole too, as above. */
export const DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER =
  "Closed by a developer's repair: nothing left owed on this payment and Stripe agrees with the app (#5268)";
