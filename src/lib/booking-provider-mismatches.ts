import type { BookingStatus, PaymentSource } from "@prisma/client";
import { bookingOwner } from "@/lib/booking-owner";
import { loadEffectiveModuleFlags } from "@/lib/module-settings";
import { prisma } from "@/lib/prisma";
import { getWaitlistOfferEmailDeliveries } from "@/lib/waitlist-offer-email-visibility";
import { readBookingInvoiceEvidence } from "@/lib/xero-booking-invoice-evidence";
import { buildXeroRecordActivityUrl } from "@/lib/xero-record-links";
import {
  getBookingInvoiceSyncFault,
  type BookingInvoiceSyncFault,
} from "@/lib/booking-invoice-sync-status";
import { adminAnchorHref, adminHref } from "@/lib/admin-hubs";
import { findResolvedBookingInvoiceCreate } from "@/lib/xero-resolved-in-xero-fences";
import { readRefundCreditNoteGap } from "@/lib/xero-refund-credit-note-gap";
import { isRefundNoteGapPayment, refundNoteGapStanding } from "@/lib/xero-refund-note-gap-standing";
import { explainXeroFailure } from "@/lib/xero-failure-explanation";
import { XERO_WRITE_UNANSWERED_ERROR_CODE } from "@/lib/xero-operation-error-codes";

/**
 * Issue #1089: per-booking provider-mismatch surfacing. The aggregate views
 * of these states already exist on /admin/stuck-states (xero-missing-invoices,
 * xero-refunds-missing-credit-notes, waitlist-offer-email-failures); this
 * answers the same questions for the one booking an admin is looking at, so
 * the mismatch is visible without scanning the dashboard.
 *
 * Read-only: detection mirrors the stuck-state queries and makes no provider
 * calls. For refund credit notes that is literal: which payments are asked
 * (`isRefundNoteGapPayment`) and how the measured gap reads
 * (`refundNoteGapStanding`) are the missing-notes list's own rule, in
 * `xero-refund-note-gap-standing.ts`.
 */

type BookingProviderMismatchId =
  | "xero-invoice-sync-failed"
  | "xero-invoice-pending"
  | "xero-credit-note-pending"
  | "xero-credit-note-voided"
  | "xero-resolved-in-xero"
  | "waitlist-offer-email-failed";

/**
 * One admin warning line: what is out of step, and the one link that leads to
 * fixing it.
 *
 * Generic over its id so a producer declares exactly the ids it can return.
 */
export interface BookingWarningRow<Id extends string = string> {
  id: Id;
  label: string;
  description: string;
  href: string;
  linkLabel: string;
}

/** Provider state disagreeing with local state (#1089). */
export type BookingProviderMismatch =
  BookingWarningRow<BookingProviderMismatchId>;

type MismatchBooking = {
  id: string;
  status: BookingStatus;
  deletedAt: Date | null;
  waitlistOfferedAt: Date | null;
  waitlistOfferExpiresAt: Date | null;
  // #2258: a deliberately-silenced booking is not a delivery failure — unless
  // it is sitting on a live offer, which needs the expiry to detect.
  noEmails: boolean;
  member: { email: string } | null;
  /** #3369: the owner may be an Organisation; `bookingOwner()` reads both. */
  organisation: { name: string; email: string | null } | null;
  payment: {
    id: string;
    source: PaymentSource;
    refundedAmountCents: number;
    xeroInvoiceId: string | null;
  } | null;
};

type BookingProviderMismatchDb = {
  booking: {
    findUnique(args: unknown): Promise<unknown>;
  };
};

export interface BookingProviderMismatchDependencies {
  db: BookingProviderMismatchDb;
  loadEffectiveModuleFlags: typeof loadEffectiveModuleFlags;
  getWaitlistOfferEmailDeliveries: typeof getWaitlistOfferEmailDeliveries;
  getBookingInvoiceSyncFault: typeof getBookingInvoiceSyncFault;
  readBookingInvoiceEvidence: typeof readBookingInvoiceEvidence;
  findResolvedBookingInvoiceCreate: typeof findResolvedBookingInvoiceCreate;
  readRefundCreditNoteGap: typeof readRefundCreditNoteGap;
}

