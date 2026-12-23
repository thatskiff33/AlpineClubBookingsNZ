import { getXeroWebhookHealth } from "@/lib/xero-webhook-health";
import type { BookingStatus } from "@prisma/client";
import { bookingOwner } from "@/lib/booking-owner";
import { BOOKING_EXTERNAL_SETTLEMENT_WHERE } from "@/lib/booking-external-settlement";
import { getXeroMemberGroupingSnapshot } from "@/lib/xero-member-grouping-resync";
import {
  contactGroupMismatchTotal,
  type ContactGroupMismatchCounts,
} from "@/lib/xero-contact-group-mismatch-summary";
import { prisma } from "@/lib/prisma";
import { refundNoteUncoveredCents, resolveRefundNoteEligibleCash } from "@/lib/refund-note-eligible-cash";
import { readPaidAnotherWayUncoveredCents } from "@/lib/card-refund-paid-another-way-cash";
import { getFailedXeroOperationOverview } from "@/lib/xero-admin-failures";
import { getTodaysXeroUsageSummary } from "@/lib/xero-api-usage";
import { readBookingInvoiceEvidenceForPayments } from "@/lib/xero-booking-invoice-evidence";
import { getXeroContactLinkMismatchSnapshot } from "@/lib/xero-contact-link-mismatches";
import { findCreditNotesSpentOutsideApp } from "@/lib/xero-credit-note-spent-outside-flag";
import { readXeroTaxHealth, type XeroTaxHealth } from "@/lib/xero-tax-health";
import { countOpenXeroTaxOverrideMismatches } from "@/lib/xero-tax-override-safeguard";
import { readActiveRefundNoteMetadataCentsByPayment } from "@/lib/xero-sync";
import {
  findResolvedBookingInvoiceCreate,
  readCardRefundReversalCentsByPayment,
  readResolvedRefundCreditNoteCoverage,
  sumRefundCreditNoteCoverageCents,
} from "@/lib/xero-resolved-in-xero-fences";
import {
  STALE_PROCESSING_XERO_INBOUND_EVENT_MINUTES,
  STALE_RUNNING_XERO_OPERATION_MINUTES,
  countStaleProcessingXeroInboundEvents,
  countStaleRunningXeroOperations,
} from "@/lib/xero-stale-operations";
import { adminHref } from "@/lib/admin-hubs";
import { REFUND_NOTE_GAP_PAYMENT_WHERE, refundNoteGapStanding } from "@/lib/xero-refund-note-gap-standing";
import { XERO_CRON_JOB_NAMES } from "@/lib/xero-cron-jobs";

const MEMBERSHIP_SYNC_CURSOR_RESOURCE = "MEMBERSHIP_INVOICE_SYNC";

interface MissingXeroInvoiceBooking {
  bookingId: string;
  paymentId: string;
  /** The booking OWNER, or null when it is owned by an Organisation (#3369). */
  memberId: string | null;
  memberName: string;
  memberEmail: string;
  status: "PAID";
  checkIn: string;
  checkOut: string;
  createdAt: string;
}

export interface MissingXeroInvoicesSnapshot {
  count: number;
  bookings: MissingXeroInvoiceBooking[];
}

// Issue #818: a Stripe refund moves money immediately, but the matching Xero
// refund credit note is created best-effort after the fact. Once an invoiced,
// refunded payment has gone this long without xeroRefundCreditNoteId being set,
// the accounting follow-up has almost certainly failed/been dropped rather than
// still being in flight, so it should be surfaced as a local↔Xero divergence.
export const REFUND_CREDIT_NOTE_GRACE_HOURS = 24;

interface RefundMissingCreditNote {
  paymentId: string;
  bookingId: string;
  memberName: string;
  memberEmail: string;
  /** The aggregate settlement mirror (cash + account-credit dispositions). */
  refundedAmountCents: number;
  /**
   * Provider-backed Stripe CASH refund cents (#2902): succeeded PaymentRefund
   * rows, with the pre-ledger legacy fallback — never the raw mirror.
   */
  cashRefundedCents: number;
  // Cash-refunded cents not yet covered by any active refund credit note
  // (#1162, #2902).
  uncoveredCents: number;
  /**
   * #3924 round 8 (`INV-PAY-122`): the part of `uncoveredCents` that is bank
   * cash a "Paid another way" close sent back and its own note does not yet
   * cover. Only that close's note answers it - never a card note.
   */
  paidAnotherWayUncoveredCents: number;
  refundedAt: string;
}

