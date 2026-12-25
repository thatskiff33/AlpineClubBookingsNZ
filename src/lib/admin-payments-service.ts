import { invalidAmountMessage } from "@/lib/amount-field-copy";
import type { ClubFormat } from "@/lib/club-format";
import { exactContains } from "@/lib/prisma-exact-prefix";
import { readRefundsAndCreditsOwed } from "@/lib/refunds-and-credits-owed";
import type { PaymentStatus, PaymentTransactionKind, Prisma } from "@prisma/client";
import { BOOKING_ISSUED_CREDIT_TYPES, bookingNetAppliedCreditCents, keptAppliedCreditCents } from "@/lib/member-credit-booking-rows";
import { z } from "zod";
import {
  buildXeroActivityByRecord,
  deriveSettlementKind,
  deriveXeroState,
  emptyXeroActivitySummary,
  isXeroInvoiceExpectedPaymentStatus,
  matchesSettlementFilter,
  matchesXeroStateFilter,
  type SettlementKind,
  type XeroActivitySummary,
  type XeroState,
} from "@/lib/admin-operational-state";
import { bookingOwner } from "@/lib/booking-owner";
import {
  netCollectedBookingSelect,
  netCollectedCaptureEvidenceSelect,
  netCollectedCardRefundSelect,
  summarizeNetCollectedWithLedgerGap,
} from "@/lib/additional-ledger-gap";
import { getPaymentNetOfRefundsCents } from "@/lib/booking-payment-state";
import { bookingPaymentTaken, type NetCollectedBookingFields, type NetCollectedPaymentRow } from "@/lib/payment-net-collected";
import logger from "@/lib/logger";
import { parseDecimalDollarsToCents } from "@/lib/money-input";
import { prisma } from "@/lib/prisma";
import { readBookingInvoiceEvidenceForPayments } from "@/lib/xero-booking-invoice-evidence";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { readDisputesByBookingId } from "@/lib/stripe-dispute-hold";
import { getCancellationSettlementBreakdown, refundedCentsReturned, type CancellationCreditEntry } from "@/lib/payment-status-display";
import {
  endOfDateOnlyForTimeZone,
  parseDateOnly,
  startOfDateOnlyForTimeZone,
} from "@/lib/date-only";
import { adminPaymentsFilterFields } from "@/lib/admin-payments-query";
import { compareOrdinal } from "@/lib/ordinal-order";

/**
 * An amount filter typed into the payments search box, in integer cents.
 *
 * The string is parsed by the canonical exact parser (#2685) rather than by
 * `parseFloat` arithmetic, and an amount the parser refuses — including one
 * above the int32 cent range the `amountCents` column holds, which used to reach
 * Prisma and fail the whole request with a 500 — becomes an ordinary 400 with a
 * message. Parsing here, in the schema, is what makes the null case impossible
 * downstream: `amountExact`/`amountMin`/`amountMax` are already cents by the
 * time any query is built.
 */
/** The only refusal a well-formed amount can still earn. */
export const AMOUNT_FILTER_RANGE_MESSAGE =
  "That amount is larger than any payment this system can hold.";

