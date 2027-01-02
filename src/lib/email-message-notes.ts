/**
 * #2268 - composers for the OPTIONAL and outcome-dependent lines of the
 * admin-editable plain-text email bodies.
 *
 * The editable bodies are rendered by a flat regex substitution
 * (`renderTemplateString`) with no conditional syntax whatsoever, so a body
 * that writes `Admin note: {{adminNote}}` prints a dangling `Admin note:` on
 * every send where the value is absent, and a body that states one branch of an
 * either/or states it even when the other branch is true. Authors used to paper
 * over both with `[only when ...]` guidance, which simply printed itself into
 * member inboxes.
 *
 * These helpers are the single source of truth for that copy: the hand-built
 * HTML templates and the flat `{{...Note}}` tokens the senders supply are built
 * from the same function, so the two paths cannot drift apart.
 *
 * This module deliberately imports only pure copy modules (no imports of their
 * own) - the email template layer, the senders and the template registry all
 * depend on it.
 */
import { CARD_REFUND_SHORTFALL_ALERT_BODY, CARD_REFUND_SHORTFALL_ALERT_LEAD } from "@/lib/cancel-card-refund-shortfall-copy";
import { JOINER_CANCEL_ORGANISER_ALERT_BODY, JOINER_CANCEL_ORGANISER_ALERT_LEAD } from "@/lib/joiner-cancel-organiser-alert-copy";
import { HAND_BACK_DISMISS_GUIDANCE } from "@/lib/manual-refund-task-copy";

/**
 * #2268 — compose an OPTIONAL line of an admin-editable plain-text email body.
 *
 * The editable bodies are rendered by a flat regex substitution
 * (`renderTemplateString`) with no conditional syntax whatsoever, so a body that
 * writes `Admin note: {{adminNote}}` prints a dangling `Admin note:` on every
 * send where the value is absent. Authors used to paper over that with
 * `[only when adminNote exists]` guidance, which simply printed itself.
 *
 * The fix is the `{{provisionalGuestsNote}}` / `{{promoSummary}}` pattern: the
 * SENDER composes the whole line (or nothing at all) and the default body
 * carries only the token. The composed value brings its own trailing blank
 * line, so a default body writes `{{adminNoteLine}}Next paragraph` and renders
 * a clean paragraph when there is a value and nothing whatsoever when there is
 * not.
 *
 * `label` may be null for a value that is already a full sentence.
 * Values are unescaped plain text; HTML paths escape at their own edge.
 */
export function composeOptionalEmailLine(
  label: string | null,
  value: string | null | undefined,
  options?: { trailing?: string },
): string {
  const text = (value ?? "").trim();
  if (!text) return "";
  return `${label ? `${label}: ${text}` : text}${options?.trailing ?? "\n\n"}`;
}

/**
 * #5501 — the issue-report alert's "Page title: …" line, or nothing when the
 * member's browser sent no title. The sender and the editor preview both call
 * it, so the preview shows the line a real alert carries.
 */
export function issueReportPageTitleLine(pageTitle: string | null | undefined): string {
  return composeOptionalEmailLine("Page title", pageTitle, { trailing: "\n" });
}

/**
 * #2268 — one line of a chore list for a flat email body: `Name: description`,
 * or just `Name` when the chore carries no description, so the line can never
 * trail off after a colon. Each line brings its own newline.
 */
export function composeChoreLine(
  name: string,
  description?: string | null,
): string {
  const text = (description ?? "").trim();
  return text ? `${name}: ${text}\n` : `${name}\n`;
}

/**
 * #2268 — the one paragraph of the duplicate-capture alert that changes with
 * the outcome, shared by the hand-built HTML below and the `{{refundOutcomeNote}}`
 * token the admin-editable body renders. The flat body used to state the
 * success wording unconditionally and park the failure wording in an
 * `[only when …]` annotation, so an admin who saved that default was told a
 * duplicate charge had been refunded even when the refund had failed.
 */
export function duplicateCaptureRefundOutcomeParagraph(
  refundFailed: boolean,
): string {
  return refundFailed
    ? "A second, distinct card capture arrived on a booking that was already paid and settled by another capture. The system tried to refund the duplicate charge automatically, but the refund could not complete inline. A durable recovery operation is queued and the payment recovery cron will retry it with backoff — watch the recovery queue and confirm the refund lands. The booking's own settlement is untouched."
    : "A second, distinct card capture arrived on a booking that was already paid and settled by another capture. The duplicate charge was automatically refunded in full, so the member has not been double-charged and no action is needed unless the member reports otherwise. The booking's own settlement is untouched.";
}

/**
 * #2761 — which of the two populations an automatically refunded late capture
 * belonged to, as the two words the subject and the body both need.
 *
 * Composed rather than conditional for the usual reason: the admin-editable
 * render path has no conditional syntax, so the sender supplies whole values.
 * Kept to a bare adjective phrase so it reads correctly in both places it is
 * used — "booking already deleted" in the subject, and after "Booking status when
 * the payment arrived:" in the body.
 */