export interface RefundsMissingCreditNotesSnapshot {
  count: number;
  payments: RefundMissingCreditNote[];
}

export interface XeroAdminHealthSnapshot {
  webhookHealth?: Awaited<ReturnType<typeof getXeroWebhookHealth>>;
  unlinkedMembers: {
    count: number;
    href: string;
  };
  failedOperations: {
    count: number;
    legacyCount: number;
  };
  pendingOperations: {
    count: number;
  };
  staleRunningOperations: {
    count: number;
    thresholdMinutes: number;
  };
  staleProcessingInboundEvents: {
    count: number;
    thresholdMinutes: number;
  };
  lastMembershipRefresh: {
    at: string | null;
    lastCronStatus: string | null;
    lastCronStartedAt: string | null;
  };
  missingInvoices: {
    count: number;
  };
  refundsMissingCreditNotes: {
    count: number;
    graceHours: number;
  };
  /**
   * #5234: `count` is every entry the operator must look at — mismatches the
   * re-sync repairs plus information-only entries it never touches — split
   * so each surface can say which is which.
   */
  contactGroupMismatches: ContactGroupMismatchCounts & {
    count: number;
    cacheReady: boolean;
  };
  contactLinkMismatches: {
    count: number;
    cacheReady: boolean;
  };
  /** #4220: credit notes Xero shows spent outside the app while bookings wait to draw on them; derived, no Xero call. */
  creditNotesSpentOutsideApp: { count: number };
  /** #4632: whether Xero still carries the club's tax treatment in force today; not checked when Xero cannot be read. */
  taxTreatment: XeroTaxHealth;
  /** #5208, #5473: flagged invoices and credit notes holding the GST-override pause; zero when the journal's GST is sent. */
  taxOverridePause: { count: number };
  apiBudget: {
    status: "healthy" | "warning" | "critical" | "exhausted" | "unknown";
    usagePercent: number | null;
    totalCalls: number | null;
    failedCalls: number | null;
  };
}

function formatBookingSnapshot(input: {
  id: string;
  createdAt: Date;
  checkIn: Date;
  checkOut: Date;
  status: BookingStatus;
  member: {
    id: string;
    firstName: string;
    lastName: string;
    email: string;
  } | null;
  // #3369: the owner may be an Organisation; bookingOwner() reads both.
  organisation: { name: string; email: string | null } | null;
  payment: {
    id: string;
    xeroInvoiceId: string | null;
  };
}): MissingXeroInvoiceBooking {
  return {
    bookingId: input.id,
    paymentId: input.payment.id,
    memberId: bookingOwner(input).member.id ?? null,
    memberName: `${bookingOwner(input).member.firstName} ${bookingOwner(input).member.lastName}`,
    memberEmail: bookingOwner(input).member.email,
    status: input.status as "PAID",
    checkIn: input.checkIn.toISOString(),
    checkOut: input.checkOut.toISOString(),
    createdAt: input.createdAt.toISOString(),
  };
}

