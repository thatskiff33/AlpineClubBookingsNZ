/**
 * The Finance area's money actions (ALP-721, `INV-MCP-006`): payments,
 * account credits, refunds waiting on a person, subscriptions, billing and
 * the finance reports. Each runs on a route the `finance` admin area gates,
 * with the officer's real permissions, and is offered only to an officer
 * holding that area at the route's level (`mcpActionAdminRequirement`).
 * Refunds and anything else that asks for a fresh sign-in stay on the website
 * (`exclusions.ts`), as does marking a booking or a subscription paid by hand
 * (`moves-money`, #5305 comments 7131138226 and 7200981104). Every amount is
 * integer cents.
 *
 * Kinds follow the owner's rule (#5305): an action that notifies anyone, or
 * changes a member's payment, refund, credit, invoice, subscription or Xero
 * record (the app's stored copy included), is `destructive`, so the app
 * confirms first and the call is logged as important. Only the
 * finance workspace's sync and backfill, which rebuild club-wide report
 * figures and touch no member's record, are `write`.
 */
import { z } from "zod";

import {
  adminCreditAdjustmentRequestSchema,
  adminCreditAdjustmentReviewParamsSchema,
  adminCreditAdjustmentReviewSchema,
  adminCreditApprovalsQuerySchema,
} from "@/lib/admin-credit-adjustment-schemas";
import { ADMIN_CREDIT_GRANT_ACCOUNTS, OVERLAP_MARK_WHEN_TEXT, REACHED_MEMBER_AGAIN_TEXT, OWN_MONEY_RECEIPT_ACCOUNTS } from "@/lib/admin-credit-grant-account";
import { adminPaymentsFilterFields } from "@/lib/admin-payments-query";
import { adminRefundRequestsQuerySchema } from "@/lib/admin-refund-requests-query";
import { adminReportQuerySchema } from "@/lib/admin-reports-query";
import { adminSubscriptionsQuerySchema } from "@/lib/admin-subscriptions-query";
import { bankRefundVoidAnsweredBodySchema } from "@/lib/bank-refund-void-answered-body";
import {
  DEFAULT_FINANCE_BACKFILL_MAX_CHUNKS,
  financeBackfillMonthlyFactsBodyFields,
} from "@/lib/finance-backfill-request";
import {
  financeBookingMetricsQueryFields,
  MAX_FINANCE_BOOKING_METRICS_WINDOW_DAYS,
} from "@/lib/finance-booking-metrics-query";
import {
  ADMIN_PAYMENTS_CONNECTION_SHAPE,
  BANK_REFUND_VOID_ANSWERED_CONNECTION_SHAPE,
  CREDIT_ADJUSTMENT_REQUESTED_CONNECTION_SHAPE,
  CREDIT_ADJUSTMENT_REVIEWED_CONNECTION_SHAPE,
  CREDIT_APPROVALS_CONNECTION_SHAPE,
  MANUAL_REFUND_TASKS_CONNECTION_SHAPE,
  MEMBER_CREDITS_CONNECTION_SHAPE,
  OPENING_CREDIT_BATCHES_CONNECTION_SHAPE,
  PAYMENT_INVOICE_GENERATED_CONNECTION_SHAPE,
  REFUND_REQUESTS_CONNECTION_SHAPE,
} from "@/lib/connection-shapes/finance-payments";
import {
  ADMIN_REPORTS_CONNECTION_SHAPE,
  FINANCE_BACKFILL_MONTHLY_FACTS_CONNECTION_SHAPE,
  FINANCE_BOOKING_METRICS_CONNECTION_SHAPE,
  FINANCE_SYNC_RUN_CONNECTION_SHAPE,
  FINANCE_SYNC_STATUS_CONNECTION_SHAPE,
} from "@/lib/connection-shapes/finance-reports";
import {
  ADMIN_SUBSCRIPTIONS_CONNECTION_SHAPE,
  SUBSCRIPTION_BILLING_ANNUAL_BATCH_CONFIRMED_CONNECTION_SHAPE,
  SUBSCRIPTION_BILLING_CHARGE_CLOSED_CONNECTION_SHAPE,
  SUBSCRIPTION_BILLING_CHARGE_RETRIED_CONNECTION_SHAPE,
  SUBSCRIPTION_BILLING_CONNECTION_SHAPE,
  SUBSCRIPTION_BILLING_FAMILY_MARKER_CONNECTION_SHAPE,
  SUBSCRIPTION_BILLING_REFRESHED_CONNECTION_SHAPE,
} from "@/lib/connection-shapes/finance-subscriptions";
import { MANUAL_PAYMENT_NOTE_MAX } from "@/lib/manual-payment-note";
import { routeIdParamsSchema } from "@/lib/route-id-params";
import { CLOSE_ALREADY_PAID_REASON_MAX } from "@/lib/subscription-charge-already-paid";
import {
  closeAlreadyPaidFields,
  confirmAnnualBatchFields,
  FAMILY_INVOICED_NOTE_MAX,
  markFamilyInvoicedFields,
  refreshPreviewFields,
  retryChargeFields,
  subscriptionBillingMutationSchema,
  subscriptionBillingQuerySchema,
  unmarkFamilyInvoicedFields,
} from "@/lib/subscription-billing-request-schemas";