export function adminPaymentsQuerySchema(format: ClubFormat) {
  const amountSchema = z
    .string()
    .trim()
    // THE SAME GRAMMAR THE CANONICAL PARSER ENFORCES, not a looser one.
    //
    // `\d+` admitted `"007.50"`, which `parseDecimalDollarsToCents` then refused —
    // so a leading zero fell through to the range message below and told the
    // operator their amount was "outside the supported range", which was not what
    // was wrong with it (#2685 review). Leading zeros stay rejected (owner
    // decision, 14 Aug 2026); what changes is that the refusal now says so.
    .regex(/^(0|[1-9]\d*)(\.\d{1,2})?$/, invalidAmountMessage(format, {
      exampleCents: 12_500,
      refuses: "no currency symbol, thousands separator, or leading zero",
    }))
    .transform((value, ctx) => {
      const cents = parseDecimalDollarsToCents(value);
      if (cents === null) {
        // Reachable only for a well-formed amount above the int32 cent range the
        // `amountCents` column holds — which used to reach Prisma and fail the
        // whole request with a 500. Every other refusal is the grammar's, above.
        ctx.addIssue({
          code: "custom",
          message: AMOUNT_FILTER_RANGE_MESSAGE,
        });
        return z.NEVER;
      }
      return cents;
    });
  return z.object({
    ...adminPaymentsFilterFields,
    amountExact: amountSchema.optional(),
    amountMin: amountSchema.optional(),
    amountMax: amountSchema.optional(),
  }).superRefine((value, ctx) => {
    if (
      value.amountExact === undefined &&
      value.amountMin !== undefined &&
      value.amountMax !== undefined &&
      value.amountMin > value.amountMax
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["amountMax"],
        message: "Amount max must be greater than or equal to amount min",
      });
    }
  });
}

export type AdminPaymentsQuery = z.infer<ReturnType<typeof adminPaymentsQuerySchema>>;

type JsonRouteResult = {
  body: unknown;
  init?: ResponseInit;
};

type PaymentCandidate = {
  id: string;
  bookingId: string;
  amountCents: number;
  source: string;
  reference: string | null;
  status: string;
  stripePaymentIntentId: string | null;
  xeroInvoiceId: string | null;
  xeroInvoiceNumber: string | null;
  refundedAmountCents: number;
  additionalAmountCents: number;
  additionalPaymentStatus: string | null;
  updatedAt: Date;
  transactions: Array<{ updatedAt: Date; kind: PaymentTransactionKind; status: PaymentStatus; amountCents: number }>;
  dashboardRefundAnswers: NetCollectedPaymentRow["dashboardRefundAnswers"];
  refunds: Array<{ updatedAt: Date } & NetCollectedPaymentRow["refunds"][number]>; // activity; card-refund net-out
  recoveryOperations: NetCollectedPaymentRow["recoveryOperations"];
  _count: NetCollectedPaymentRow["_count"]; // #3372: Net Collected's capture evidence
  booking: {
    id: string;
    status: string;
    checkIn: Date;
    deletedAt: Date | null;
    member: {
      id: string;
      firstName: string;
      lastName: string;
      email: string;
    } | null;
    // #3369: the owner may be an Organisation; bookingOwner() reads both.
    organisation: { name: string; email: string | null } | null;
    // #3372: the Net Collected rule's rows, widened by the chip's description.
    creditsFromCancellation: Array<
      NetCollectedBookingFields["creditsFromCancellation"][number] & { description: string | null }
    >;
  } & Pick<NetCollectedBookingFields, "creditsApplied" | "manualRefundTasks" | "organiserSettled" | "parentBookingId">;
};

type EnrichedPaymentCandidate = PaymentCandidate & {
  latestActivityAt: Date;
  xeroActivity: XeroActivitySummary;
  xeroState: XeroState;
  settlementKind: SettlementKind;
  /** ALP-941: `bookingPaymentTaken`'s answer, for the screen's status badge. */
  paymentTaken: boolean;
  /** ALP-1001: the credit applied to the booking, net (`bookingNetAppliedCreditCents`), for the badge's no-payment wording. */
  appliedCreditCents: number;
};

function jsonResult(body: unknown, init?: ResponseInit): JsonRouteResult {
  return { body, init };
}

