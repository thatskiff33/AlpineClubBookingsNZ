/**
 * The Stripe refunds a held card refund names (INV-PAY-145, INV-PAY-147, #5535).
 * One home (`INV-SSOT`) for the sentence that starts every hold's message, which
 * is all a held row stores of them (`lastError`), and for reading them back out
 * of it: officers must be told which refund to check in the email and on Stuck
 * States alike, not left to take another one for it. Pure.
 */

/** How that sentence starts, for one refund and for several. */
const TO_CHECK = { one: "Stripe refund to check: ", several: "Stripe refunds to check: " } as const;

export function refundsToCheckSentence(stripeRefundIds: readonly string[]): string {
  return `${stripeRefundIds.length === 1 ? TO_CHECK.one : TO_CHECK.several}${stripeRefundIds.join(", ")}.`;
}

/** #5535: what only the hold for the app's own refund says; its message carries it, and `heldOnAppRefund` reads it back. */
export const APP_REFUND_HOLD_REASON =
  "The app made a refund that may already have paid this debt, or may have been counted toward another one, and the app cannot tell which (INV-PAY-147, #5535).";

/** ALP-1129: what only the hold for a payment's debts taken together says (`refundsBeyondDebtsOn`); `heldOnRefundsBeyondDebts` reads it back. */
export const REFUNDS_BEYOND_DEBTS_HOLD_REASON =
  "Refunds already made on this payment come to more than the other debts they were for, so some or all of this debt may already be paid (INV-PAY-186).";

/**
 * ALP-1242: what only the hold for a hand-made refund nobody can explain says (`RefundsBeyondDebts.unexplained`): an officer says what it
 * was for, and that answer settles the row. `heldOnUnexplainedRefund` reads it back.
 */
export const UNEXPLAINED_REFUND_HOLD_REASON =
  "The app can't match a refund someone made by hand in Stripe to any card refund it owed, so this one waits for an officer to say what it was for (INV-PAY-186).";

/** How money and a refund's date read in a hold's words: the club's own, settled before the transaction that writes them. */
export interface HoldWords {
  money: (cents: number) => string;
  date: (at: Date) => string;
}

export interface UnexplainedRefund {
  stripeRefundId: string;
  amountCents: number;
  madeAt: Date;
}

/** Which refunds an officer is asked about, each with its amount and date. */
const askedAbout = (refunds: readonly UnexplainedRefund[], { money, date }: HoldWords): string =>
  refunds.map(({ stripeRefundId, amountCents, madeAt }) => `Stripe refund ${stripeRefundId} is ${money(amountCents)}, made on ${date(madeAt)}.`).join(" ");

/** `INV-SSOT`: what an officer does where a hand-made refund repaid a card refund that re-sends one Stripe failed: the app cannot record that. */
export const DO_NOT_PAY_RESENT_AGAIN = "do not pay that amount again: tell whoever looks after the site, who can say what is still owed";

const ANSWER_FIRST = "Do not pay the member another way before you answer. The app does not send a reminder.";

/**
 * Why the app cannot send all a held row would: `heldCents` is all its payment still holds, and it sends nothing that comes to more; `see-row`,
 * its own card payment has less left than it owes, or cannot be closed by bank, so what the row says after the answer is the way on.
 */
export type HoldShort = { heldCents: number } | "see-row";

/**
 * What that hold says after the refunds to check: which refund, what is waiting, and what each answer sends. `owedCents`: what the app would
 * send if nothing had been repaid. `short`: why the app may send less than that (`HoldShort`), or null. One refund answered already can be named beside those asked about. `resendsFailure`: the app cannot record
 * that they repaid a card refund that re-sends one Stripe failed, so it says who to ask, not what would be sent.
 */
