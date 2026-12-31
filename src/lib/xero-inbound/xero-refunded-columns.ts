/**
 * A PAYMENT'S REFUNDED COLUMNS FROM THE CENTS ITS XERO LINKS DECIDE (#4449,
 * `INV-SSOT`, `INV-PAY-126`): the one step after the shared decision
 * (`decideLinkedRefundedTotalCents`) that every writer of a refunded total
 * from Xero takes - the inbound recount, the kept settle, the note sync's
 * allocation write and (#5289 B) the outbound allocation completion. In order:
 *
 * - the Xero-derived figure is clamped to 0 and to the payment's amount, and
 *   only that figure (#5289 E, owner decision D3, the rule before #4449);
 * - a card payment's ledger is never lowered by it: the raise-only floor (F5,
 *   #1353) keeps the stored total, logged at warn, its `refund-ledger-divergence`
 *   alert returned, then (#3653, #4444, `INV-PAY-126`) it is capped at the
 *   refunds Stripe recorded for it, never below the stored total. Nothing clamps after the floor,
 *   so a card total stored above the payment's amount stays as stored;
 * - a bank transfer is held at its own refund detail plus the corrections the
 *   links count (`bankTransferFloorCents`, `INV-ADDPAY-021`), and (ALP-1230,
 *   `INV-PAY-195`) raised to that plus the refunds only their notes record, so
 *   an edit's refund and an older one are added, never the larger taken. A note
 *   that may repeat a refund on the rows is left out until an officer answers,
 *   and one that may be a card refund Stripe failed later is not added at all;
 * - the status, from the status the writer leaves the payment in, by the one
 *   refunded-total status rule (`refundedTotalStatus`: a total falling to
 *   nothing on a payment never captured returns it to its uncaptured state,
 *   #3979), except that a total falling to nothing never un-refunds a card
 *   payment (F5, #1353);
 * - #3911: a total falling to nothing on a refunded bank-transfer payment
 *   with no proof of capture - a group joiner the organiser paid for, or a
 *   payment with no payment record showing capture - is never marked paid by
 *   guess (the outcome is the owner's decision of 11 Nov 2026). How is this
 *   build's design: the step names no status, only the reason
 *   (`unprovenUnrefund`); a writer here writes the figure and leaves the
 *   status, and only the recount decides it, under lock(1)
 *   (`unproven-unrefund.ts`).
 *
 * Both floors' alerts are returned, never sent, so a writer inside a
 * transaction sends them after its commit. Reads on the caller's client;
 * writes nothing and takes no lock.
 */
import { PaymentSource, PaymentStatus, type Prisma } from "@prisma/client";
import type { ClubFormat } from "@/lib/club-format";
import { getClubFormat } from "@/lib/club-format-settings";
import logger from "@/lib/logger";
import { capCardRefundedTotalAtStripeRefunds } from "@/lib/organiser-child-refund";
import { formatCents } from "@/lib/utils";
import { notifyXeroSyncError } from "@/lib/xero-error-alert";
import { type BankTransferFloorAlert, bankTransferFloorCents, sendBankTransferFloorAlert } from "./credit-note-bank-transfer-floor";
import { readNoteOnlyBesideRows } from "./note-only-beside-rows";
import { refundedTotalStatus, type UnprovenUnrefund } from "./modification-note-refunds";
import { type PaidStatusUnconfirmedAlert, sendPaidStatusUnconfirmedAlert } from "./unproven-unrefund";

/** F5 (#1353): the card ledger kept above what Xero shows, for the writer to alert after its commit. */
export type CardLedgerFloorAlert = { paymentId: string; creditNoteId: string | null; xeroDerivedCents: number; ledgerCents: number };

export type XeroRefundedColumns = {
  refundedAmountCents: number;
  /** Null: the status stays as the writer leaves it. */
  status: PaymentStatus | null;
  /** #3911: set when the total fell to nothing with no proof of capture, so no status is named (`unrefundedStatus`). */
  unprovenUnrefund: UnprovenUnrefund | null;
  floorAlert: BankTransferFloorAlert | null;
  /** #5289 E: a card ledger the raise-only floor kept above the Xero-derived figure. */
  cardFloorAlert: CardLedgerFloorAlert | null;
};