export async function getMissingXeroInvoiceBookings(options?: {
  limit?: number;
}): Promise<MissingXeroInvoicesSnapshot> {
  const candidates = await prisma.booking.findMany({
    where: {
      status: "PAID",
      payment: { isNot: null },
      // B5 (#2262): a manually settled booking (cash / off-Xero bank transfer)
      // is PAID with no invoice BY DESIGN, so it is not "missing" one. Listing
      // it here would invite an admin to mint an awaiting-payment invoice — and
      // email it to the member — for money the club already holds. Admin UX
      // only: the enforcement point is the enqueue choke fence.
      // #5005: nor is an imported free stay. The filter is the fence's own.
      NOT: BOOKING_EXTERNAL_SETTLEMENT_WHERE,
    },
    select: {
      id: true,
      createdAt: true,
      checkIn: true,
      checkOut: true,
      status: true,
      member: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
        },
      },
      // #3369: the owner may be an Organisation; bookingOwner() reads both.
      organisation: { select: { name: true, email: true } },
      payment: {
        select: {
          id: true,
          xeroInvoiceId: true,
        },
      },
    },
    orderBy: [{ checkIn: "desc" }, { createdAt: "desc" }],
  });

  const payments = candidates.flatMap((booking) =>
    booking.payment ? [booking.payment] : [],
  );

  if (payments.length === 0) {
    return { count: 0, bookings: [] };
  }

  /*
    #3467 — "DOES THIS BOOKING HAVE AN INVOICE IN XERO" IS ANSWERED BY ONE RULE,
    AND THIS IS NOT ITS HOME.

    Until #3467 this list asked a different question — "is there a SUCCEEDED
    invoice operation against the booking's payment?" — and so listed as missing
    a booking whose operation FAILED after Xero had accepted the invoice: the
    payment stamp, the credit settlement or the completion write threw, the row
    is FAILED, and the accounts hold the invoice all the same. The treasurer
    chased work that was already done, and a Retry from this list is the
    duplicate-invoice path #3001 exists to close. The booking's own page had
    already stopped misreading this in #3001; the club-wide list had not.

    The rule is the one `xero-booking-invoice-evidence.ts` states and every
    other asker uses (the enqueue fence, the booking page): the payment's stored
    invoice id, or an active `PRIMARY_INVOICE` object link — the two records the
    workflow persists BEFORE it can fail. This list asks the set form of that
    reader, so the two surfaces cannot drift apart again (`INV-SSOT-001`).

    Two things that were true of the old query, and are deliberately gone:

     - The operation row is not read at all, so "should only CREATE operations
       count?" no longer arises. A succeeded UPDATE was evidence only because
       it ran against an invoice the payment already carried the id of — and
       that id is the first signal. A booking is listed only when the club's
       records hold NEITHER an invoice id NOR an active primary-invoice link.
     - It never needed the booking's correlation key. #3001 finds ONE booking's
       operation by that key because a booking whose payment row does not exist
       yet would otherwise match nothing. Here the candidate set is selected BY
       having a payment, and the evidence is keyed by that payment's id, so the
       join the key exists to avoid is not made.
  */
  const evidence = await readBookingInvoiceEvidenceForPayments(payments);

  const unevidenced = candidates.filter(
    (booking) => booking.payment?.id && !evidence.get(booking.payment.id)?.exists,
  );
  // #3635 (`INV-INT-025`): an officer raised the invoice by hand in Xero and
  // resolved the create. "Queue all" from this list would bill the member
  // twice; the enqueue refuses it too, and the repair tool reports it.
  const resolvedPaymentIds = new Set<string>();
  for (const booking of unevidenced) {
    if (await findResolvedBookingInvoiceCreate(booking.payment!.id)) {
      resolvedPaymentIds.add(booking.payment!.id);
    }
  }

  const missingBookings = unevidenced.flatMap((booking) => {
    if (!booking.payment?.id || resolvedPaymentIds.has(booking.payment.id)) {
      return [];
    }

    return [
      booking as typeof booking & {
        payment: { id: string; xeroInvoiceId: string | null };
      },
    ];
  });

  return {
    count: missingBookings.length,
    bookings: (typeof options?.limit === "number"
      ? missingBookings.slice(0, Math.max(1, options.limit))
      : missingBookings
    ).map(formatBookingSnapshot),
  };
}

/**
 * Issue #818: detect refunds whose Xero credit-note follow-up never completed.
 * Local-only signal (no live Xero calls): a Stripe-source payment that was
 * invoiced (xeroInvoiceId set, so a credit note is expected), has been refunded
 * (refundedAmountCents > 0), and has not changed for longer than the grace
 * window. Refunds can settle across several per-delta credit notes (#1162), so
 * rather than a single `xeroRefundCreditNoteId != null` check we compare the
 * refunded amount against the cents already covered by active refund credit
 * notes and flag only the still-uncovered remainder. This surfaces the "money
 * refunded but accounting follow-up failed" divergence the operator can't see.
 *
 * #2902 (INV-PAY-050): the amount compared against coverage is the
 * provider-backed CASH refund evidence (`resolveStripeCashRefundEvidence`),
 * never the raw `refundedAmountCents` mirror. The mirror also counts value
 * held as member account credit, so an account-credit-only cancellation used
 * to read as a missing Stripe cash refund here and the reconciliation
 * self-heal minted a fictitious refund note plus a Stripe-bank payment.
 * Account-credit-only payments now resolve to zero cash and are excluded.
 */