export function lateCaptureAutoRefundBookingStateLabel(
  bookingDeleted: boolean,
): string {
  return bookingDeleted ? "already deleted" : "already cancelled";
}

/**
 * #2761 — the follow-up sentence that differs between the two populations,
 * shared by the hand-built HTML and the `{{refundOutcomeNote}}` token the
 * admin-editable body renders.
 *
 * The two need genuinely different follow-up, which is why the owner asked for
 * wording covering both. A DELETED booking is the interesting case: if deleting
 * it was the mistake rather than the payment, the refund has already gone and the
 * booking has to be remade and charged again. A booking that is merely cancelled
 * is normal operation — the refund is the expected outcome and there is usually
 * nothing to do — and saying so is what lets an operator dismiss the mail at a
 * glance instead of opening an investigation.
 */
export function lateCaptureAutoRefundOutcomeParagraph(
  bookingDeleted: boolean,
): string {
  return bookingDeleted
    ? "The booking had already been DELETED when the payment arrived. Worth one check: if deleting the booking was the mistake rather than the payment, the refund has already gone out — the booking has to be made again and the member charged again."
    : "The booking had already been CANCELLED but is still on file. This is normally the expected outcome of cancelling a booking somebody was part-way through paying for, so there is usually nothing to do. If the cancellation was itself the mistake, the refund has already gone out — the booking has to be made again and the member charged again.";
}

/**
 * #2773 — WHICH payment was captured late, as the noun phrase every piece of
 * late-capture copy needs mid-sentence.
 *
 * The two late-capture handlers were sending the same words about different
 * things. `handleCancelledBookingAdditionalPaymentSucceeded` handles a payment for
 * a *change* to a booking; `handleCancelledBookingPaymentSucceeded` handles the
 * booking's OWN payment. #2761's copy hard-coded "a booking-change payment", so
 * routing the second handler through the same alert unchanged would have sent an
 * operator a mail that misdescribed the event — the exact defect #2761 was filed
 * about, arriving through the back door.
 *
 * A bare noun phrase, so it reads correctly wherever it is dropped in: "A
 * booking-change payment was captured…", "the member paid for a booking change".
 */
export function lateCapturePaymentLabel(
  captureKind: "modification" | "primary",
): string {
  return captureKind === "primary"
    ? "the booking's own payment"
    : "a booking-change payment";
}

/**
 * #2773 — the lead paragraph of a late-capture notice, which says what the money
 * was for and what happened to the paperwork behind it.
 *
 * THE XERO SENTENCE IS WHY THIS IS COMPOSED RATHER THAN ONE FIXED STRING. The
 * booking-change path leaves a *supplementary* invoice operation unreleased (the
 * change was voided by the cancellation, so releasing it would post a paid invoice
 * for a refunded charge). The primary path has no supplementary invoice at all —
 * it credit-notes the booking's own invoice when one exists. #2761's copy asserted
 * the first unconditionally, so on the primary path it would have told an operator
 * something untrue about the club's accounting.
 *
 * Shared by the hand-built HTML and the `{{lateCaptureLeadNote}}` token the
 * admin-editable body renders (#2268 convention): one source, so an admin's saved
 * default cannot describe a different capture from the mail.
 */
export function lateCaptureAutoRefundLeadParagraph(
  captureKind: "modification" | "primary",
): string {
  return captureKind === "primary"
    ? "Nothing failed and no money is missing. The member's payment for the booking itself landed while the booking was on its way out, so the charge was returned to them as soon as Stripe told us about it. No new Xero invoice was created for it; if the booking already had one, a credit note is queued against it."
    : "Nothing failed and no money is missing. The member paid for a booking change while the booking was on its way out, so the charge was returned to them as soon as Stripe told us about it. The supplementary Xero invoice for the change was not released.";
}

/**
 * #2774 — WHICH WAY THE MONEY WENT, as the short phrase the SUBJECT LINE needs.
 *
 * WHY A SUBJECT TOKEN AND NOT A FIXED DEFAULT SUBJECT (review finding). The body is
 * protected from stating the wrong direction by the required `{{handBackConflictNote}}`
 * token — but `prepareEmailMessage` lets a stored override replace the sender's
 * computed SUBJECT unconditionally. A template shipped with one direction hard-coded
 * into `defaultSubject` therefore fails the moment any admin saves the Email
 * Messages form — even untouched, because the editor pre-populates it with the
 * shipped default — and from then on every suspected DOUBLE payment arrives titled
 * "Automatic refund withheld", asserting that no money left the club. On the one
 * mail this path adds specifically to say money may have gone twice, the subject is
 * the triage surface: an operator who files by subject files a double payment as
 * "nothing to do".
 *
 * The fix is the `{{bookingStateLabel}}` precedent from #2761 applied to this
 * template: the direction rides in the subject as a composed token, so an override
 * keeps the distinction BY CONSTRUCTION rather than by an admin's care. This is the
 * single source for both the sender's own subject and the shipped default, so the
 * two cannot drift.
 *
 * AND THE TOKEN IS REQUIRED IN THE SUBJECT, which nothing in this tree could ask for
 * until #2774. `REQUIRED_TEMPLATE_TOKENS` is body-only by design, so the shipped
 * default alone would have covered the admin who saves the form untouched and left
 * the admin who rewrites the subject in their own words free to pin every future
 * send to one direction. `REQUIRED_SUBJECT_TEMPLATE_TOKENS` in
 * `email-message-registry.ts` closes that, and the save is refused with the reason
 * spelled out rather than the mail going wrong months later.
 *
 * No trailing punctuation and no member name: the sender appends ": <member>", and
 * the default subject is `{{handBackConflictLabel}}: {{memberName}}`.
 */