export async function decideXeroRefundedColumns(
  store: Prisma.TransactionClient,
  input: {
    /** `status` is the one the writer leaves the payment in (the kept settle: SUCCEEDED, as it captures). */
    /** `booking` is read only when a total falls to nothing on a refunded payment (`refundedTotalStatus`). */
    payment: {
      id: string;
      bookingId: string;
      source: PaymentSource;
      amountCents: number;
      refundedAmountCents: number;
      status: PaymentStatus;
      booking: { organiserSettled: boolean };
    };
    /** The links' figure: `decideLinkedRefundedTotalCents`, plus a recount's note being synced. */
    decidedCents: number;
    /** #5289 D: the invoice corrections in `decidedCents` (`LinkedRefundedTotal.correctionCents`), which the bank-transfer floor adds to the detail. */
    correctionCents?: number;
    /** ALP-1230: what `decidedCents` is already less by for card refunds Stripe failed later (`LinkedRefundedTotal`). Required, so no writer adds such a refund's note back beside the rows. */
    failedCardRefundCents: number;
    creditNoteId: string | null;
    creditNoteNumber?: string | null;
    /** ALP-1068: decide the bank-transfer floor without logging it (`bankTransferFloorCents`). */
    quiet?: boolean;
  },
): Promise<XeroRefundedColumns> {
  const { payment } = input;
  const read = payment.source === PaymentSource.INTERNET_BANKING ? await readNoteOnlyBesideRows(store, payment.id) : null;
  // A failed card refund's note stays in Xero, and one that names no refund reads as money only a note records.
  const beside = read && { ...read, provedCents: read.provedCents - Math.min(input.failedCardRefundCents, read.failedCardNoteCents) };
  const clamped = Math.min(Math.max(input.decidedCents - (beside?.unclearCents ?? 0), 0), payment.amountCents);
  let cents = clamped;
  let cardFloorAlert: CardLedgerFloorAlert | null = null;
  if (payment.source === PaymentSource.STRIPE) {
    // F5 (#1353): Stripe is the card ledger's truth. A lower Xero figure is a missing
    // refund-delta note or a note voided after Stripe paid out: kept, logged and alerted.
    if (clamped < payment.refundedAmountCents) {
      logger.warn(
        { creditNoteId: input.creditNoteId, paymentId: payment.id, localRefundedAmountCents: payment.refundedAmountCents, xeroDerivedRefundedTotalCents: clamped },
        "Xero-derived refund total is below the local Stripe refund ledger; keeping the local ledger (raise-only floor)",
      );
      cardFloorAlert = { paymentId: payment.id, creditNoteId: input.creditNoteId, xeroDerivedCents: clamped, ledgerCents: payment.refundedAmountCents };
      cents = payment.refundedAmountCents;
    }
    // #3653 (`INV-PAY-114`), #4444 (`INV-PAY-126`, owner decision 23 Nov 2026): a Xero note never raises a card
    // payment's total past the refunds Stripe recorded for it, so two notes for one refund cannot.
    cents = await capCardRefundedTotalAtStripeRefunds(store, payment, cents);
  }
  const floored = await bankTransferFloorCents(store, {
    payment,
    xeroDerivedCents: cents,
    correctionCents: input.correctionCents ?? 0,
    ...(beside ? { beside } : {}),
    creditNoteId: input.creditNoteId,
    creditNoteNumber: input.creditNoteNumber ?? null,
    quiet: input.quiet,
  });
  const refundedAmountCents = Math.max(floored.cents, beside && beside.provedCents > 0 ? Math.min(payment.amountCents, beside.rowsCents + (input.correctionCents ?? 0) + beside.provedCents) : 0);
  const unrefundsCardPayment =
    payment.source === PaymentSource.STRIPE &&
    refundedAmountCents <= 0 &&
    (payment.status === PaymentStatus.REFUNDED || payment.status === PaymentStatus.PARTIALLY_REFUNDED);
  const { status, unprovenUnrefund } = unrefundsCardPayment ? { status: null, unprovenUnrefund: null } : await refundedTotalStatus(payment, refundedAmountCents, store);
  return { refundedAmountCents, status, unprovenUnrefund, floorAlert: floored.alert, cardFloorAlert };
}