const defaultDependencies: BookingProviderMismatchDependencies = {
  db: prisma as unknown as BookingProviderMismatchDb,
  loadEffectiveModuleFlags,
  getWaitlistOfferEmailDeliveries,
  getBookingInvoiceSyncFault,
  readBookingInvoiceEvidence,
  findResolvedBookingInvoiceCreate,
  readRefundCreditNoteGap,
};

/**
 * #3635 (orchestrator decision 2, `INV-INT-025`): the booking page says what
 * the repair tool's info finding says - an officer resolved the operation in
 * Xero, so nothing here will raise the document - instead of "pending", which
 * implies the outbox will catch up. The same fence helpers the enqueues and the
 * health lists read decide it, so the surfaces cannot disagree.
 *
 * `closing` is what the officer is told after "treated as done". The default
 * fits a document the club is owed and does not hold.
 */
function resolvedInXeroRow(
  document: string,
  paymentId: string,
  closing = `The club's records hold no Xero ${document} for it. If the resolve was a mistake, raise it by hand in Xero.`,
): BookingProviderMismatch {
  return {
    id: "xero-resolved-in-xero",
    label: `Xero ${document} resolved by hand`,
    description: `An officer marked this booking's Xero ${document} operation resolved in Xero, so it is treated as done and nothing here will raise it again. ${closing}`,
    href: buildXeroRecordActivityUrl("Payment", paymentId),
    linkLabel: "Review Xero activity",
  };
}

/**
 * A refund note resolved by hand on a payment with no note-eligible cash
 * (`resolved-by-hand-none-owed`). No note is owed, so this must never say
 * "raise it by hand": that would ask an officer for a fictitious note (#2902).
 * Nor does it say the club's records hold no note: coverage is never summed
 * on this path, and the payment can hold a live note for another refund.
 */
const NO_REFUND_NOTE_OWED_CLOSING =
  "The app owes no Xero refund credit note for it: this payment's refunded money went to the member's account credit or was card money the booking's Xero invoice never received. If a note was made by hand in Xero, check it there.";

/**
 * #4278: the stored reason in plain English (`explainXeroFailure`, the same
 * function the Xero screens use), not Xero's raw response. The raw text stays on
 * the Xero activity page this warning links to.
 */
function explainedReason(fault: BookingInvoiceSyncFault): string | null {
  if (!fault.reason) return null;
  const { headline, whatItMeans } = explainXeroFailure({
    code: fault.reasonCode,
    message: fault.reason,
    entityType: "INVOICE",
  });
  return `${headline} ${whatItMeans}`;
}

/**
 * #3001: what the officer looking at this booking is told about its Xero
 * invoice, and what they should do next.
 *
 * WRITTEN FOR A TREASURER, NOT FOR A LOG. Each row answers the same three
 * questions in the same order — what state this booking is in, what the club can
 * see in Xero, and what happens next — because a raw provider exception tells
 * the one person who can fix this nothing they can act on.
 *
 * THE SENTENCE THAT CHANGES MOST IS "DO NOT RAISE A SECOND INVOICE". Where the
 * invoice already reached Xero the remedy inverts, and this class of partial
 * failure has standing operator guidance across this product that says *do not
 * repeat the action* (`docs/guides/xero.md`). A warning that showed a failure
 * beside an unqualified Retry would be walking an officer toward a duplicate
 * invoice in the club's accounts.
 *
 * SO THE LAST SENTENCE AND THE LINK LABEL COME FROM ONE FIELD. `fault.action` is
 * decided once, in the projection, and both are read off it. Nothing here
 * appends "you can retry it" independently of the kind — which is how a row
 * could once read *do not repeat the action … you can retry it* under a button
 * labelled Retry. Where the action is RESOLVE and the recovery engine is what
 * refuses, the refusal printed is the engine's own prose, so the booking page
 * and the Xero operations screen can never tell an officer different things
 * about one row.
 */