export function lateCaptureHandBackConflictSubjectLabel(
  refundSent: boolean,
): string {
  return refundSent
    ? "Payment may have been refunded TWICE — reconcile"
    : "Automatic refund withheld — already paid back by hand";
}

/**
 * #2774 — the paragraph that says which way the money went when a late capture
 * collided with a hand-back an operator had already made.
 *
 * ONE TEMPLATE, TWO DIRECTIONS, AND THE DIRECTION IS THE WHOLE MESSAGE. Both arms
 * report the same situation — an operator resolved this capture's hand-back task
 * as "paid back by hand", which writes a refund allocation in the ledger — and
 * differ only in whether Stripe's refund also went out:
 *
 * - `refundSent: false` — the fence caught it first, so the club has paid the
 *   member ONCE, by hand, and this system deliberately did not send a second
 *   refund. The capture is still sitting at Stripe.
 * - `refundSent: true` — the operator's completion landed inside the webhook's own
 *   Stripe round trip, so the fence read the task as unresolved. The member has
 *   very likely been paid TWICE.
 *
 * Sharing one paragraph source between the hand-built HTML and the
 * `{{handBackConflictNote}}` token is the #2268 rule: the flat admin-editable body
 * has no conditional syntax, so a body that stated one direction would tell an
 * operator the opposite of what happened on the other.
 */
export function lateCaptureHandBackConflictOutcomeParagraph(
  refundSent: boolean,
): string {
  return refundSent
    ? "The money may have gone back TWICE. An operator marked the hand-back task for this capture as paid back by hand at almost exactly the moment Stripe's automatic refund was being made, so the check that would have withheld the automatic refund could not see their work yet. Assume the member has been paid twice until you have confirmed otherwise: compare the refund on the Stripe payment against the hand-back the operator recorded, and recover the difference if there is one."
    : "The money has NOT been sent back a second time, and that is deliberate. An operator had already marked the hand-back task for this capture as paid back by hand, which records a refund in the club's ledger, so sending Stripe's automatic refund on top of it would have paid the member twice. The automatic refund was withheld instead. Check that the hand-back really happened and covers the whole amount — if it did not, the capture is still sitting at Stripe and has to be refunded from there.";
}

/** #3643: why the hold-expiry job is telling the treasurer about a hold. */
export type InternetBankingHoldKeptReason =
  | "part-paid"
  | "part-paid-manual"
  | "paid-in-full"
  | "unreadable"
  | "released-unreadable"
  | "cancelled-payment-recorded";

/**
 * #3643 (`INV-PAY-107`) — the paragraph that says what the hold-expiry job did
 * with an expired hold it could not simply release, shared by the hand-built
 * HTML and the `{{holdKeptNote}}` token (the #2268 rule: one editable body,
 * six situations that need different instructions). `part-paid` is for a
 * member's booking whose payment Xero sizes exactly — the only case the app's
 * cancel can credit; `part-paid-manual` covers an organisation's booking and a
 * payment Xero could not size (#3643 delta D5).
 */