/** F5 (#1353): the raise-only floor's alert, sent outside any transaction. */
export async function sendCardLedgerFloorAlert(alert: CardLedgerFloorAlert, format: ClubFormat): Promise<void> {
  await notifyXeroSyncError({
    errorType: "refund-ledger-divergence",
    operation: `inbound-credit-note-repair:${alert.creditNoteId ?? `recount:${alert.paymentId}`}`,
    errorMessage: `Xero-derived refund total (${formatCents(alert.xeroDerivedCents, format)}) for payment ${alert.paymentId} is below the local Stripe refund ledger (${formatCents(alert.ledgerCents, format)}). The local ledger was kept (raise-only floor, #1353). Likely causes: a missing refund-delta credit note in Xero, or a refund credit note voided in Xero after Stripe paid the refund out.`,
  });
}

/**
 * #4449, #5714 (`INV-ADDPAY-021`): of several entries for one payment, the
 * last, in the order each payment first appears. One rule for a sync's held
 * alerts (`withHeldFloorAlerts`) and a recount's decisions
 * (`sendLastDecisionFloorAlerts`).
 */
export function lastPerPayment<T extends { paymentId: string }>(entries: readonly T[]): T[] {
  return [...new Map(entries.map((entry) => [entry.paymentId, entry] as const)).values()];
}

/**
 * #5714: one recount decision of a payment and the floor alerts it returned, either or both null.
 * #3911: and the alert of a paid status left unconfirmed, set once the decision under lock(1) left it.
 */
export type DecidedFloorAlerts = Pick<XeroRefundedColumns, "floorAlert" | "cardFloorAlert"> & { paymentId: string; paidStatusAlert?: PaidStatusUnconfirmedAlert | null };

/**
 * #5714 (`INV-ADDPAY-021`): a recount that decides one payment more than once
 * (its retry, or the spill pass after the payment whose figure moved its
 * share) sends that payment's floor alerts once, those of its LAST decision,
 * which read what the earlier ones left. A last decision with no alert sends
 * none. Sent outside any transaction; a failure to send is logged, never
 * thrown, so it cannot mask the recount's own error.
 *
 * The limit: the club format is read here, when the alerts are sent at the
 * end of the recount. A failure to read it is logged and that attempt's
 * alerts are dropped while the recount itself succeeds; before #5714 the
 * recount read it at the start, so the failure failed the event and it was
 * retried. This is how the held-alert sender (`withHeldFloorAlerts`) already
 * behaves, and a later sync of the note decides the payment again.
 *
 * #3911: a last decision's unconfirmed-paid-status alert goes first. It needs
 * no club format, so a failure to read one never drops it.
 */
export async function sendLastDecisionFloorAlerts(decisions: readonly DecidedFloorAlerts[]): Promise<void> {
  const decided = lastPerPayment(decisions);
  for (const decision of decided) if (decision.paidStatusAlert) await sendPaidStatusUnconfirmedAlert(decision.paidStatusAlert);
  const last = decided.filter((decision) => decision.floorAlert || decision.cardFloorAlert);
  if (last.length === 0) return;
  try {
    const format = await getClubFormat();
    for (const decision of last) {
      if (decision.floorAlert) await sendBankTransferFloorAlert(decision.floorAlert, format);
      if (decision.cardFloorAlert) await sendCardLedgerFloorAlert(decision.cardFloorAlert, format);
    }
  } catch (err) {
    logger.error({ err, paymentIds: last.map((decision) => decision.paymentId) }, "Failed to send the recount's floor alerts (#5714)");
  }
}