function describeBookingInvoiceSyncFault(
  fault: BookingInvoiceSyncFault,
  bookingId: string,
): BookingProviderMismatch {
  const invoice = fault.invoiceNumber
    ? `Invoice ${fault.invoiceNumber}`
    : "The invoice";

  const { label, state } = describeFaultKind(fault, invoice);

  /*
    The reason is `lastErrorMessage`, which `failXeroSyncOperation` put through
    `redactSensitiveText` on the way in — the only provider text on the row that
    has been redacted, and therefore the only one that may be shown to a person
    (`INV-INT-005`). The projection supplies it for a failed row and never for a
    partial one, where it would be the previous attempt's message.
  */
  const next =
    fault.action.type === "RETRY"
      ? "You can retry it from this booking's Xero activity."
      : [
          // ALP-1198: nobody knows whether it was made, so the officer is told what to do for either answer.
          fault.reasonCode === XERO_WRITE_UNANSWERED_ERROR_CODE && fault.kind === "INVOICE_STATE_UNKNOWN"
            ? "If the invoice is in Xero, resolve it from this booking's Xero activity. If it is not, retry it there."
            : "Resolve it from this booking's Xero activity once you have checked Xero.",
          fault.action.engineReason,
        ]
          .filter(Boolean)
          .join(" ");

  return {
    id: "xero-invoice-sync-failed",
    label,
    description: [state, explainedReason(fault), next].filter(Boolean).join(" "),
    href: buildXeroRecordActivityUrl("Booking", bookingId),
    linkLabel:
      fault.action.type === "RETRY"
        ? "Retry from Xero activity"
        : "Resolve from Xero activity",
  };
}

/**
 * The two sentences that differ per kind.
 *
 * MEMBER_NOT_SENT_INVOICE is three faults wearing one name, and they want three
 * different things from an officer. The middle one is the reason this is split
 * at all: when the booking's "No emails" switch could not be READ, telling an
 * officer to send the invoice from Xero can email a booking the club silenced —
 * the conflation this codebase calls money-adjacent. The switch has to be read
 * first, and the copy says so.
 */
function describeFaultKind(
  fault: BookingInvoiceSyncFault,
  invoice: string,
): { label: string; state: string } {
  switch (fault.kind) {
    case "INVOICE_NOT_RAISED":
      return {
        label: "No Xero invoice for this booking",
        state:
          "Raising this booking's invoice in Xero failed, and the club has no invoice recorded against it, so nothing is asking the member to pay. The booking itself is unchanged — it has not been cancelled, and no money has moved.",
      };
    case "INVOICE_STATE_UNKNOWN":
      return {
        label: "Check Xero: this booking's invoice was left mid-flight",
        state:
          "This booking's invoice operation stopped part-way and never reported what happened, so the club cannot tell from here whether Xero holds an invoice for it. Check Xero for an invoice against this booking BEFORE doing anything else — if one is there, raising another would double-bill the member. An operation still stuck part-way has to be reset on the Xero operations screen before it can be retried or resolved. The booking itself is unchanged.",
      };
    case "PAYMENT_NOT_RECORDED":
      return {
        label: "Xero has the invoice, but not the payment",
        state: `${invoice} was raised in Xero, but recording the club's payment against it did not finish. Xero may still show it as awaiting payment for money the club already holds, or it may hold a payment it never confirmed. Check the invoice in Xero first: if the payment is on it, resolve the operation instead of retrying it, or the payment could be recorded twice. Do not raise a second invoice.`,
      };
    case "MEMBER_NOT_SENT_INVOICE":
      return describeUnsentInvoice(fault.emailFailureCause, invoice);
    case "PARTLY_COMPLETED":
      return {
        label: "The Xero invoice completed only in part",
        state: `${invoice} reached Xero, but a later step of the same operation did not finish. Do not repeat the action — check the invoice in Xero first.`,
      };
  }
}