export function internetBankingHoldKeptParagraph(
  reason: InternetBankingHoldKeptReason,
): string {
  if (reason === "part-paid") {
    return "This booking's internet banking hold reached its deadline, but Xero shows part of its invoice already paid, so the booking was NOT cancelled and its beds are still held. Nothing has been refunded or credited. Either wait for the member to pay the rest — the booking is marked paid once Xero shows the invoice fully paid — or cancel the booking in the app: the cancellation records the part payment as money received, applies the club's cancellation policy to it and returns the refundable share as account credit, and clears only what the invoice still owes.";
  }
  if (reason === "part-paid-manual") {
    return "This booking's internet banking hold reached its deadline, but Xero shows money paid against its invoice, so the booking was NOT cancelled and its beds are still held. Nothing has been refunded or credited. The app cannot hand this payment back as account credit — the booking belongs to an organisation, or Xero could not give the amount exactly. Either wait for the rest to be paid, or have an officer cancel the booking in the app: it is then cancelled as unpaid, with no refund, no credit and the invoice left open, and you settle the payment and clear the rest of the invoice by hand in Xero. The Xero repair tool lists the booking for review.";
  }
  if (reason === "cancelled-payment-recorded") {
    return "This internet banking booking has been cancelled, but Xero shows money paid against its invoice that the app could not hand back as account credit — the booking belongs to an organisation, or Xero could not give the amount exactly. It was cancelled as unpaid: no refund or credit was given and the invoice was left open. Settle the payment (refund, credit or keep it) and clear the rest of the invoice by hand in Xero; the Xero repair tool lists the booking for review.";
  }
  if (reason === "paid-in-full") {
    return "This booking's internet banking hold reached its deadline, and Xero shows its invoice paid in full, but the payment has not reached the app from the Xero sync yet. The booking was NOT cancelled and its beds are still held. The next Xero sync should mark it paid; if it is still unpaid in the app after a day, check the Xero sync.";
  }
  if (reason === "unreadable") {
    return "This booking's internet banking hold reached its deadline, but its invoice could not be read from Xero (Xero may be disconnected, or the invoice may no longer exist there), so nobody can tell whether the member has paid anything. The booking was NOT cancelled and its beds are still held. The job tries again on every run and releases the hold itself once Xero shows the invoice unpaid. If it still cannot be read seven days after the hold deadline, the hold is released and you will get one more email; if the check-in date comes first, it is left for you to reconcile.";
  }
  return "This booking's invoice still could not be read from Xero seven days after its hold deadline, so its internet banking hold has now been released: the booking is cancelled, its beds are free, and the member has been emailed. The credit note that clears the invoice is only created once Xero can be read and shows the invoice still owes it; if the member had paid anything, the note is refused and appears in the Xero repair tool for review. Check the invoice in Xero.";
}

/**
 * #4042 (`INV-PAY-124`) — which hand-back the "Manual refund needed" alert is
 * about: the cash cancel's (#2262), whose ledger records the refund when it is
 * paid back, or an organiser's Internet Banking group cancel, whose joiners'
 * refunds the ledger already holds. These feed the sender's subject, the text
 * body's `{{handBack…}}` tokens, the group arm of the HTML and both arms' amount
 * label. The cash HTML keeps its own pinned literal blocks; the cash note is
 * those same blocks, so its text default still says what its HTML says.
 * #4097 (`INV-PAY-129`): a card cancel whose card refund plan carried less
 * than the refund due, whose remainder the club pays by bank transfer.
 */
export type ManualRefundTaskAlertSituation = "cash-cancellation" | "group-organiser-internet-banking" | "card-refund-shortfall" | "joiner-cancel-organiser" | "disputed-card-cancellation" | "organisation-cancellation"; // #3949: a joiner's own cancel; #4911: a disputed card payment's; ALP-1161: an organisation's bank transfer

/** Each situation's subject phrase, text heading, amount row label and recipient row label: the cash ones exactly as they always read. */
const ALERT_WORDS: Record<ManualRefundTaskAlertSituation, { label: string; heading: string; amountLabel: string; recipientLabel: string }> = {
  "cash-cancellation": { label: "cash booking cancelled", heading: "Manual Refund Needed - Cash Booking Cancelled", amountLabel: "Amount to refund", recipientLabel: "Member" },
  "group-organiser-internet-banking": { label: "Internet Banking group cancelled", heading: "Manual Refund Needed - Internet Banking Group Cancelled", amountLabel: "Owed when this alert was sent", recipientLabel: "Organiser" },
  "card-refund-shortfall": { label: "card refund short on a cancelled booking", heading: "Manual Refund Needed - Card Refund Short on a Cancelled Booking", amountLabel: "Amount the card refund could not carry", recipientLabel: "Member" },
  "joiner-cancel-organiser": { label: "group joiner cancelled, refund to the organiser", heading: "Manual Refund Needed - Group Joiner Cancelled, Refund to the Organiser", amountLabel: "Amount to refund to the organiser", recipientLabel: "Organiser" },
  "disputed-card-cancellation": { label: "disputed card booking cancelled", heading: "Manual Refund Needed - Disputed Card Booking Cancelled", amountLabel: "Refund due under the policy", recipientLabel: "Member" },
  "organisation-cancellation": { label: "organisation booking cancelled", heading: "Manual Refund Needed - Organisation Booking Cancelled", amountLabel: "Amount to refund", recipientLabel: "Organisation" },
};

/** The subject phrase (`{{handBackLabel}}`). */
export const manualRefundTaskAlertLabel = (situation: ManualRefundTaskAlertSituation): string => ALERT_WORDS[situation].label;
/** The text body's heading (`{{handBackHeading}}`). */
export const manualRefundTaskAlertHeading = (situation: ManualRefundTaskAlertSituation): string => ALERT_WORDS[situation].heading;
/** The amount row's label, in the HTML and the text body (`{{handBackAmountLabel}}`). */
export const manualRefundTaskAlertAmountLabel = (situation: ManualRefundTaskAlertSituation): string => ALERT_WORDS[situation].amountLabel;
/** Whom the money goes back to, as the text body's row label (`{{handBackRecipientLabel}}`). */
export const manualRefundTaskAlertRecipientLabel = (situation: ManualRefundTaskAlertSituation): string => ALERT_WORDS[situation].recipientLabel;