export function unexplainedRefundHoldMessage(refunds: readonly UnexplainedRefund[], { owedCents, short, resendsFailure }: { owedCents: number; short: HoldShort | null; resendsFailure: boolean }, words: HoldWords): string {
  const held = short === null || short === "see-row" ? null : short.heldCents;
  const which = `${UNEXPLAINED_REFUND_HOLD_REASON} ${askedAbout(refunds, words)} The app has sent nothing of the ${words.money(owedCents)} this card refund is for`;
  // Stuck States lists no row that nothing can be sent or paid for.
  if (held === 0) return `${which}, and can't: this payment has nothing left to refund for it. So Stuck States does not list this card refund, and you can't answer for it there. Count what the member has had back, in Stripe and by bank transfer, then tell whoever looks after the site, who can close it. The app does not send a reminder.`;
  const left = Math.max(0, owedCents - refunds.reduce((sum, { amountCents }) => sum + amountCents, 0));
  const [goodwill, repaid, wait] = refunds.length === 1 ? ["If it was goodwill", "If it repaid this card refund", ""]
    : ["If they were all goodwill", "If they all repaid this card refund", " Nothing is sent until every one has an answer."];
  const sends = (cents: number, said: string) => {
    if (cents > 0 && short === "see-row") return "the app may not be able to send it: once you answer, do what this card refund says on Stuck States";
    if (held === null || cents <= held) return said;
    return `the app can't send the ${words.money(cents)}, because this payment has only ${words.money(held)} left to refund: after you answer, use Paid another way on Stuck States for what it still shows as owed`;
  };
  const outcome = resendsFailure ? `the app can't record that here, because this one re-sends a refund Stripe failed. If so, ${DO_NOT_PAY_RESENT_AGAIN}`
    : sends(left, `the app ${left > 0 ? `sends only the ${words.money(left)} left` : "sends nothing and closes it"}`);
  return `${which}, and the member may still be owed it. On Stuck States, use Record the Stripe refund to say what ${refunds.length === 1 ? "it was" : "each was"} for. ${goodwill}, ${sends(owedCents, `the app then sends ${words.money(owedCents)}`)}. ${repaid}, ${outcome}.${wait} ${ANSWER_FIRST}`;
}

/** What it adds to a hold for the payment's debts taken together, whose own advice stands: an answer alone may not settle that row. */
export const unexplainedRefundsToo = (refunds: readonly UnexplainedRefund[], owedCents: number, words: HoldWords): string =>
  ` ${UNEXPLAINED_REFUND_HOLD_REASON} ${askedAbout(refunds, words)} This card refund is for ${words.money(owedCents)}, and the member may still be owed some or all of it. Say what ${refunds.length === 1 ? "it was" : "each was"} for on Stuck States first, with Record the Stripe refund.`;

/** What both of those holds tell an officer to count before paying, and to do if money is still owed. */
export const COUNT_EVERYTHING_BEFORE_PAYING =
  "The app sent nothing and stopped automatic retries. Check the Stripe refunds named here and the booking before paying anything else. Count everything the member has had back, in Stripe and by bank transfer, including a transfer made for another refund on Stuck States. If money is still owed, use Paid another way in Stuck States; do not make a new Stripe dashboard refund.";

/** #5535: which of the refunds a hold names the app did not make; nothing where it made them all. */
const MADE_OUTSIDE_APP = " Made outside the app, not by it: ";
export const madeOutsideAppSentence = (stripeRefundIds: readonly string[]): string =>
  stripeRefundIds.length === 0 ? "" : `${MADE_OUTSIDE_APP}${stripeRefundIds.join(", ")}. If that could have paid more than one debt, record which one it paid on Stuck States.`;

/** The refunds listed straight after these words, up to the full stop. */
function idsListedAfter(words: string, text: string): string[] {
  const at = text.indexOf(words);
  const named = at < 0 ? null : /^([\w-]+(?:, [\w-]+)*)\./.exec(text.slice(at + words.length));
  return named ? named[1]!.split(", ") : [];
}

/** The same, only where the text begins with those words. */
const idsListedFirst = (words: string, text: string | null): string[] => (text?.startsWith(words) ? idsListedAfter(words, text) : []);

/**
 * Of the refunds a held row names, the ones an officer can say what they were for: a hold for the app's own refund, or for a payment's debts
 * taken together, says which it did not make, and so do the words any hold on a hand-made refund is given once another refund fails.
 */