/** The three reasons the member never got their invoice, and their three remedies. */
function describeUnsentInvoice(
  cause: Extract<
    BookingInvoiceSyncFault,
    { kind: "MEMBER_NOT_SENT_INVOICE" }
  >["emailFailureCause"],
  invoice: string,
): { label: string; state: string } {
  const raised = `${invoice} was raised in Xero and is correct there`;

  switch (cause) {
    case "NO_EMAILS_UNREADABLE":
      return {
        label: "Xero has the invoice; whether to email it could not be decided",
        state: `${raised}, but the booking's "No emails" switch could not be read, so nothing was sent to the member. CHECK THAT SWITCH FIRST: if it is on, the club has deliberately silenced this booking and the invoice must not be emailed. Do not raise a second invoice.`,
      };
    case "ROLE_UNCONFIRMED":
      return {
        label: "Xero has the invoice; this site is not cleared to email it",
        state: `${raised}, but this installation's role is not confirmed, so nothing was transmitted to the member. Confirm the role under environment safety, then send that one invoice from Xero by hand. Do not raise a second invoice.`,
      };
    case "PROVIDER":
      return {
        label: "Xero has the invoice, but the member was not sent it",
        state: `${raised}, but Xero could not email it to the member, so they may not know what they owe. Send it from Xero by hand. Do not raise a second invoice — the member needs the one that exists.`,
      };
    case null:
      // Recorded before the writer named the cause (#3001). Say what is known
      // and no more, and do not hand out a remedy that fits only two of three.
      return {
        label: "Xero has the invoice, but the member was not sent it",
        state: `${raised}, but sending it to the member did not happen, so they may not know what they owe. Check the operation in Xero activity for what stopped it. Do not raise a second invoice — the member needs the one that exists.`,
      };
  }
}