/** The group alert's first sentence: the HTML's warning box, and the note's lead. */
export const GROUP_HAND_BACK_ALERT_LEAD =
  "A group booking its organiser paid for by Internet Banking has been cancelled by the organiser, and the club has to repay the organiser by bank transfer - nothing has been refunded automatically.";

/** The group alert's paragraph after its lead, shared by the HTML and the note. */
export const GROUP_HAND_BACK_ALERT_BODY =
  "Each joiner's refund has been recorded in the app's ledger as made, but no money has moved. The hand-back task on the payments board holds the total owed: it grows as each joiner's place is cancelled, and its reason lists each joiner's share. Pay the organiser the total the task shows, then mark it paid back - that records only that the money went, because the refunds are already in the ledger. It cannot be dismissed: if the club decides not to repay the organiser, take it to the treasurer.";

/** #4911, #4516 (owner decision, 15 Nov 2026): a disputed card payment's cancel, the HTML's warning box and the note's lead. */
export const DISPUTED_CANCELLATION_ALERT_LEAD =
  "A booking whose card payment the cardholder is disputing has been cancelled. No card refund or account credit was issued - the refund is with the treasurer.";

/** Its paragraph after the lead, shared by the HTML and the note: when to pay it, and when it may be dismissed. */
export const DISPUTED_CANCELLATION_ALERT_BODY =
  "While the dispute is open, or if the club wins it, the club may still owe this refund: once the dispute is decided for the club, pay it by bank transfer and mark the task paid back. If the dispute is lost for at least the refund due, the cardholder already has the money back through their bank: dismiss the task with a note. It cannot be dismissed before then; if the dispute was lost for less, reduce the task by the lost amount and pay the rest.";

/** ALP-1161: an organisation's own booking paid by bank transfer, cancelled: the HTML's warning box and the note's lead. */
export const ORGANISATION_CANCELLATION_ALERT_LEAD =
  "A booking owned by an organisation, and paid by bank transfer or marked paid by hand, has been cancelled. The club has to repay the organisation by bank transfer - nothing has been refunded automatically.";

/** Its paragraph after the lead, shared by the HTML and the note. */
export const ORGANISATION_CANCELLATION_ALERT_BODY =
  `The refund was worked out under the club's cancellation policy, and an organisation has no member account to hold it as credit. Pay the organisation by bank transfer, then mark the task paid back on the payments board: that records the refund in the ledger and, if the booking was invoiced, queues its Xero credit note. ${HAND_BACK_DISMISS_GUIDANCE}`;

/**
 * The cash situation's next step, shared by the HTML and the note. #5355 (owner decisions, 14 and 15 Nov 2026): the
 * task is a bank or cash hand-back whose Dismiss asks why, in the words every such alert uses (`INV-SSOT`).
 */
export const CASH_HAND_BACK_ALERT_NEXT_STEP =
  `Pay the member back, then mark the task complete on the payments board so the ledger records the refund. ${HAND_BACK_DISMISS_GUIDANCE}`;

/** A non-cash situation's lead and paragraph: the HTML's warning box and paragraph, and the note's (#4042, #4097, #3949). */
export const manualRefundTaskAlertLeadAndBody = (situation: ManualRefundTaskAlertSituation): readonly [string, string] | null =>
  situation === "group-organiser-internet-banking" ? [GROUP_HAND_BACK_ALERT_LEAD, GROUP_HAND_BACK_ALERT_BODY] : situation === "card-refund-shortfall" ? [CARD_REFUND_SHORTFALL_ALERT_LEAD, CARD_REFUND_SHORTFALL_ALERT_BODY] : situation === "joiner-cancel-organiser" ? [JOINER_CANCEL_ORGANISER_ALERT_LEAD, JOINER_CANCEL_ORGANISER_ALERT_BODY] : situation === "disputed-card-cancellation" ? [DISPUTED_CANCELLATION_ALERT_LEAD, DISPUTED_CANCELLATION_ALERT_BODY] : situation === "organisation-cancellation" ? [ORGANISATION_CANCELLATION_ALERT_LEAD, ORGANISATION_CANCELLATION_ALERT_BODY] : null;

/** The text body's explaining paragraphs (`{{handBackNote}}`). */
export function manualRefundTaskAlertNote(situation: ManualRefundTaskAlertSituation): string {
  return manualRefundTaskAlertLeadAndBody(situation)?.join("\n\n") ?? [
    "A booking settled in cash (or by an off-Xero bank transfer) has been cancelled. The refund has to be paid back by hand - nothing was refunded automatically.",
    "The member's cancellation refund has been worked out under the club's normal policy, but there is no card charge to reverse and no Xero invoice to credit, so the system has raised a hand-back task instead of pretending money moved. The member has been told the club will arrange the refund.",
    CASH_HAND_BACK_ALERT_NEXT_STEP,
  ].join("\n\n");
}