export function handMadeRefundsToCheckIn(lastError: string | null): string[] {
  const named = refundsToCheckIn(lastError);
  if (!heldOnAppRefund(lastError) && !heldOnRefundsBeyondDebts(lastError) && !lastError?.includes(MADE_OUTSIDE_APP)) return named;
  const outside = idsListedAfter(MADE_OUTSIDE_APP, lastError!);
  return named.filter((id) => outside.includes(id));
}

/** #5535: what an officer does with a held row Stuck States cannot close as paid another way (`paidAnotherWayRefusal`). */
export const HELD_ROW_NO_BANK_CLOSE_ADVICE =
  "If Stuck States does not offer Paid another way on this row, waiting will not bring it back: work out what the member is still short, pay only that by bank transfer if it is anything, write what you paid in Comments on the member's record, and tell whoever looks after the site. If a transfer already made is not in Comments, write it there too, and do not pay it again. The row then stays on Stuck States until a later release can close it: do not pay it a second time because it is still listed.";

/** #4492: what a plan-less superseded refund (`isSizedOnLedger`) waits for once a refund on its charge has failed later. */
export const REFUSED_UNTIL_FAILED_REFUND_IS_BACK =
  "the app refuses Paid another way on this row until the failed refund has gone back to the card (#4492)";

/**
 * #3924 round 4 (M7): whether a refund's last failure looks like a timeout, a
 * network error, a Stripe server error, or Stripe saying the money is already
 * back - the failures where the refund may have gone through with its answer
 * lost. The panel then tells the treasurer to check the Stripe dashboard before
 * paying the member again. A hint only: it reads the worker's wording, and
 * decides nothing.
 *
 * #3924 round 5 (money F5, concurrency F3): a 5xx is matched only beside a
 * status word ("status 502", "statusCode: 503"), never any three digits
 * starting with 5 - "$500.00" is an amount, not a server error.
 *
 * #4101: Stripe refusing a reused idempotency key ("Keys for idempotent requests
 * can only be used with the same parameters...", `idempotency_error`) means an
 * earlier request under that key reached Stripe, and a refund replay's earlier
 * request is the refund itself. A guest-acceptance re-price refund's replay
 * died this way before #4101 although Stripe had made the refund.
 */
export function lastErrorSuggestsStripeMayHaveRefunded(lastError: string | null): boolean {
  if (!lastError) return false;
  return /time[- ]?out|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|network|connection (?:error|reset|closed|refused)|StripeConnectionError|StripeAPIError|status(?:Code)?\D{0,3}5\d\d\b|has already been refunded|greater than (?:the )?unrefunded amount|idempotent requests can only be used with the same parameters|idempotency_error/i.test(
    lastError,
  );
}

/** #5535: that warning, kept where a held row's words are rewritten. `lastErrorSuggestsStripeMayHaveRefunded` reads it back, so the card is still not tried again. */
export const STRIPE_MAY_HAVE_REFUNDED_BEFORE =
  "An earlier request to Stripe for this card refund timed out or lost its answer, so Stripe may have refunded it: check the Stripe dashboard first.";

/** Whether a row's last failure is the hold for the app's own refund. */
export function heldOnAppRefund(lastError: string | null): boolean {
  return lastError?.includes(APP_REFUND_HOLD_REASON) ?? false;
}

/** Whether it is the hold for a payment's debts taken together (`INV-PAY-186`). */
export function heldOnRefundsBeyondDebts(lastError: string | null): boolean {
  return lastError?.includes(REFUNDS_BEYOND_DEBTS_HOLD_REASON) ?? false;
}

/** Whether it waits for an officer to say what a hand-made refund was for (ALP-1242). */
export function heldOnUnexplainedRefund(lastError: string | null): boolean {
  return lastError?.includes(UNEXPLAINED_REFUND_HOLD_REASON) ?? false;
}

/** What a held row says once a refund it was held on has failed: a person may have settled it since, with nothing to show for it here. */
export const OFFICER_MAY_HAVE_PAID = "An officer may have paid it already, so it is not asked for again automatically.";

/** What an officer does with a row the app stopped only to ask about, where one of the refunds on the payment has failed: it is still sent, so paying it by bank first could pay it twice. */
export const STILL_SENT_AFTER_ASKING =
  "The app still sends this card refund once it knows what the Stripe refunds it names were for, so do not pay it another way. In Stuck States, use Record the Stripe refund, or Try the card again if there is none left to record. If you have already paid the member, do neither: write the payment in Comments on the member's record, and tell whoever looks after the site.";