export async function getBookingProviderMismatches(
  bookingId: string,
  input?: { deps?: Partial<BookingProviderMismatchDependencies> },
): Promise<BookingProviderMismatch[]> {
  const deps = { ...defaultDependencies, ...input?.deps };

  const booking = (await deps.db.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      status: true,
      deletedAt: true,
      waitlistOfferedAt: true,
      waitlistOfferExpiresAt: true,
      noEmails: true,
      member: { select: { email: true } },
      // #3369: the owner may be an Organisation; bookingOwner() reads both.
      organisation: { select: { name: true, email: true } },
      payment: {
        select: {
          id: true,
          source: true,
          refundedAmountCents: true,
          xeroInvoiceId: true,
        },
      },
    },
  })) as MismatchBooking | null;

  if (!booking || booking.deletedAt) {
    return [];
  }

  const modules = await deps.loadEffectiveModuleFlags();
  const mismatches: BookingProviderMismatch[] = [];

  /*
    #3001: the canonical invoice-create operation for this booking. The operation
    is STORED against the payment, but it is found by the booking's own
    correlation key — a booking whose payment row has not been created yet would
    otherwise match nothing here and the page would report all-clear over a
    failed invoice.

    WHO SEES IT: the caller (`booking-detail-admin-tools.ts`) runs this read
    behind `isAdmin` — a FULL ADMIN, not the wider admin-tools audience. A
    booking officer sees the card without this row. That gate is inherited rather
    than introduced here: it covers every provider mismatch, and #3001 preserves
    the existing boundary rather than widening one (the issue's required
    implementation 7). The release note and the operator guide say so plainly.
  */
  const invoiceSyncFault = modules.xeroIntegration
    ? await deps.getBookingInvoiceSyncFault(booking.id)
    : null;

  if (invoiceSyncFault) {
    mismatches.push(
      describeBookingInvoiceSyncFault(invoiceSyncFault, booking.id),
    );
  }

  if (modules.xeroIntegration && booking.payment) {
    /*
      #3001: SUPPRESSED while a real failure is showing. This row says the outbox
      "normally catches up on its own", which is true of a booking still waiting
      and false of one whose operation has already failed — and the two rows
      together would tell an officer both that nothing is wrong yet and that
      something is. The precise row wins.
    */
    if (booking.status === "PAID" && !invoiceSyncFault) {
      /*
        #3467: "is there an invoice" is the one evidence rule — the payment's
        stored id or an active PRIMARY_INVOICE link — not a count of SUCCEEDED
        operations, which answered "no" for an invoice Xero accepted before a
        later step of the same operation failed.
      */
      const evidence = await deps.readBookingInvoiceEvidence(booking.payment);

      if (
        !evidence.exists &&
        (await deps.findResolvedBookingInvoiceCreate(booking.payment.id))
      ) {
        mismatches.push(resolvedInXeroRow("invoice", booking.payment.id));
      } else if (!evidence.exists) {
        mismatches.push({
          id: "xero-invoice-pending",
          label: "Paid, Xero invoice pending",
          description:
            "The money is received, but the club's records hold no Xero invoice for this payment yet. The outbox normally catches up on its own; if it stays pending, check the operation queue for a failure.",
          href: buildXeroRecordActivityUrl("Payment", booking.payment.id),
          linkLabel: "Review Xero activity",
        });
      }
    }

    // The same payments the missing-notes list asks (`isRefundNoteGapPayment`),
    // whether or not the payment already names a refund note: one payment can
    // have several per-refund notes (#1162), so a later refund whose note
    // never arrived shows here as it does on the list. That gate reads the
    // refunded-amount mirror, which counts account credit as well as card
    // refunds (`INV-PAY-050`), so it only decides whether to ask.
    // `refundNoteGapStanding` reads the answer: "pending" only for refunded
    // card cash no note covers, so a cancellation paid wholly to account
    // credit shows nothing. #3635 round 4 (`INV-INT-025`): a refund note an
    // officer raised by hand and resolved covers its recorded amount. The
    // booking says "resolved by hand" only when nothing is left uncovered; a
    // later refund beyond it is still "pending", so the hand-made note never
    // hides it. Done is not absent, so a resolve is reported even where the
    // payment has no note-eligible cash - worded as owing no note.
    const refundNoteGap = isRefundNoteGapPayment(booking.payment)
      ? await deps.readRefundCreditNoteGap({
          id: booking.payment.id,
          bookingId: booking.id,
          refundedAmountCents: booking.payment.refundedAmountCents,
        })
      : null;
    // #6010 (`INV-ADDPAY-069`): said beside "pending" where one refund's note
    // was voided and another's was never raised, not instead of it.
    if (refundNoteGap && refundNoteGap.awaitingOfficerCents > 0) {
      mismatches.push({
        id: "xero-credit-note-voided",
        label: "Refunded, voided credit note needs an answer",
        description:
          "A refund credit note on this booking's payment was voided or retired, and part of the payment's refunds now has no credit note. That may include a refund made after that note. The refunds stay recorded, and the app will not make another note by itself: an officer decides whether one is needed.",
        href: adminAnchorHref("stuck-states", "card-refund-voids"),
        linkLabel: "Open the voided notes list",
      });
    }
    switch (refundNoteGap ? refundNoteGapStanding(refundNoteGap) : "nothing-outstanding") {
      case "note-pending":
        mismatches.push({
          id: "xero-credit-note-pending",
          label: "Refunded, Xero credit note pending",
          description:
            "A Stripe refund has been recorded but the matching Xero credit note has not been created yet, so the accounting ledger is behind the money movement.",
          href: buildXeroRecordActivityUrl("Payment", booking.payment.id),
          linkLabel: "Review Xero activity",
        });
        break;
      case "resolved-by-hand":
        mismatches.push(resolvedInXeroRow("refund credit note", booking.payment.id));
        break;
      case "resolved-by-hand-none-owed":
        mismatches.push(resolvedInXeroRow("refund credit note", booking.payment.id, NO_REFUND_NOTE_OWED_CLOSING));
        break;
      // Said above; and an officer's "none needed" leaves nothing to do.
      case "awaiting-officer":
      case "none-needed":
      case "nothing-outstanding":
        break;
    }
  }

  if (modules.waitlist && booking.status === "WAITLIST_OFFERED") {
    const deliveries = await deps.getWaitlistOfferEmailDeliveries([
      {
        id: booking.id,
        status: booking.status,
        waitlistOfferedAt: booking.waitlistOfferedAt,
        waitlistOfferExpiresAt: booking.waitlistOfferExpiresAt,
        // #2258: a deliberately-silenced booking is not a delivery failure —
        // unless its offer is still live, which the expiry decides.
        noEmails: booking.noEmails,
        member: { email: bookingOwner(booking).member.email },
        organisation: booking.organisation,
      },
    ]);

    if (deliveries.get(booking.id)?.needsOperatorAction) {
      mismatches.push({
        id: "waitlist-offer-email-failed",
        label: "Waitlist offer email needs checking",
        description:
          "A place has been offered, but the offer email is missing, bounced, exhausted its retries, may already have arrived, or was withheld because the booking is set to send no emails — the member may not know their offer is ticking down.",
        href: adminHref("waitlist"),
        linkLabel: "Open waitlist queue",
      });
    }
  }

  return mismatches;
}