/**
 * #3638 — the paragraph that says what happened when Xero reported an Internet
 * Banking invoice paid on a booking that also carries a captured card payment.
 *
 * Three arms, because the card money did three different things and the
 * treasurer does something different for each: on a live booking it settled
 * the booking (the price may have been paid twice); on a cancelled booking the
 * cancellation settled it under the club's policy; or (#1765) it had been
 * refunded before the booking moved to Internet Banking, and the booking was
 * cancelled before this bank payment arrived, so nothing was paid twice but
 * the bank money has nowhere to go. Shared between the hand-built HTML and the
 * `{{secondInstrumentConflictNote}}` token (#2268): the flat editable body has
 * no conditional syntax.
 */
export function secondInstrumentConflictOutcomeParagraph(
  conflictKind: "settled" | "cancelledAfterCard" | "cancelledAfterRefund",
): string {
  switch (conflictKind) {
    case "cancelledAfterCard":
      return "This booking was paid by card and later cancelled, and Xero now reports its Internet Banking invoice paid as well. The cancellation already settled the card payment under the club's policy; the bank payment has been recorded against the booking, and nothing was credited or refunded for it automatically. Check in Xero whether it is separate money from the member, then return it or hold it as their account credit.";
    case "cancelledAfterRefund":
      return "This booking's earlier card payment was refunded before it moved to Internet Banking, and the booking was then cancelled. Xero now reports its Internet Banking invoice paid, so this bank payment arrived after the cancellation. Nothing was paid twice, but the bank payment has been recorded against the cancelled booking and nothing was credited or refunded for it automatically. Check in Xero that it is the member's money, then return it or hold it as their account credit.";
    case "settled":
      return "This booking may have been paid TWICE. A card payment had already settled it, and Xero now reports its Internet Banking invoice paid as well. The bank payment has been recorded against the booking; nothing was refunded or credited automatically. Check in Xero whether that payment is separate money from the member (then agree with them which payment to refund) or the card money matched to the invoice by hand.";
  }
}

/**
 * What one confirm-pending run did about a split guest portion's payment link,
 * which is what the recurring split-settlement alert tells officers (#5489).
 * "parent-unpaid": no link was tried, because the member's own booking is not
 * settled. "not-delivered" also covers a send whose result is unknown.
 */
export type SplitSettlementLinkOutcome = "sent" | "withheld" | "not-delivered" | "earlier-link-active" | "parent-unpaid";

/**
 * The alert's words about the member's own place and the link, per outcome.
 * Each must be true however its outcome came about: a withheld run may follow
 * an earlier link that still works; a send that threw may have gone; an earlier
 * link may never have reached the member; and a settled parent may have been
 * paid by a one-off card, not only by internet banking.
 */
const SPLIT_SETTLEMENT_OWN_PLACE_SETTLED = "The member's own place is confirmed or is being paid by internet banking.";
const SPLIT_SETTLEMENT_LINK_NOTE: Readonly<Record<SplitSettlementLinkOutcome, string>> = {
  sent: `${SPLIT_SETTLEMENT_OWN_PLACE_SETTLED} A secure payment link has been emailed to the member so they can pay for their guests.`,
  withheld: `${SPLIT_SETTLEMENT_OWN_PLACE_SETTLED} No payment link was emailed to the member this time, because the booking's No emails switch was on. Contact the member about paying for their guests.`,
  "not-delivered": `${SPLIT_SETTLEMENT_OWN_PLACE_SETTLED} The email with a secure payment link could not be sent, or could not be confirmed as sent, so the member may have no link that works. Contact the member about paying for their guests.`,
  "earlier-link-active": `${SPLIT_SETTLEMENT_OWN_PLACE_SETTLED} No new payment link was emailed to the member this time, because one made earlier is still active. Check that the member has it.`,
  "parent-unpaid":
    "The member's own linked booking is not settled either (it may be unpaid or already cancelled). No payment link was emailed this time, because the guest portion should not be paid ahead of the member's own place. Follow up with the member about the whole booking.",
};

/**
 * #2268 — the outcome-dependent lead paragraph of the recurring split-settlement
 * alert, shared by the built-in HTML, the `{{settlementActionNote}}` token an
 * officer's edited body renders, and the registry's preview.
 */
export function adminSplitSettlementUnpaidLeadParagraph(linkOutcome: SplitSettlementLinkOutcome): string {
  return `A split booking reached its hold deadline for the non-member guest portion, but there is no saved card to charge. ${SPLIT_SETTLEMENT_LINK_NOTE[linkOutcome]} The hold has been extended.`;
}

/**
 * #2268 — the outcome-dependent lead paragraph of the terminal split-settlement
 * cancellation alert, shared by the hand-built HTML below and the
 * `{{settlementActionNote}}` token the admin-editable body renders. The flat
 * body used to assert the member's own booking was settled and unaffected, and
 * park the "not settled either — review the whole booking" case in an
 * `[only when …]` annotation.
 */