/** The same, where the payment now holds less than the row would send, so the app cannot send it: the bank is the way left (`failedLaterRefusal`). */
export const PAID_ANOTHER_WAY_AFTER_ASKING =
  "The app can't send this card refund, because its payment now holds less than that. In Stuck States, first use Record the Stripe refund if there is one left to record. Then use Paid another way for what the row still shows as owed. If you have already paid the member, record that payment there and do not pay again. If the row says anything else, do what it says.";

/** What such a row says once nothing is left to ask: an officer may be paying it by bank from here, so the app never sends it, even where the payment has room again. */
export const TOLD_TO_PAY_BY_BANK = "An officer is to pay this card refund another way, because its payment held too little for the app to send it. The app does not send it now.";

/** Whether a row's words say so, whatever else they say since: the card is not tried again. */
export const saysPayByBank = (lastError: string | null): boolean => lastError?.includes(TOLD_TO_PAY_BY_BANK) ?? false;

/** Whether they do and nothing more: Paid another way then closes it (`failedLaterRefusal`). Not where another hold, or a request Stripe may have answered, says more. */
export const toldToPayByBank = (row: { status: string; lastError: string | null }): boolean =>
  saysPayByBank(row.lastError) && isUnsentHold(row);

const isUnsentHold = ({ status, lastError }: { status: string; lastError: string | null }): boolean =>
  status === "FAILED" && heldOnUnexplainedRefund(lastError) && !heldOnAppRefund(lastError) && !heldOnRefundsBeyondDebts(lastError) && !lastErrorSuggestsStripeMayHaveRefunded(lastError);

/**
 * Whether the app stopped only to ask about a hand-made refund: every other check had passed and it was about to send (`FAILED`: the runner
 * had the row, unlike one born dead). Once nothing is left to ask, it sends as it would have (owner, 27 Dec 2026, #5535). Not once the row's
 * words have sent an officer to pay it another way, as both other holds do, or say Stripe may have made it: nothing sends that one again. Read from those words, so whoever rewrites them keeps these (`heldAgainWords`, `whyHeldBefore`, `stillHeldLastError`); the audit entry of a release keeps the answer for an Undo.
 */
export const stoppedOnlyToAsk = (row: { status: string; lastError: string | null }): boolean =>
  isUnsentHold(row) && !row.lastError!.includes(OFFICER_MAY_HAVE_PAID) && !saysPayByBank(row.lastError);

/**
 * A hold's words where an officer's answer leaves the row held, with what the words before them said that still bears on sending it: a hold for
 * the app's own refund or for the debts taken together, each of which sent an officer to pay it, that an officer may have paid it, and that Stripe may have refunded it. `byHand`: the refunds an officer can still answer for.
 */
export function heldAgainWords(message: string, before: string | null, byHand: readonly string[]): string {
  const reasons = [APP_REFUND_HOLD_REASON, REFUNDS_BEYOND_DEBTS_HOLD_REASON].filter((reason) => before?.includes(reason) && !message.includes(reason));
  const heldBefore = reasons.length === 0 ? "" : `${reasons.map((reason) => ` Why it was held before: ${reason}`).join("")}${message.includes(MADE_OUTSIDE_APP) ? "" : madeOutsideAppSentence(byHand)}`;
  const paid = [OFFICER_MAY_HAVE_PAID, TOLD_TO_PAY_BY_BANK].filter((words) => before?.includes(words) && !message.includes(words)).map((words) => ` ${words}`).join("");
  return `${message}${heldBefore}${paid}${lastErrorSuggestsStripeMayHaveRefunded(before) ? ` ${STRIPE_MAY_HAVE_REFUNDED_BEFORE}` : ""}`;
}

/** The refunds such a row asks about, as its words name them; an answer or a failure since is the caller's to read. */
export const unexplainedRefundsIn = (lastError: string | null): string[] => (heldOnUnexplainedRefund(lastError) ? handMadeRefundsToCheckIn(lastError) : []);