/**
 * The activity window's bounds, in the CLUB's civil day (CT-4, #2870;
 * `INV-CONFIG-002`).
 *
 * NARROW, DECLARED `src/lib` EXCEPTION, and the reason is that this is one half
 * of a value whose other half moved. `admin/payments/page.tsx` seeds the default
 * "last updated to" from `clubTime.today()` — the club's PERSISTED zone — and
 * these two functions closed the same window at midnight/23:59:59.999 in
 * `APP_TIME_ZONE`, which is the build's `TZ` and not the club's setting. For a
 * club six hours behind an Auckland-defaulted build, every payment updated after
 * about 06:00 club time fell out of the officer's DEFAULT view while the date
 * box still read the correct date — an invisible truncation of roughly eighteen
 * hours. Both bounds are affected, not only the upper one.
 *
 * The zone is resolved ONCE per request, in {@link listAdminPayments}, and so
 * are the two bounds: reading the zone per row would issue a database query
 * inside a filter callback, and re-projecting the bound per row would rebuild an
 * `Intl` formatter for every payment in the page.
 *
 * WHICH READER, AND THE HONEST REASON. It is `club-time-zone-runtime`, not
 * `club-time/server`. The latter carries `import "server-only"`, which throws at
 * import time under anything but the `react-server` condition — including a
 * `tsx` operator script, which cannot be told apart from a client component.
 * `listAdminPayments` has two consumers: the admin payments route, and
 * `diagnostics/tools/packs/finance-evidence.ts`. The diagnostics tree IS already
 * reached from a CLI (`scripts/diagnostics/generate-knowledge-bundle.ts` imports
 * `src/lib/diagnostics/knowledge/**` under `tsx`), but that pack file is not on
 * that script's graph today.
 *
 * MEASURED rather than asserted, because an earlier revision of this comment
 * claimed the reachability as a current fact and it is not one: swapping this
 * import for `club-time/server` leaves `cli-server-only-reach-census.test.ts`
 * green on all four of its tests. So this is a cheap hedge against an import
 * edge that does not exist yet, not a live constraint — and the cost of the
 * hedge is one un-memoised settings read per request, against the one read a
 * request already makes here.
 *
 * The INCLUSIVE upper-bound shape is unchanged (`endOfDateOnlyForTimeZone` is
 * the millisecond before the next day): the comparison below is `>`, so
 * narrowing it to the kernel's half-open boundary here would silently drop the
 * final millisecond of the window.
 *
 * `null` FOR "NO BOUND", and never for "a bound we could not resolve a zone
 * for". The two are one decision here — the zone is read exactly when a bound is
 * present — which is why the window is built in one place rather than as a pair
 * of conditions in the filter that a later edit could drift apart. A
 * `Date(NaN)`, which an unparseable day still produces, compares false against
 * everything and so keeps the row: the long-standing behaviour of these bounds,
 * unchanged.
 */
function activityWindowBounds(
  activityFrom: string | undefined,
  activityTo: string | undefined,
  timeZone: string | null,
): { readonly from: Date | null; readonly to: Date | null } {
  if (timeZone === null) return { from: null, to: null };
  return {
    from: activityFrom ? startOfDateOnlyForTimeZone(activityFrom, timeZone) : null,
    to: activityTo ? endOfDateOnlyForTimeZone(activityTo, timeZone) : null,
  };
}

function inputDateOnly(date: string) {
  return parseDateOnly(date);
}

/**
 * One row of the page the screen draws: the payment, its candidate's derived
 * facts, and its settlement split. ALP-1001: the split and the "paid,
 * refunded" figure are worked out from the refunded total the row may show as
 * money returned (`refundedCentsReturned`), none when no payment was taken, as
 * the candidate's settlement kind is, so no part of the row names a card
 * refund beside a "No Payment Taken" badge.
 */
function listedPaymentRow<
  P extends { refundedAmountCents: number; booking: { status: string; creditsFromCancellation: CancellationCreditEntry[] } },
  D,