export function adminSplitSettlementCancelledLeadParagraph(
  parentUnpaid: boolean,
): string {
  return parentUnpaid
    ? "A split booking's non-member guest portion was still unpaid at the end of its check-in day, with no saved card to charge, and the member's own linked booking is not settled either (it may be unpaid or already cancelled). The provisional guest booking has now been automatically cancelled. No payment was taken and no beds were held. The member has been notified. Review the whole booking to confirm the state of the member's own place."
    : "A split booking's non-member guest portion was still unpaid at the end of its check-in day, with no saved card to charge (the member had paid their own place by internet banking). The provisional guest booking has now been automatically cancelled. No payment was taken and no beds were held. The member has been notified; the member's own linked booking is settled and is unaffected.";
}

/**
 * #2268 — the one member-facing sentence about their OWN booking, shared by the
 * hand-built HTML below and the `{{ownBookingNote}}` token the admin-editable
 * body renders. The flat body used to promise "your own booking is unaffected
 * and remains confirmed" unconditionally, with the truthful alternative parked
 * in an `[only when …]` annotation — so an admin who saved that default told
 * members with an unsettled booking something false.
 */
export function splitGuestPortionOwnBookingLine(
  parentConfirmed: boolean,
): string {
  return parentConfirmed
    ? "This only affects your guests' provisional place — your own booking is unaffected and remains confirmed."
    : "This only affects your guests' provisional place — your own linked booking has not been changed by this cancellation.";
}

/**
 * #2621 (epic #2629, owner decision D-M5) — the checkout-day chore sentence of
 * the pre-arrival reminder, shared by the hand-built HTML
 * (`preArrivalReminderTemplate`) and the `{{checkoutChoreNote}}` token the
 * admin-editable body renders.
 *
 * WHAT IT IS FOR. Under the midday-to-midday guest night (#2622/#2631) a guest
 * is present on their checkout morning and is therefore eligible for that
 * morning's chore. Nobody is asked for a departure time and none is inferred:
 * a member who wants to leave early talks to the hut leader. This sentence is
 * where the pre-arrival reminder says so, in the owner's own words.
 *
 * WHY IT IS COMPOSED RATHER THAN WRITTEN INTO THE DEFAULT BODY. **The chores
 * module defaults OFF** (`ClubModuleSettings.chores` is `@default(false)`), and
 * plenty of clubs never turn it on. An unconditional sentence in the shipped
 * default would tell every member of every one of those clubs that they are on a
 * chore roster that does not exist, and instruct them to talk to a hut leader
 * about it — on the last message most members read before they travel. This is
 * the `{{choreListNote}}` shape from the sibling `checkin-reminder` template in
 * the same file: the sender composes the whole sentence or nothing at all, and
 * the flat body carries only the token, because `renderTemplateString` has no
 * conditional syntax to express "only when the club runs a chore roster".
 *
 * Empty is the ORDINARY case, not the exceptional one, so the token is declared
 * in `OPTIONAL_TEMPLATE_TOKENS["pre-arrival-reminder"]` — it is in the shipped
 * default body, which is what makes that the correct table rather than
 * `EMPTYABLE_OVERRIDE_TOKENS` — and guard 4 proves the default body renders
 * cleanly without it.
 *
 * THE SEPARATOR RIDES THE VALUE, NOT THE BODY. This function returns the bare
 * sentence; the SENDER wraps it with `composeOptionalEmailLine(null, …,
 * { trailing: "\n\n" })` for the flat token, and the HTML template puts the same
 * bare sentence in its own `<p>`. So the default body carries
 * `{{checkoutChoreNote}}{{outstandingAdditionalNote}}` with no newlines of its
 * own around the token — the `{{adminNoteLine}}` / `{{promoSummary}}`
 * convention. Newlines in the BODY would be emitted for every club whether or
 * not it runs chores, which would change the shape of the reminder that
 * chore-free clubs (the default) receive, for a sentence they never get. As
 * written, a chores-OFF send is byte-identical to the pre-#2621 message and a
 * chores-ON send gets a paragraph of its own in both the flat body and the HTML.
 *
 * The wording is the owner's, verbatim, and may not be paraphrased here.
 */
export function checkoutDayChoreNote(choresModuleEnabled: boolean): string {
  if (!choresModuleEnabled) return "";
  return "You are on the chore roster on the morning you check out, so please talk to the hut leader beforehand if you plan to leave early.";
}

/**
 * #2550 — the one escalating sentence of the whole-lodge guest-name reminder,
 * shared by the hand-built HTML (`wholeLodgeGuestNamesReminderTemplate`) and the
 * `{{namingUrgencyNote}}` token the admin-editable body renders.
 *
 * Composed rather than written into the flat default because the urgency is the
 * only thing that changes between the first nudge and the last one, and because
 * this is precisely the shape that used to ship as an `[only when …]`
 * annotation. It is NEVER empty — every stage has a sentence — so it needs no
 * `OPTIONAL_TEMPLATE_TOKENS` declaration.
 *
 * Every variant is careful to stay a request, not a threat: #2550's owner
 * decision is that an unnamed party is chased by visibility only, and the stay,
 * check-in and roster are never withheld. No wording here may imply otherwise.
 */