/** Whether its own words tell an officer not to wait for the card: one of those holds, or one whose refund has failed since (#5535). */
export function saysWaitingWillNotHelp(lastError: string | null): boolean {
  return heldOnAppRefund(lastError) || heldOnRefundsBeyondDebts(lastError) || heldOnUnexplainedRefund(lastError) || (lastError?.includes(HELD_ROW_NO_BANK_CLOSE_ADVICE) ?? false);
}

/**
 * What `lastError` says once an officer closes a held row: the refunds it was held on, then how it was closed. What the officer
 * did not pay of it, those refunds paid, so they hold no later debt (`refundsBeyondDebtsOn`). `alsoPaidBy`: others that paid
 * some of it, though it was not held on them (`refundsBesideBankClose`).
 */
export function closedAfterHold(lastError: string | null, closedMarker: string, alsoPaidBy: readonly string[] = []): string {
  const named = [...new Set([...refundsToCheckIn(lastError), ...alsoPaidBy])];
  return named.length === 0 ? closedMarker : `${refundsToCheckSentence(named)} ${closedMarker}`;
}

/** How it was closed, without those refunds: what `closedAfterHold` was given. */
export function closedMarkerOf(lastError: string | null): string | null {
  const named = refundsToCheckIn(lastError);
  return named.length === 0 ? lastError : lastError!.slice(refundsToCheckSentence(named).length + 1);
}

/** A held row's words, naming this hand-made refund too, as one to ask about: its answer was undone, so the row waits for it again (`INV-PAY-190`). */
export function alsoHeldOn(lastError: string | null, stripeRefundId: string): string {
  const named = refundsToCheckIn(lastError);
  const text = named.includes(stripeRefundId) ? lastError! : `${refundsToCheckSentence([...named, stripeRefundId])} ${closedMarkerOf(lastError) ?? ""}`.trimEnd();
  if (handMadeRefundsToCheckIn(text).includes(stripeRefundId)) return text;
  const outside = idsListedAfter(MADE_OUTSIDE_APP, text);
  return outside.length === 0 ? `${text}${madeOutsideAppSentence([stripeRefundId])}` : text.replace(`${MADE_OUTSIDE_APP}${outside.join(", ")}`, `${MADE_OUTSIDE_APP}${[...outside, stripeRefundId].join(", ")}`);
}

/** How the words of a card refund an answer put back in the queue begin, for the list of those still waiting to be sent. */
export const RELEASED_BY_ANSWERS = "Released by an officer's answer about Stripe: ";

/** What a card refund an officer's answers put back in the queue says until the runner takes it (`INV-PAY-190`): which refunds they were about, for that list. An Undo reads the audit entry instead, which outlives a try (`releasedByAnswerAbout`). */
export const releasedByAnswersAbout = (stripeRefundIds: readonly string[]): string => `${RELEASED_BY_ANSWERS}${stripeRefundIds.join(", ")}.`;

/**
 * What a row waiting to be sent after an answer says once that answer is undone. `onlyAsked`: the app had stopped it only to ask, as the audit entry
 * of its release says, so it asks again as the same. A try that timed out may have reached Stripe: the words that say so stay.
 */
export const heldAgainAfterUndo = (before: string | null, stripeRefundId: string, onlyAsked: boolean): string =>
  alsoHeldOn(`The Stripe refund link was undone, so automatic retries stay stopped.${onlyAsked ? ` ${UNEXPLAINED_REFUND_HOLD_REASON}` : ""}${lastErrorSuggestsStripeMayHaveRefunded(before) ? ` ${STRIPE_MAY_HAVE_REFUNDED_BEFORE}` : ""}`, stripeRefundId);

/** Those refunds, or none where no answer released it. */
export function releasedByAnswersIn(lastError: string | null): string[] {
  return idsListedFirst(RELEASED_BY_ANSWERS, lastError);
}

/** The refunds a held row's last failure names, and so it still does once closed (`closedAfterHold`); none when it failed any other way, or an older release held it. */
export function refundsToCheckIn(lastError: string | null): string[] {
  return [...idsListedFirst(TO_CHECK.one, lastError), ...idsListedFirst(TO_CHECK.several, lastError)];
}