/**
 * How much of a Stripe payment's CASH refund no refund credit note covers
 * (#2902 cash evidence, #3635 round 4). Covered is the active refund-note links
 * PLUS the recorded amounts of notes an officer raised by hand in Xero and
 * resolved (`INV-INT-025`), so a hand-made note is not asked for twice and a
 * later refund beyond it still shows. One home for the self-heal list and the
 * booking page. A resolved note whose amount cannot be read covers nothing
 * here, so the gap stays visible and the enqueue refuses it loudly.
 * `refundNoteGapStanding` is the only standing reading of this gap, for the
 * booking page and the list: all zeros (an account-credit-only cancellation)
 * owes none. The self-heal and the repair tool size their card ask from
 * `uncoveredCents` directly, less the paid-another-way share.
 *
 * A payment with no note-eligible cash measures no cash, no coverage and no
 * gap, so the list and the self-heal leave it out (#2902). It still reports
 * the amount an officer resolved by hand that can be read
 * (`resolvedInXeroCents`), which the booking page says as done with no note
 * owed (`INV-INT-025`: done is not absent). A resolved row whose amount cannot
 * be read is named in `unreadableResolvedOperationIds` and adds nothing to
 * that amount, so the page shows nothing for it; the hardening report
 * (`xero-hardening-report.ts`) is where it shows.
 *
 * #3924 round 8 (`INV-PAY-122`): it also says how much of that gap is the bank
 * cash of "Paid another way" closes their own notes do not yet cover
 * (`paidAnotherWayUncoveredCents`, by the same coverage). A caller that sizes a
 * CARD note takes it off; only each close's own note answers it.
 */
export async function readRefundCreditNoteGap(payment: {
  id: string;
  bookingId: string;
  refundedAmountCents: number;
}): Promise<{
  cashRefundCents: number;
  coveredCents: number;
  resolvedInXeroCents: number;
  uncoveredCents: number;
  paidAnotherWayUncoveredCents: number;
  /**
   * #4328 review: hand-resolved refund-note rows whose amount cannot be read,
   * so `coveredCents` leaves them out. A caller that judges coverage must
   * refuse on any (`sumRefundCreditNoteCoverageCents`' contract).
   */
  unreadableResolvedOperationIds: string[];
  /** #4328: the refunded cents of late captures Xero never received, which no note may answer (`INV-PAY-110`). */
  lateCaptureExcludedCents: number;
  /** #4322: the refunded cents of captures the booking's invoice never received, which no note may answer either (`INV-PAY-110`). */
  neverReceivedExcludedCents: number;
}> {
  // #2902: cash evidence first — an account-credit-only cancellation resolves
  // to zero cash and is excluded before any coverage is summed, so no gap is
  // ever measured for it. #3635 round-3 R1: the cash a note may answer, so a
  // refund of a late capture Xero never received is not a gap - the self-heal
  // must not raise it a day later.
  const { eligibleCashCents, lateCaptureExcludedCents, neverReceivedExcludedCents } = await resolveRefundNoteEligibleCash(payment);
  // Read either way: what an officer resolved by hand is reported even where
  // no note is owed (`INV-INT-025`).
  const resolved = await readResolvedRefundCreditNoteCoverage(payment.id);
  if (eligibleCashCents <= 0) {
    return {
      cashRefundCents: 0,
      coveredCents: 0,
      resolvedInXeroCents: resolved.coveredCents,
      uncoveredCents: 0,
      paidAnotherWayUncoveredCents: 0,
      unreadableResolvedOperationIds: resolved.unreadableOperationIds,
      lateCaptureExcludedCents,
      neverReceivedExcludedCents,
    };
  }
  const coveredCents = await sumRefundCreditNoteCoverageCents(payment.id, resolved);
  const uncoveredCents = refundNoteUncoveredCents(eligibleCashCents, coveredCents);
  return {
    cashRefundCents: eligibleCashCents,
    coveredCents,
    resolvedInXeroCents: resolved.coveredCents,
    uncoveredCents,
    paidAnotherWayUncoveredCents:
      uncoveredCents > 0 ? Math.min(uncoveredCents, await readPaidAnotherWayUncoveredCents(prisma, payment.id)) : 0,
    unreadableResolvedOperationIds: resolved.unreadableOperationIds,
    lateCaptureExcludedCents,
    neverReceivedExcludedCents,
  };
}