export function wholeLodgeGuestNamesUrgencyNote(
  stage: "first" | "reminder" | "final",
): string {
  if (stage === "final") {
    return "Your stay is about to start and the lodge roster is printed from these names, so please add them now if you can. If you cannot, come anyway and tell the lodge on arrival — your booking and your beds are confirmed either way, and nobody will be turned away over a name.";
  }
  if (stage === "reminder") {
    // Deliberately says nothing about a previous email. The cadence stamp is
    // claimed BEFORE the send and kept when the send fails (see
    // `placeholder-guest-name-reminders.ts`), so the stage a member reaches is
    // proof of a reminder ATTEMPT, never of a delivery — a first email lost to
    // a bounce or an SES outage would otherwise open by reminding them of a
    // message they never received.
    return "This is a nudge rather than anything to worry about. Adding the names now means the chore list and roster name real people instead of Guest 1 and Guest 2.";
  }
  return "Adding the names now means the chore list and the arrival roster at the lodge name real people instead of Guest 1 and Guest 2. It takes a minute and you can change them again later.";
}

/** A labelled link in an email: the button caption and the site-relative path. */
export interface EmailLinkAction {
  label: string;
  path: string;
}

/**
 * #2430 — where a BUMPED booking's owner is invited to go next.
 *
 * The bumped notice used to end in "Book Again: {BASE_URL}/book" for everyone,
 * but `/book` is the MEMBER booking flow behind the login. Two of the three
 * recipient classes that reach `sendBookingBumpedEmail` cannot use it:
 *
 *   - a club MEMBER whose pending booking (their own non-member guests, or a
 *     split guest child) lost its beds — `/book` is exactly right;
 *   - the non-login NON_MEMBER/SCHOOL contact who owns a booking converted from
 *     a public booking request (#707), and any other non-login contact an admin
 *     booked on behalf of — these have `canLogin = false` by construction
 *     (`assertMappableOwnerContact` refuses a login-capable owner outright), so
 *     `/book` bounces them to a login they can never complete.
 *
 * There is no tokenised respond link to offer them either: the bump path
 * revokes the booking's payment links, and the request itself is CONVERTED, so
 * the club's contact page is the only live way back in.
 *
 * Whichever way it goes, the notice also names the club's support address (the
 * `{{SUPPORT_EMAIL}}` line both the HTML template and the default body carry),
 * because a club-authored Contact page need not host a contact form — without
 * that line a recipient who cannot sign in could be left with no way to reply
 * at all. Both branches carry it, so the two readers get the same courtesy.
 *
 * Shared by the hand-built HTML template and the `{{rebookLabel}}` /
 * `{{rebookPath}}` tokens the admin-editable body renders, so the two paths
 * cannot drift. The caller owns the base URL — this module deliberately
 * imports nothing.
 */
export function bookingBumpedRebookAction(
  recipientCanBookOnline: boolean,
): EmailLinkAction {
  return recipientCanBookOnline
    ? { label: "Book Again", path: "/book" }
    : { label: "Contact the Club", path: "/contact" };
}

/**
 * #5249: the sentence the cancelled and bumped emails carry for a member who was
 * offered an add-to-calendar entry with their confirmation. A calendar file
 * cannot reliably remove an entry a member saved (some apps ignore it, and an
 * entry added through the Google Calendar or Outlook.com link is out of its
 * reach), so the sentence always ends with removing it by hand. `attached` is
 * false when the cancellation file could not be built, and then the sentence
 * names no attachment. Fills `{{calendarRemovalNote}}` and the HTML templates'
 * paragraph alike, so the two cannot drift.
 */
export function calendarRemovalNote(attached: boolean): string {
  return attached
    ? "If you added this stay to your calendar, open the attached calendar file to remove it, and delete the entry yourself if it is still showing."
    : "If you added this stay to your calendar, please remove it.";
}

/**
 * #5249: the sentence a date-changing booking-modified email carries for a
 * member who was offered an add-to-calendar entry. No update file is attached:
 * an app that ignores the event id would add a second entry beside the stale
 * one. Fills `{{calendarUpdateNote}}` and the HTML template's paragraph alike.
 */
export function calendarUpdateNote(): string {
  return "If you added this stay to your calendar, it still shows the old dates, so please update it.";
}

/**
 * #3792 — why a cancelled booking's applied account credit came back: tiered by
 * the cancellation policy (the member's own cancel), or in full (a cancel the
 * member did not choose: capacity, an expired internet banking hold). The
 * sentence after the amount, shared by the HTML template and the
 * `{{creditRestoredMessage}}` token so the two cannot drift.
 */
export type CreditRestoredBasis = "cancellation-policy" | "in-full";

export function creditRestoredSentenceTail(basis: CreditRestoredBasis): string {
  return basis === "in-full"
    ? " of previously applied account credit has been restored to your account in full."
    : " of previously applied account credit has been restored to your account (per the cancellation policy).";
}