>(
  payment: P,
  candidate: EnrichedPaymentCandidate | undefined,
  { lastUpdatedAt, disputes }: { lastUpdatedAt: Date; disputes: D },
) {
  const paymentTaken = candidate?.paymentTaken ?? false; // every page row is a candidate
  const refundedReturnedCents = refundedCentsReturned({ refundedAmountCents: payment.refundedAmountCents, paymentTaken });
  const cancellationSettlement = getCancellationSettlementBreakdown(refundedReturnedCents, payment.booking.creditsFromCancellation);
  const appliedCreditCents = candidate?.appliedCreditCents ?? 0;
  return {
    ...payment,
    lastUpdatedAt,
    xeroActivity: candidate?.xeroActivity ?? emptyXeroActivitySummary(),
    xeroState: candidate?.xeroState ?? "none",
    settlementKind: candidate?.settlementKind ?? "none",
    paymentTaken,
    appliedCreditCents,
    // ALP-1010: applied credit the cancellation did not return, less this row's own restored line so no cent
    // is on both. The screen shows it; AI apps carry it (`list_payments`); diagnostics does not.
    keptAppliedCreditCents: keptAppliedCreditCents({ bookingStatus: payment.booking.status, appliedCreditCents, restoredCreditCents: cancellationSettlement.restoredAppliedCreditCents }),
    refundedReturnedCents,
    disputes,
    // ALP-721: the screen's card-refund and account-credit split, so an AI app reads the same figures.
    cancellationSettlement,
  };
}

function latestPaymentActivityAt(payment: PaymentCandidate) {
  let latest = payment.updatedAt;

  for (const transaction of payment.transactions) {
    if (transaction.updatedAt > latest) {
      latest = transaction.updatedAt;
    }
  }

  for (const refund of payment.refunds) {
    if (refund.updatedAt > latest) {
      latest = refund.updatedAt;
    }
  }

  return latest;
}

function memberSortValue(payment: PaymentCandidate) {
  return `${bookingOwner(payment.booking).member.lastName} ${bookingOwner(payment.booking).member.firstName}`.toLowerCase();
}

/** What the Settlement column shows; issued cancellation credit is already inside the stored total (`INV-PAY-050`). */
function settlementSortValue(payment: EnrichedPaymentCandidate) {
  const settlement = getCancellationSettlementBreakdown(refundedCentsReturned(payment), payment.booking.creditsFromCancellation);
  return settlement.refundToOriginalMethodCents + settlement.accountCreditCents + settlement.restoredAppliedCreditCents;
}

function compareValues(left: string | number | Date | null, right: string | number | Date | null) {
  const normalizedLeft = left instanceof Date ? left.getTime() : left ?? "";
  const normalizedRight = right instanceof Date ? right.getTime() : right ?? "";

  if (typeof normalizedLeft === "number" && typeof normalizedRight === "number") {
    return normalizedLeft - normalizedRight;
  }

  return String(normalizedLeft).localeCompare(String(normalizedRight));
}

function sortValue(payment: EnrichedPaymentCandidate, sortBy: AdminPaymentsQuery["sortBy"]) {
  switch (sortBy) {
    case "checkIn":
      return payment.booking.checkIn;
    case "member":
      return memberSortValue(payment);
    case "booking":
      return payment.bookingId;
    case "amount":
      // #3340 fix round: NET, because that is what the column renders. Sorting a
      // visibly-net column by its gross figure puts rows in an order the officer
      // can see is wrong wherever a refund exists - the "Amount (net)" header and
      // this expression are one decision. The Amount FILTER stays gross: it is a
      // `where` on a database column, which a net expression cannot be, and the
      // boxes say "Gross amount" for exactly that reason. #3372: the column and
      // this sort read the same per-payment helper, so they cannot drift apart.
      return getPaymentNetOfRefundsCents(payment);
    case "status":
      return payment.status;
    case "stripe":
      return payment.stripePaymentIntentId;
    case "xeroInvoice":
      return payment.xeroInvoiceNumber ?? payment.xeroInvoiceId;
    case "settlement":
      return settlementSortValue(payment);
    case "lastUpdated":
    default:
      return latestPaymentActivityAt(payment);
  }
}