export async function getRefundsMissingXeroCreditNotes(options?: {
  limit?: number;
  now?: Date;
}): Promise<RefundsMissingCreditNotesSnapshot> {
  const now = options?.now ?? new Date();
  const graceThreshold = new Date(
    now.getTime() - REFUND_CREDIT_NOTE_GRACE_HOURS * 60 * 60 * 1000,
  );

  const payments = await prisma.payment.findMany({
    where: {
      ...REFUND_NOTE_GAP_PAYMENT_WHERE,
      updatedAt: { lt: graceThreshold },
    },
    select: {
      id: true,
      bookingId: true,
      refundedAmountCents: true,
      updatedAt: true,
      booking: {
        select: {
          member: {
            select: { firstName: true, lastName: true, email: true },
          },
          // #3369: the owner may be an Organisation; bookingOwner() reads both.
          organisation: { select: { name: true, email: true } },
        },
      },
    },
    orderBy: { updatedAt: "asc" },
  });

  // #4936: the candidates only ever grow, so first drop - in one query - every
  // payment its active links' recorded amounts already cover up to the raw
  // `refundedAmountCents` mirror. Safe because the exact reader's eligible cash
  // is capped at that mirror (`resolveStripeCashRefundEvidence`), and its
  // coverage is those links at no less than these amounts plus resolved notes
  // (not clamped there; this assumes, as every enqueue path guarantees, that a
  // resolved note's recorded amount is never negative), less the live reversal
  // invoices it subtracts
  // (#4369, `INV-PAY-151`) read by the same filter, so such a payment's gap is
  // always 0. Anything the bound cannot settle - a legacy link without a
  // recorded amount, a short sum - still goes through the exact reader below.
  const paymentIds = payments.map((payment) => payment.id);
  const linkedCentsByPayment = await readActiveRefundNoteMetadataCentsByPayment(paymentIds);
  const reversedCentsByPayment = await readCardRefundReversalCentsByPayment(paymentIds);
  const candidates = payments.filter(
    (payment) =>
      Math.max(0, (linkedCentsByPayment.get(payment.id) ?? 0) - (reversedCentsByPayment.get(payment.id) ?? 0)) <
      payment.refundedAmountCents,
  );

  const formatted: RefundMissingCreditNote[] = [];
  for (const payment of candidates) {
    const gap = await readRefundCreditNoteGap(payment);
    if (refundNoteGapStanding(gap) !== "note-pending") {
      continue;
    }
    formatted.push({
      paymentId: payment.id,
      bookingId: payment.bookingId,
      memberName:
        payment.booking && bookingOwner(payment.booking).member
        ? `${bookingOwner(payment.booking).member.firstName} ${bookingOwner(payment.booking).member.lastName}`
        : "Unknown",
      memberEmail: payment.booking
        ? (bookingOwner(payment.booking).member?.email ?? "")
        : "",
      refundedAmountCents: payment.refundedAmountCents,
      cashRefundedCents: gap.cashRefundCents,
      uncoveredCents: gap.uncoveredCents,
      paidAnotherWayUncoveredCents: gap.paidAnotherWayUncoveredCents,
      refundedAt: payment.updatedAt.toISOString(),
    });
  }

  return {
    count: formatted.length,
    payments:
      typeof options?.limit === "number"
        ? formatted.slice(0, Math.max(1, options.limit))
        : formatted,
  };
}