import type { McpAction } from "../catalogue";

/** A fixed `action` must be one the route's schema accepts. */
type BillingAction = z.input<typeof subscriptionBillingMutationSchema>["action"];

export const FINANCE_MONEY_MCP_ACTIONS: readonly McpAction[] = [
  {
    id: "list_payments",
    title: "List payments",
    summary:
      "One page of the club's booking payments, newest activity first unless `sortBy` says otherwise, with totals over every payment the filters match. Dates are `YYYY-MM-DD`; `from`/`to` bound the latest activity, `checkInFrom`/`checkInTo` the stay. `search` matches a member, booking or reference. Amounts are integer cents. A row's `refundedAmountCents` is the stored mirror and includes any account credit a cancellation issued; `refundedReturnedCents` is that stored total on a payment that took money, 0 when none was taken. `cancellationSettlement` splits the returned figure into `refundToOriginalMethodCents` (back to the card or bank) and `accountCreditCents`; its `restoredAppliedCreditCents` is credit the booking had used, given back on cancellation, and is not part of `refundedAmountCents`. A row's `keptAppliedCreditCents` is applied account credit the cancellation did not return (applied less restored, 0 unless the booking is cancelled); it is not part of `refundedAmountCents`, and `settlementKind`, the `settlement` filter and the Settlement sort do not count it. When `paymentTaken` is false no money was taken, so the split shows no card refund even where a Xero credit note left a `refundedAmountCents`. `refundedAmountCents` keeps its meaning; the list's `summary.refundedCents` follows the screen's Refunded / Credited tile and totals `refundedReturnedCents`: card and bank-transfer refunds, cancellation credit and Xero credit notes on payments that took money, not a credit note on a payment that was never paid. A row's `settlementKind` (and the `settlement` filter): `cardRefund` is a refund of a card payment only; `otherRefund` is a refund of any other payment, by a bank or cash hand-back, account credit from a booking edit, or a Xero credit note (older releases reported these as `cardRefund`); `accountCredit` is cancellation credit; `restoredCredit` is applied credit given back; `mixed` is more than one of those; `none` is none. `disputes` lists any card dispute.",
    method: "GET",
    path: "/api/admin/payments",
    query: z.object(adminPaymentsFilterFields),
    kind: "read",
    returns: ADMIN_PAYMENTS_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "request_credit_adjustment",
    title: "Request a credit adjustment",
    summary:
      `Asks for a manual change to one member's account credit, in integer cents: positive adds credit and must name \`grantAccount\` (${ADMIN_CREDIT_GRANT_ACCOUNTS.map((account) => `\`${account}\``).join(" or ")}), negative deducts and names none. \`MEMBER_OWN_MONEY\` must also name \`ownMoneyReceiptAccount\` (${OWN_MONEY_RECEIPT_ACCOUNTS.map((account) => `\`${account}\``).join(" or ")}), the account the money arrived in: approval records it in Xero as an overpayment there, not a credit note. \`sortedInXero\` asks for a mark instead, naming a \`grantRequestId\` and a \`xeroCashCreditId\`: that a duplicate between that earlier grant and that Xero overpayment or prepayment (both from \`list_xero_cash_credits\`) was already settled, in Xero or by an ordinary deduction, for a positive amount; it adds no credit and only ends the advice to deduct, for at most the grant's \`markableCents\`. When either is limited, \`markLimitReason\` and \`deductionLimitReason\` say why and what to do instead. Mark an overlap ${OVERLAP_MARK_WHEN_TEXT} \`duplicateDeduction\` names the same two on a negative amount: it takes only credit converted from that document, never the member's other credit, and ends that advice. Ask for it on the grant's \`deductible.memberId\`, for at most \`deductible.cents\` (\`deductible\` is null when nothing can be deducted now), and not for any part of the duplicate that was settled in Xero and the member does not have twice, or that was already deducted, unless \`deductionLimitReason\`, \`markLimitReason\` or the document's own message says to deduct it and then put back the extra: if so, say that in the reason. Nothing changes until a different officer approves it, and the requester can neither withdraw, approve nor reject it, so it cannot be undone from the app; one finance officer can withdraw an approved mark on the website. \`idempotencyKey\` is a new UUID for each request; sending the same one again does not make a second request.`,
    method: "POST",
    path: "/api/admin/members/[id]/credits",
    params: routeIdParamsSchema,
    body: adminCreditAdjustmentRequestSchema,
    kind: "destructive",
    returns: CREDIT_ADJUSTMENT_REQUESTED_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "list_credit_adjustment_requests",
    title: "List credit adjustment requests",
    summary:
      "The manual account credit adjustments officers have asked for, newest first, with who asked and who decided. `status` is `PENDING` (the default: waiting for a second officer), `APPROVED`, `REJECTED` or `ALL`. Amounts are integer cents: positive adds credit, negative deducts. A positive request with `overlapGrantRequestId` is a mark that a duplicate was sorted in Xero: it adds no credit. A negative one is a deduction of that duplicate, taken only from credit converted from that document. While either waits, `overlapXeroFigures` gives what Xero held on that document at the last refresh (`remainingCents`, read at `readAt`) and what had left it outside the app, beyond the credit converted from it, and no approved mark or deduction of a duplicate covers (`leftOutsideAppCents`), and how much less it held than the converted credit still in the app, which no mark settles (`xeroShortOfCreditCents`). Those two are null when they cannot be judged until any credit being returned to it is back and the list is then refreshed from Xero. For such a deduction, `unnamedDeductionsSinceGrantCents` is what was deducted since the grant without naming a duplicate; it is null for a mark. Each request's `id` and `memberId` are what `review_credit_adjustment` needs. A pending receipt request also returns `ownMoneyDocumentNotice`: the member contact's open or converted overpayments and prepayments, and any document backing credit the member holds (kind, date, total, open balance and amount converted), with a snapshot for the approval confirmation. A decided request returns no notice.",
    method: "GET",
    path: "/api/admin/credit-approvals",
    query: adminCreditApprovalsQuerySchema,
    kind: "read",
    returns: CREDIT_APPROVALS_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "get_member_credits",
    title: "Get a member's account credit",
    summary:
      "One member's account credit: the balance they can spend, every credit and deduction on their ledger with the booking it came from or went to, and their adjustment requests still waiting for approval. A waiting request with `overlapGrantRequestId` is a mark that a duplicate was sorted in Xero and adds no credit or, when negative, a deduction of that duplicate: `list_credit_adjustment_requests` explains its figures. `id` is the member. Amounts are integer cents.",
    method: "GET",
    path: "/api/admin/members/[id]/credits",
    params: routeIdParamsSchema,
    kind: "read",
    returns: MEMBER_CREDITS_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "review_credit_adjustment",
    title: "Approve or reject a credit adjustment",
    summary:
      `Decides a pending manual credit adjustment: \`decision\` is \`APPROVE\` or \`REJECT\`. \`id\` is the member and \`requestId\` the request (from \`list_credit_adjustment_requests\`). For an own-money receipt grant, send \`ownMoneyConfirmation\` with the displayed \`ownMoneyDocumentNotice.snapshot\` and \`confirmed\`: true only after the officer confirms the grant is different money from the listed documents. Open or converted documents require this confirmation; otherwise approval is refused. A changed document snapshot refuses approval and asks the officer to reload and confirm again. No tick is needed with no documents (send confirmed false and the snapshot). Approval records who confirmed, when and the documents shown. Approving applies the amount to the member's account credit straight away, except for a mark that a duplicate was sorted in Xero, which changes no credit. Approve a mark ${OVERLAP_MARK_WHEN_TEXT} Reject a deduction of a duplicate if money that left Xero outside the app already settled any of it, or if an earlier deduction did, unless its reason says the extra will be put back; money ${REACHED_MEMBER_AGAIN_TEXT} does not settle it while they still have it twice. The officer who asked for an adjustment can neither approve nor reject it: a different officer must. Answers with the member's balance afterwards, in integer cents.`,
    method: "PATCH",
    path: "/api/admin/members/[id]/credits/[requestId]",
    params: adminCreditAdjustmentReviewParamsSchema,
    body: adminCreditAdjustmentReviewSchema,
    kind: "destructive",
    returns: CREDIT_ADJUSTMENT_REVIEWED_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "list_opening_credit_batches",
    title: "List opening-credit batches",
    summary:
      "The opening-credit batches posted so far (balances carried in from a previous system), newest first: each batch's total in integer cents, how many members it credited, who posted it and when, and whether and why it was reversed. Posting and reversing a batch are done on the website.",
    method: "GET",
    path: "/api/admin/opening-credits",
    kind: "read",
    returns: OPENING_CREDIT_BATCHES_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "generate_payment_invoice",
    title: "Raise a missing Xero invoice for a payment",
    summary:
      "Raises the Xero invoice for one succeeded booking payment that has none. `id` is the payment (from `list_payments`). Answers `generated` with the invoice number, or `queued` when the Xero outbox will raise it shortly (or once Xero is reconnected). An invoice raised in Xero cannot be withdrawn from the app. Refused if the payment already has an invoice or did not succeed.",
    method: "POST",
    path: "/api/admin/payments/[id]/generate-invoice",
    params: routeIdParamsSchema,
    kind: "destructive",
    returns: PAYMENT_INVOICE_GENERATED_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "answer_bank_refund_void",
    title: "Answer a voided bank refund note",
    summary:
      `Records that an officer has dealt with a bank-transfer refund whose Xero credit note was voided and that the nightly check could not match to one refund. \`id\` is the voided note's link from the stuck-states list. \`note\` (required, up to ${MANUAL_PAYMENT_NOTE_MAX} characters) says what was done; \`confirmed\` must be \`true\`, sent only after the officer confirms. It moves no money and changes nothing in Xero, but the item leaves the list for good.`,
    method: "POST",
    path: "/api/admin/payments/bank-refund-voids/[id]/answered",
    params: routeIdParamsSchema,
    body: bankRefundVoidAnsweredBodySchema,
    kind: "destructive",
    returns: BANK_REFUND_VOID_ANSWERED_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "list_manual_refund_tasks",
    title: "List money owed back by hand",
    summary:
      "The open tasks for money the club owes back by hand (oldest first), what kind of hand-back each is and why it cannot simply be marked paid or dismissed; the late card captures Stripe refunded itself in the last 30 days; and the tasks dismissed lately. `autoRefundedUnavailable` or `dismissedUnavailable` true means that list could not be read, not that it is empty. A dismissed task's `dismissalOutcome` of `CLUB_KEEPS` means the person it was owed to declined the money: the club kept it, unless `refundRequestHandBack` is true, when the approved refund was cancelled and nothing was kept. `heldRefundHandBack` true means the refund was on hold and the club found it was owed. `refundsOnRecord` is set on a task to check before it is paid, because a credit note in Xero may be for a second refund: it lists every other refund the app has on record for the payment; `how` is `cash`, `by-hand` (by bank transfer or in cash, not recorded which), `credit`, `card`, `to-pay` (not yet paid), `note` (known only from its credit note) or `unknown`. The question is: \"Has the member had a refund for this booking, by bank transfer or in cash, that is not in this list?\" Refunds for their other bookings don't count, and one refund can be several transfers, or one transfer several refunds. If yes, the task is not paid: it is dismissed as raised in error. `neverArrived` true means the club never received that bank transfer, so nothing is owed, although `dismissalOutcome` reads `RAISED_IN_ERROR`. Amounts are integer cents. Settling, dismissing and reopening a task are done on the website.",
    method: "GET",
    path: "/api/admin/payments/manual-refund-tasks",
    kind: "read",
    returns: MANUAL_REFUND_TASKS_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "list_refund_requests",
    title: "List refund requests",
    summary:
      "One page of refund requests, with each booking's payment, the most an approval can give back (`appealCeilingCents`) and, for an approved request, what has still to go back by card or bank transfer. `unverifiedAmountCents` has no refund recorded against the appeal, even when `cardRefundState` is `made`. A refund made another way does not show here, so check Stripe, Xero and the bank records before paying it. `cardRefundStoppedCents` is the part of `cardRefundOwedCents` no longer being retried while `cardRefundState` is `retrying`. While it is `not_queued`, any of `cardRefundOwedCents` in neither `cardRefundRefusedCents` nor `cardRefundUnansweredCents` failed after Stripe accepted it. `handBackDeclinedCents` is the part of `handBackDismissedCents` that was declined, not an extra amount. A request with `heldRefund` set is not a member's appeal: the app put that refund on hold because the credit notes in `heldRefund.notes` may be for a refund already made or for a second one. `heldRefund.onRecord` lists every refund the app has on record for the payment; `how` is `cash`, `by-hand` (by bank transfer or in cash, not recorded which), `credit`, `card`, `to-pay` (not yet paid), `note` (known only from its credit note) or `unknown`. If the member has had a refund for this booking, by bank transfer or in cash, that is not in that list, it was a second refund and nothing more is paid. If not, the held amount is still owed. Refunds for their other bookings don't count, and one refund can be several transfers, or one transfer several refunds. One listed as `to-pay` that has in fact been paid must be marked paid first. If nobody can find out, it stays on hold. Every other request is a member's appeal. `status` is `PENDING` (the default, oldest first), `APPROVED`, `REJECTED` or `ALL`. Amounts are integer cents. Approving or declining a request is done on the website.",
    method: "GET",
    path: "/api/admin/refund-requests",
    query: adminRefundRequestsQuerySchema,
    kind: "read",
    returns: REFUND_REQUESTS_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "get_finance_report",
    title: "Get the finance report",
    summary:
      "The admin report for a window of stay nights: bookings by status, booked revenue (stay nights in the window), net cash collected for those bookings, refunds and credits owed today across the club, extra payments still owing, guests, occupancy by night, revenue by day, week or month, booking trends by week, and member subscription counts for the current season. `from` and `to` are inclusive days, `YYYY-MM-DD`. `deleted` is `hide` (the default), `include` or `only` deleted bookings; `lodgeId` limits it to one lodge, otherwise every active lodge. Amounts are integer cents.",
    method: "GET",
    path: "/api/admin/reports",
    query: adminReportQuerySchema,
    kind: "read",
    returns: ADMIN_REPORTS_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "list_subscriptions",
    title: "List member subscriptions",
    summary:
      "One page of the season's member subscriptions with how many are paid, unpaid, overdue, not invoiced and not required. `seasonYear` is the season's starting year (the current season if omitted); `status` is `PAID`, `UNPAID`, `OVERDUE`, `NOT_INVOICED`, `NOT_REQUIRED` or `all`; `ageTier` and `xeroContactGroup` (a group name) narrow it; `sortBy` and `sortDir` order it. Marking a subscription paid by hand is done on the website.",
    method: "GET",
    path: "/api/admin/subscriptions",
    query: adminSubscriptionsQuerySchema,
    kind: "read",
    returns: ADMIN_SUBSCRIPTIONS_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "get_subscription_billing",
    title: "Preview subscription billing",
    summary:
      "The season's subscription billing preview: what confirming the annual batch would charge, to whom and for how much (with each fee's lines, proration and the members it covers), who is exempt or already invoiced, the problems that stop a member being billed, the charges already raised and their Xero invoice state (`appOnly` true means billed in the app only, with no Xero invoice ever; `heldCents` is money recorded on a charge since closed, held for the member and not credit they can spend), and the due-days and family billing settings. `seasonYear` is the season's starting year and `decisionDate` (`YYYY-MM-DD`, default today) the day proration is worked out from. Amounts are integer cents. `summary` comes first: how many invoices confirming would raise and their total, by subscription category or membership type, how many members it covers, and how many are exempt, already invoiced, withheld for a problem (those waiting on the officer's decision are among the withheld, not extra) or invoiced despite a warning. The counts cover this preview's own exceptions; the website's screen also lists stored exceptions and leaves out the account-mapping one when Xero invoicing is off, so its totals can differ. Show the officer `summary` before asking them to confirm. A long preview can be cut at the answer's length limit (a note at the end says so) and then lists fewer `preview.entries` than `summary.entryCount`: tell the officer so, and never confirm on part of a preview. `preview.uncheckedForOtherInvoices` counts members billed here whose other Xero invoices have not been checked yet (Repair Stale Linked Members on the website's Subscriptions page checks them), and `preview.couldNotCheckForOtherInvoices` names those the app could not check: tell the officer of both, and to look at the named members' invoices in Xero before confirming. `xeroInvoicing.enabled` false means confirming bills in the app only, with no Xero invoices: tell the officer. Reading it changes nothing; `preview.confirmationToken` is what `confirm_subscription_billing_batch` needs.",
    method: "GET",
    path: "/api/admin/subscription-billing",
    query: subscriptionBillingQuerySchema,
    kind: "read",
    returns: SUBSCRIPTION_BILLING_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "refresh_subscription_billing",
    title: "Refresh the subscription billing preview",
    summary:
      "Rebuilds the season's billing preview and closes the recorded billing problems the fresh preview no longer finds, then answers with the refreshed panel (as `get_subscription_billing`) and how many problems closed. `seasonYear` is the season's starting year and `decisionDate` a day, `YYYY-MM-DD`. Raises no invoice; repeating it is harmless.",
    method: "POST",
    path: "/api/admin/subscription-billing",
    body: z.object(refreshPreviewFields),
    fixedBody: { action: "REFRESH_PREVIEW" satisfies BillingAction },
    kind: "destructive",
    returns: SUBSCRIPTION_BILLING_REFRESHED_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "confirm_subscription_billing_batch",
    title: "Confirm the annual subscription charges",
    summary:
      "Raises the season's subscription charges exactly as previewed and queues their Xero invoices to be created and emailed to members. While the preview's `xeroInvoicing.enabled` is false the charges are billed in the app only: no Xero invoice is made or emailed for them, then or if Xero is switched on later. Tell the officer that before asking them to confirm. Send the `seasonYear` and `decisionDate` (`YYYY-MM-DD`) the preview was built with and its `confirmationToken` from `get_subscription_billing`; it is refused if anything changed since, so preview again. `confirmed` must be `true`, sent only after the officer has seen the preview's `summary` (the count and total of invoices, by category or type) and confirms. Charges cannot be withdrawn from the app once raised, and invoices reach members.",
    method: "POST",
    path: "/api/admin/subscription-billing",
    body: z.object(confirmAnnualBatchFields),
    fixedBody: { action: "CONFIRM_ANNUAL_BATCH" satisfies BillingAction },
    kind: "destructive",
    returns: SUBSCRIPTION_BILLING_ANNUAL_BATCH_CONFIRMED_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "retry_subscription_charge",
    title: "Retry a subscription charge's invoice",
    summary:
      "Queues the Xero invoice work again for one subscription charge whose invoice failed or was never raised. `chargeId` is the charge (from `get_subscription_billing`). A charge whose invoice was never raised gets one, which Xero may email to the member and which cannot be withdrawn from the app. Answers with the queued operation, or says no work was needed; repeating it is harmless. A charge billed in the app only (`appOnly`) never gets one. Refused while Xero invoicing is switched off.",
    method: "POST",
    path: "/api/admin/subscription-billing",
    body: z.object(retryChargeFields),
    fixedBody: { action: "RETRY_CHARGE" satisfies BillingAction },
    kind: "destructive",
    returns: SUBSCRIPTION_BILLING_CHARGE_RETRIED_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "close_paid_subscription_charge",
    title: "Close a subscription charge already paid",
    summary:
      `Closes one subscription charge held in conflict because every subscription it covers is already paid, so no invoice is raised for it. \`chargeId\` is the charge (from \`get_subscription_billing\`); \`reason\` (required, up to ${CLOSE_ALREADY_PAID_REASON_MAX} characters) is recorded with it. A closed charge cannot be reopened from the app; closing one already closed changes nothing.`,
    method: "POST",
    path: "/api/admin/subscription-billing",
    body: z.object(closeAlreadyPaidFields),
    fixedBody: { action: "CLOSE_ALREADY_PAID" satisfies BillingAction },
    kind: "destructive",
    returns: SUBSCRIPTION_BILLING_CHARGE_CLOSED_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "mark_family_invoiced",
    title: "Mark a family as already invoiced",
    summary:
      `Records that one family group has already been invoiced for the season some other way, so the annual batch raises no family charge for it. \`seasonYear\` is the season's starting year, \`familyGroupId\` the family and \`note\` (optional, up to ${FAMILY_INVOICED_NOTE_MAX} characters) why. Undone with \`unmark_family_invoiced\`; marking a family already marked changes nothing.`,
    method: "POST",
    path: "/api/admin/subscription-billing",
    body: z.object(markFamilyInvoicedFields),
    fixedBody: { action: "MARK_FAMILY_INVOICED" satisfies BillingAction },
    kind: "destructive",
    returns: SUBSCRIPTION_BILLING_FAMILY_MARKER_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "unmark_family_invoiced",
    title: "Remove a family's already-invoiced mark",
    summary:
      "Removes the already-invoiced mark from one family group for the season, so the annual batch bills the family again. `seasonYear` is the season's starting year and `familyGroupId` the family. Undone with `mark_family_invoiced`; a family not marked changes nothing.",
    method: "POST",
    path: "/api/admin/subscription-billing",
    body: z.object(unmarkFamilyInvoicedFields),
    fixedBody: { action: "UNMARK_FAMILY_INVOICED" satisfies BillingAction },
    kind: "destructive",
    returns: SUBSCRIPTION_BILLING_FAMILY_MARKER_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "get_finance_booking_metrics",
    title: "Get finance booking metrics",
    summary:
      `The finance workspace's booking figures. A realised window (\`realizedFrom\`/\`realizedTo\`, and optionally \`realizedCutoff\`, the last day counted) covers stays that have happened: bookings, nights, occupancy and booked revenue by status and by day. A forward window (\`forwardFrom\`/\`forwardTo\`, and optionally \`forwardAsOf\`) covers bookings ahead, split into committed (paid) and at risk (not yet paid). Send one window or both; each pair goes together and spans at most ${MAX_FINANCE_BOOKING_METRICS_WINDOW_DAYS} days. Dates are \`YYYY-MM-DD\`. Also answers with payment totals (collected, refunded, owed) and how many bookings' money reconciles. Amounts are integer cents.`,
    method: "GET",
    path: "/api/finance/bookings/metrics",
    query: z.object(financeBookingMetricsQueryFields),
    kind: "read",
    requires: { area: "finance", level: "view" },
    returns: FINANCE_BOOKING_METRICS_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "get_finance_sync_status",
    title: "Get the finance sync status",
    summary:
      "How the finance workspace's sync of reports from Xero is going: the latest run (when, how long, which reports succeeded or failed and why), the nightly schedule and its latest run, and recent failures.",
    method: "GET",
    path: "/api/finance/sync/status",
    kind: "read",
    requires: { area: "finance", level: "edit" },
    returns: FINANCE_SYNC_STATUS_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "run_finance_sync",
    title: "Run the finance sync now",
    summary:
      "Pulls the finance workspace's reports from Xero now instead of waiting for the nightly run, and answers when it finishes: `completed`, or `partial` when some reports failed (see `datasetResults`). Refused with `already-running` if a sync is already under way. It only refreshes the workspace's copy of Xero's figures; repeating it is harmless.",
    method: "POST",
    path: "/api/finance/sync/run",
    kind: "write",
    requires: { area: "finance", level: "edit" },
    returns: FINANCE_SYNC_RUN_CONNECTION_SHAPE,
    core: false,
  },
  {
    id: "backfill_finance_monthly_facts",
    title: "Backfill the finance monthly figures",
    summary:
      `Rebuilds the finance workspace's month-by-month figures from Xero's history, twelve months at a time, back to \`fromMonth\` (\`YYYY-MM\`, optional; otherwise until Xero has no earlier figures). \`maxChunks\` (optional, default ${DEFAULT_FINANCE_BACKFILL_MAX_CHUNKS}) caps how many twelve-month steps it takes. It replaces the workspace's stored monthly figures with Xero's and changes nothing in Xero; repeating it is harmless. Refused while another finance sync is running.`,
    method: "POST",
    path: "/api/finance/sync/backfill-monthly-facts",
    body: z.object(financeBackfillMonthlyFactsBodyFields),
    kind: "write",
    requires: { area: "finance", level: "edit" },
    returns: FINANCE_BACKFILL_MONTHLY_FACTS_CONNECTION_SHAPE,
    core: false,
  },
];