export async function listAdminPayments(query: AdminPaymentsQuery): Promise<JsonRouteResult> {
  const {
    status,
    source,
    xeroState,
    settlement,
    from,
    to,
    lastUpdatedFrom,
    lastUpdatedTo,
    checkInFrom,
    checkInTo,
    search,
    amountExact,
    amountMin,
    amountMax,
    sortBy,
    sortDir,
    page,
    pageSize,
  } = query;
  const activityFrom = lastUpdatedFrom ?? from;
  const activityTo = lastUpdatedTo ?? to;
  // Read once, outside the row loop, and only when a bound is actually in play —
  // see the note on `activityWindowBounds`.
  const activityZone =
    activityFrom || activityTo ? await readClubTimeZoneOutsideRequest() : null;
  const activityWindow = activityWindowBounds(activityFrom, activityTo, activityZone);

  try {
    const where: Prisma.PaymentWhereInput = {};
    if (status !== "all") {
      where.status = status;
    }
    if (source !== "all") {
      where.source = source;
    }

    // `!== undefined`, not truthiness: these are cents now, and a deliberate
    // "$0.00" filter is the falsy value 0 (#2685).
    if (amountExact !== undefined) {
      where.amountCents = amountExact;
    } else if (amountMin !== undefined || amountMax !== undefined) {
      const amountFilter: Prisma.IntFilter = {};
      if (amountMin !== undefined) {
        amountFilter.gte = amountMin;
      }
      if (amountMax !== undefined) {
        amountFilter.lte = amountMax;
      }
      where.amountCents = amountFilter;
    }

    const bookingWhere: Prisma.BookingWhereInput = {};
    if (checkInFrom || checkInTo) {
      const checkInFilter: Prisma.DateTimeFilter = {};
      if (checkInFrom) {
        checkInFilter.gte = inputDateOnly(checkInFrom);
      }
      if (checkInTo) {
        checkInFilter.lte = inputDateOnly(checkInTo);
      }
      bookingWhere.checkIn = checkInFilter;
    }

    const andFilters: Prisma.PaymentWhereInput[] = [];
    if (search) {
      const terms = search.split(/\s+/).filter(Boolean);
      andFilters.push(
        ...terms.map((term) => ({
          OR: [
            { reference: exactContains(term, "insensitive") },
            { bookingId: exactContains(term, "insensitive") },
            { stripePaymentIntentId: exactContains(term, "insensitive") },
            { xeroInvoiceId: exactContains(term, "insensitive") },
            { xeroInvoiceNumber: exactContains(term, "insensitive") },
            {
              booking: {
                is: {
                  member: {
                    is: {
                      OR: [
                        { firstName: exactContains(term, "insensitive") },
                        { lastName: exactContains(term, "insensitive") },
                        { email: exactContains(term, "insensitive") },
                      ],
                    },
                  },
                },
              },
            },
            // #3369: a school's payment is found by the school's name. Its own
            // ARM, not a key beside `member` in the same filter: the two arms
            // would be ANDed, and `Booking_owner_exactly_one` means no booking
            // can satisfy both, so an officer searching any name would have got
            // nothing. Per term, like every other arm in this list — this
            // surface already lets one term match a reference and another a
            // name, unlike the bookings list, which picks one party for the
            // whole search.
            {
              booking: {
                is: {
                  organisation: {
                    is: {
                      OR: [
                        { name: exactContains(term, "insensitive") },
                        { email: exactContains(term, "insensitive") },
                      ],
                    },
                  },
                },
              },
            },
          ],
        }))
      );
    }

    if (Object.keys(bookingWhere).length > 0) {
      where.booking = { is: bookingWhere };
    }
    if (andFilters.length > 0) {
      where.AND = andFilters;
    }

    const candidates = await prisma.payment.findMany({
      where,
      select: {
        ...netCollectedCaptureEvidenceSelect,
        id: true,
        bookingId: true,
        amountCents: true,
        source: true,
        reference: true,
        status: true,
        stripePaymentIntentId: true,
        xeroInvoiceId: true,
        xeroInvoiceNumber: true,
        refundedAmountCents: true,
        // #3372: `summarizeAdditionalLedgerGap`'s inputs (Reports' check).
        additionalAmountCents: true,
        additionalPaymentStatus: true,
        updatedAt: true,
        transactions: {
          select: { updatedAt: true, kind: true, status: true, amountCents: true },
        },
        // #3372 (7 Oct 2026): card refunds not yet paid, and the refunds that net them.
        recoveryOperations: netCollectedCardRefundSelect.recoveryOperations,
        dashboardRefundAnswers: netCollectedCardRefundSelect.dashboardRefundAnswers,
        refunds: { orderBy: netCollectedCardRefundSelect.refunds.orderBy, select: { updatedAt: true, ...netCollectedCardRefundSelect.refunds.select } },
        booking: {
          select: {
            id: true,
            checkIn: true,
            // #3372: the Net Collected booking fields shared by all four surfaces.
            ...netCollectedBookingSelect,
            // Credit ISSUED from the booking only (#3791): a review's give-back
            // of applied credit names the booking as its source too, and is not
            // a settlement of it. Kept credit loses nothing (`cancelledBookingKeptCreditCents`).
            creditsFromCancellation: {
              where: { type: { in: [...BOOKING_ISSUED_CREDIT_TYPES] } },
              select: {
                ...netCollectedBookingSelect.creditsFromCancellation.select,
                description: true,
              },
            },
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
          },
        },
      },
    });

    const candidatePaymentIds = candidates.map((payment) => payment.id);
    // #3372 (owner, 7 Oct 2026): Refunds owed / Credits owed, club-wide as at today.
    const [activityOperations, invoiceEvidence, owed] = await Promise.all([
      candidatePaymentIds.length
        ? prisma.xeroSyncOperation.findMany({
            where: {
              localModel: "Payment",
              localId: { in: candidatePaymentIds },
            },
            select: {
              id: true,
              status: true,
              localModel: true,
              localId: true,
              createdAt: true,
            },
            orderBy: { createdAt: "desc" },
          })
        : Promise.resolve([]),
      // #3467: "is there an invoice" is the one evidence rule, read in its set
      // form — the payment's stored id, else an active PRIMARY_INVOICE link.
      readBookingInvoiceEvidenceForPayments(candidates),
      readRefundsAndCreditsOwed(),
    ]);
    const activityByRecord = buildXeroActivityByRecord(activityOperations);

    const filteredCandidates = candidates
      .map((payment): EnrichedPaymentCandidate => {
        // ALP-941 (`INV-SSOT`): the one rule the booking page asks, from the
        // capture evidence this query already loads for Net Collected.
        const paymentTaken = bookingPaymentTaken({ ...payment.booking, payment }) !== null;
        const xeroActivity =
          activityByRecord.get(`Payment:${payment.id}`) ?? {
            failed: 0,
            partial: 0,
            pending: 0,
            latestOperationId: null,
            latestOperationStatus: null,
            latestOperationAt: null,
          };
        const invoiceLinked = invoiceEvidence.get(payment.id)?.exists ?? false;

        return {
          ...payment,
          latestActivityAt: latestPaymentActivityAt(payment),
          xeroActivity,
          xeroState: deriveXeroState({
            invoiceExpected: isXeroInvoiceExpectedPaymentStatus(payment.status),
            invoiceLinked,
            activity: xeroActivity,
          }),
          // ALP-1001: a payment that took no money is never a card refund; ALP-1009: nor is one not paid by card.
          settlementKind: deriveSettlementKind({
            refundedAmountCents: payment.refundedAmountCents,
            credits: payment.booking.creditsFromCancellation,
            paymentTaken, paymentSource: payment.source,
          }),
          paymentTaken,
          appliedCreditCents: bookingNetAppliedCreditCents(payment.booking.creditsApplied),
        };
      })
      .filter((payment) => {
        if (
          activityWindow.from !== null &&
          payment.latestActivityAt < activityWindow.from
        ) {
          return false;
        }
        if (
          activityWindow.to !== null &&
          payment.latestActivityAt > activityWindow.to
        ) {
          return false;
        }
        if (!matchesXeroStateFilter(payment.xeroState, xeroState)) {
          return false;
        }
        if (!matchesSettlementFilter(payment.settlementKind, settlement)) {
          return false;
        }
        return true;
      })
      .sort((left, right) => {
        const direction = sortDir === "asc" ? 1 : -1;
        const primary =
          compareValues(sortValue(left, sortBy), sortValue(right, sortBy)) * direction;
        if (primary !== 0) {
          return primary;
        }
        return compareOrdinal(left.id, right.id);
      });

    const total = filteredCandidates.length;
    const pageCandidates = filteredCandidates.slice((page - 1) * pageSize, page * pageSize);
    const pageIds = pageCandidates.map((payment) => payment.id);
    const activityByPaymentId = new Map(
      pageCandidates.map((payment) => [payment.id, payment.latestActivityAt])
    );
    const filteredCandidateById = new Map(
      filteredCandidates.map((payment) => [payment.id, payment])
    );

    const data = pageIds.length
      ? await prisma.payment.findMany({
          where: {
            id: { in: pageIds },
          },
          include: {
            booking: {
              select: {
                id: true,
                status: true,
                checkIn: true,
                checkOut: true,
                // Issued credit only, as above (#3791).
                creditsFromCancellation: {
                  where: { type: { in: [...BOOKING_ISSUED_CREDIT_TYPES] } },
                  select: {
                    amountCents: true,
                    description: true,
                    // The restore test reads both (`isCancellationCreditRestoreRow`).
                    type: true,
                    restoredFromBookingId: true,
                  },
                },
                member: {
                  select: { id: true, firstName: true, lastName: true, email: true },
                },
                // #3369: the owner may be an Organisation; bookingOwner() reads both.
                organisation: { select: { name: true, email: true } },
              },
            },
          },
        })
      : [];

    const disputesByBookingId = await readDisputesByBookingId(prisma, data.map((payment) => payment.bookingId)); // #4911 (`INV-PAY-154`): the dispute marker

    const dataById = new Map(data.map((payment) => [payment.id, payment]));
    const orderedData = pageIds
      .map((id) => dataById.get(id))
      .filter((payment): payment is (typeof data)[number] => Boolean(payment))
      .map((payment) =>
        listedPaymentRow(payment, filteredCandidateById.get(payment.id), {
          lastUpdatedAt: activityByPaymentId.get(payment.id) ?? payment.updatedAt,
          disputes: disputesByBookingId.get(payment.bookingId) ?? [],
        }),
      );

    // #3372: "Net Collected" (once gross "Total Revenue", #773) is net over
    // captured payments in the one booking scope (owner decision A), by
    // `summarizeCollectedCash` as on the dashboard and Reports. `refundedCents`
    // is money returned over every matched row; the tiles are not a subtraction of one another.
    // The ledger-gap check is Reports' (#2408), over the payments the tile counts.
    const { collected, ledgerGap } = summarizeNetCollectedWithLedgerGap(filteredCandidates);
    const summary = {
      netCollectedCents: collected.netCollectedCents,
      ...owed, // refundsOwedCents, creditsOwedCents
      refundedCents: filteredCandidates.reduce((sum, payment) => sum + refundedCentsReturned(payment), 0),
      count: filteredCandidates.length,
      additionalLedgerGapCents: ledgerGap.additionalLedgerGapCents,
      additionalLedgerGapBookings: ledgerGap.additionalLedgerGapBookings,
    };

    return jsonResult({
      data: orderedData,
      total,
      page,
      pageSize,
      summary,
    });
  } catch (err) {
    logger.error({ err }, "Error fetching payments");
    return jsonResult({ error: "Failed to fetch payments" }, { status: 500 });
  }
}