export async function getXeroAdminHealthSnapshot(): Promise<XeroAdminHealthSnapshot> {
  const webhookHealth = await getXeroWebhookHealth();
  const [
    unlinkedMemberCount,
    failedOperationOverview,
    pendingOperationCount,
    staleRunningOperationCount,
    staleProcessingInboundEventCount,
    latestMembershipCursor,
    latestMembershipCron,
    missingInvoices,
    refundsMissingCreditNotes,
    contactGroupMismatches,
    contactLinkMismatches,
    creditNotesSpentOutside,
    taxTreatment,
    taxOverridePauseCount,
    usageSummaryResult,
  ] = await Promise.all([
    prisma.member.count({
      where: {
        active: true,
        xeroContactId: null,
      },
    }),
    getFailedXeroOperationOverview(),
    prisma.xeroSyncOperation.count({
      where: { status: "PENDING" },
    }),
    countStaleRunningXeroOperations(),
    countStaleProcessingXeroInboundEvents(),
    prisma.xeroSyncCursor.findFirst({
      where: {
        resourceType: MEMBERSHIP_SYNC_CURSOR_RESOURCE,
        lastSuccessfulSyncAt: { not: null },
      },
      orderBy: { lastSuccessfulSyncAt: "desc" },
      select: {
        lastSuccessfulSyncAt: true,
      },
    }),
    prisma.cronJobRun.findFirst({
      where: {
        jobName: XERO_CRON_JOB_NAMES.memberships,
      },
      orderBy: { startedAt: "desc" },
      select: {
        startedAt: true,
        status: true,
      },
    }),
    getMissingXeroInvoiceBookings({ limit: 1 }),
    getRefundsMissingXeroCreditNotes({ limit: 1 }),
    getXeroMemberGroupingSnapshot({ limit: 1 }),
    getXeroContactLinkMismatchSnapshot({ limit: 1 }),
    findCreditNotesSpentOutsideApp(prisma),
    readXeroTaxHealth().catch(() => ({ checked: false, problems: [] })),
    countOpenXeroTaxOverrideMismatches(),
    getTodaysXeroUsageSummary()
      .then((summary) => ({
        status: summary.today.budgetStatus,
        usagePercent: summary.today.usagePercent,
        totalCalls: summary.today.totalCalls,
        failedCalls: summary.today.failedCalls,
      }))
      .catch(() => ({
        status: "unknown" as const,
        usagePercent: null,
        totalCalls: null,
        failedCalls: null,
      })),
  ]);

  return {
    webhookHealth,
    unlinkedMembers: {
      count: unlinkedMemberCount,
      href: `${adminHref("members")}?active=true&xeroLinked=false`,
    },
    failedOperations: {
      count: failedOperationOverview.activeFailedCount,
      legacyCount: failedOperationOverview.legacyFailedCount,
    },
    pendingOperations: {
      count: pendingOperationCount,
    },
    staleRunningOperations: {
      count: staleRunningOperationCount,
      thresholdMinutes: STALE_RUNNING_XERO_OPERATION_MINUTES,
    },
    staleProcessingInboundEvents: {
      count: staleProcessingInboundEventCount,
      thresholdMinutes: STALE_PROCESSING_XERO_INBOUND_EVENT_MINUTES,
    },
    lastMembershipRefresh: {
      at: latestMembershipCursor?.lastSuccessfulSyncAt?.toISOString() ?? null,
      lastCronStatus: latestMembershipCron?.status ?? null,
      lastCronStartedAt: latestMembershipCron?.startedAt?.toISOString() ?? null,
    },
    missingInvoices: {
      count: missingInvoices.count,
    },
    refundsMissingCreditNotes: {
      count: refundsMissingCreditNotes.count,
      graceHours: REFUND_CREDIT_NOTE_GRACE_HOURS,
    },
    contactGroupMismatches: {
      // Parity with the retired age-tier snapshot: information-only entries
      // (parked members in managed groups, never written to) count toward the
      // surfaced total so the operator still sees them (owner decision, #5234).
      count: contactGroupMismatchTotal({
        resyncCount: contactGroupMismatches.mismatchCount,
        reviewByHandCount: contactGroupMismatches.informationalCount,
      }),
      resyncCount: contactGroupMismatches.mismatchCount,
      reviewByHandCount: contactGroupMismatches.informationalCount,
      cacheReady: contactGroupMismatches.cacheReady,
    },
    contactLinkMismatches: {
      count: contactLinkMismatches.count,
      cacheReady: contactLinkMismatches.cacheReady,
    },
    creditNotesSpentOutsideApp: { count: creditNotesSpentOutside.length },
    taxTreatment,
    taxOverridePause: { count: taxOverridePauseCount },
    apiBudget: usageSummaryResult,
  };
}
