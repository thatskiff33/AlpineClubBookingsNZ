/**
 * Membership subscription verification and Xero invoice sync.
 *
 * Determines membership subscription status per season by reading
 * matching Xero invoices, refreshes the cached online-invoice URLs, and
 * provides the cron-side `refreshAllMembershipStatuses` driver that
 * walks the incremental membership-invoice cursor.
 */

import type { Prisma } from "@prisma/client";
import { Invoice, type XeroClient } from "xero-node";
import logger from "@/lib/logger";
import { prisma } from "./prisma";
import { resolveSubscriptionMoneyPostingContext } from "@/lib/member-money/doors";
import { lockChargesCovering, postManualSubscriptionReceiptWhenSettled, reverseManualSubscriptionReceipts, reverseUnsettledSubscriptionReceipts } from "@/lib/subscription-journal-postings";
import { isVoidedXeroInvoice, recordSubscriptionInvoicePayments } from "@/lib/subscription-xero-receipts";
import { clubSeasonYear } from "./financial-year";
import { SEASON_YEAR_MAX, SEASON_YEAR_MIN } from "@/lib/season-year-range";
import { refreshFinancialYearConfig } from "@/lib/financial-year-server";
import { buildXeroInvoiceUrl } from "@/lib/xero-links";
import {
  buildXeroIdempotencyKey,
  completeXeroSyncOperation,
  failXeroSyncOperation,
  startXeroSyncOperation,
} from "@/lib/xero-sync";
import {
  callXeroApi,
  getAuthenticatedXeroClient,
  XeroDailyLimitError,
} from "./xero-api-client";
import { seasonStartMonthOf } from "@/lib/financial-year";
import { clubToday, dateOnlyInstantOf, type CalendarDate } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { UNINVOICED_SEASON_ROW } from "@/lib/member-season-subscription";
import { buildSubscriptionInvoiceMatchOptions, findSubscriptionInvoice, hasStrongSubscriptionInvoiceMatch, isCreditedInFull, type SubscriptionInvoiceMatchOptions } from "@/lib/xero-subscription-invoice-match";
import { determineSubscriptionStatus } from "@/lib/xero-subscription-invoice-status";
import { owesSubscriptionForAccess } from "@/lib/subscription-lockout-facts";
import { syncAgeUpTopUpInvoices, withoutAgeUpTopUpInvoices } from "@/lib/subscription-age-up-sync";
import { hasReleasedVoidedBill, OTHER_SUBSCRIPTION_INVOICE_ROLE } from "@/lib/subscription-cover-facts";
import { membershipFeeInvoices } from "@/lib/xero-booking-invoice-reference";
import { readRetiredOtherInvoiceIds, readVoidedOtherInvoices, recordOtherLiveInvoices, retireVoidedOtherInvoices } from "@/lib/subscription-other-live-invoice";
import { settleVoidedChargesOfRow, settleVoidedChargesOfSeason } from "@/lib/subscription-void-cover-settle";
import {
  lockSubscriptionBillingSeason,
  SUBSCRIPTION_BILLING_SEASON_WAITER_TIMEOUT_MS,
} from "@/lib/subscription-billing-season-lock";
import { enqueueHostingCoverageReevaluationForMember } from "@/lib/adult-member-hosting-review";
import { isHostingCoverageParticipantRetry } from "@/lib/adult-member-hosting-queue-participants";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import { resolveMembershipTypePolicyForMember } from "@/lib/membership-type-policy";
import {
  getXeroSyncCursor,
  getXeroSyncCursorMetadata,
  parseXeroError,
  throttle,
  upsertXeroSyncCursor,
  type XeroSyncCursorMetadata,
} from "./xero-sync-cursors";
import { XERO_CRON_JOB_NAMES } from "./xero-cron-jobs";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MEMBERSHIP_SYNC_CURSOR_RESOURCE = "MEMBERSHIP_INVOICE_SYNC";
const MEMBERSHIP_CURSOR_OVERLAP_MS = 2 * 60 * 1000;
const MEMBERSHIP_SYNC_THROTTLE_MS = 1200;
const XERO_PAGE_SIZE = 100;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type MembershipSubscriptionStatus =
  | "PAID"
  | "UNPAID"
  | "OVERDUE"
  | "NOT_INVOICED"
  | "NOT_REQUIRED";

interface CheckMembershipStatusOptions {
  yearEndMonth?: number;
  changedInvoiceIds?: Set<string>;
  forceRefreshOnlineInvoiceUrl?: boolean;
}

// ---------------------------------------------------------------------------
// Cursor / season helpers
// ---------------------------------------------------------------------------

function getMembershipSyncCursorScope(seasonYear: number): string {
  return `season:${seasonYear}`;
}

function getMembershipSeasonWindow(seasonYear: number, yearEndMonth: number): {
  start: Date;
  end: Date;
} {
  // Season starts on the first of the month after the financial year-end and
  // runs until the instant before the next season starts. Using an exclusive
  // next-season boundary keeps this correct for any year-end month, including
  // 30-day end months and a December (calendar-year) year-end.
  const startMonth = seasonStartMonthOf(yearEndMonth); // 1-12
  const start = new Date(Date.UTC(seasonYear, startMonth - 1, 1, 0, 0, 0, 0));
  const nextStart = new Date(
    Date.UTC(seasonYear + 1, startMonth - 1, 1, 0, 0, 0, 0)
  );
  return { start, end: new Date(nextStart.getTime() - 1) };
}

function buildMembershipInvoiceWhereClause(
  seasonYear: number,
  yearEndMonth: number,
  xeroContactId?: string
): string {
  const startMonth = seasonStartMonthOf(yearEndMonth); // 1-12
  const conditions = [
    `Date >= DateTime(${seasonYear},${startMonth},1)`,
    `Date < DateTime(${seasonYear + 1},${startMonth},1)`,
    `Type=="ACCREC"`,
  ];

  if (xeroContactId) {
    conditions.unshift(`Contact.ContactID=guid("${xeroContactId}")`);
  }

  return conditions.join(" AND ");
}

function didMembershipStatusChange(
  previous:
    | {
        status: string;
        xeroInvoiceId: string | null;
        paidAt: Date | null;
        xeroOnlineInvoiceUrl?: string | null;
      }
    | null,
  next: {
    status: string;
    xeroInvoiceId?: string;
    paidAt?: Date;
    xeroOnlineInvoiceUrl?: string | null;
  }
): boolean {
  return (
    !previous ||
    previous.status !== next.status ||
    previous.xeroInvoiceId !== (next.xeroInvoiceId ?? null) ||
    (previous.paidAt?.getTime() ?? null) !== (next.paidAt?.getTime() ?? null) ||
    (previous.xeroOnlineInvoiceUrl ?? null) !==
      (next.xeroOnlineInvoiceUrl ?? null)
  );
}

async function listChangedMembershipInvoices(input: {
  xero: XeroClient;
  tenantId: string;
  seasonYear: number;
  /** The club's year-end, resolved by the sweep (#3116). Bounds the Xero query. */
  yearEndMonth: number;
  ifModifiedSince?: Date;
}): Promise<Invoice[]> {
  const invoices: Invoice[] = [];
  let page = 1;
  let hasMore = true;

  while (hasMore) {
    const response = await callXeroApi(
      () =>
        input.xero.accountingApi.getInvoices(
          input.tenantId,
          input.ifModifiedSince,
          buildMembershipInvoiceWhereClause(input.seasonYear, input.yearEndMonth),
          "UpdatedDateUTC ASC",
          undefined,
          undefined,
          undefined,
          undefined,
          page,
          false,
          false,
          undefined,
          false,
          XERO_PAGE_SIZE
        ),
      {
        operation: "getInvoices",
        resourceType: "INVOICE",
        workflow: "refreshAllMembershipStatuses",
        context: `refreshAllMembershipStatuses incremental page ${page}`,
      }
    );

    const pageInvoices = response.body.invoices ?? [];
    invoices.push(...pageInvoices);

    page += 1;
    hasMore = pageInvoices.length === XERO_PAGE_SIZE;
  }

  return invoices;
}

// ---------------------------------------------------------------------------
// Public helpers
// ---------------------------------------------------------------------------

// test seam
export function shouldBackfillMembershipStatus(input: {
  memberUpdatedAt: Date;
  subscription:
    | {
        status: string;
        xeroInvoiceId: string | null;
        updatedAt: Date;
      }
    | null
    | undefined;
}): boolean {
  if (!input.subscription) {
    return true;
  }

  return input.memberUpdatedAt.getTime() > input.subscription.updatedAt.getTime();
}

export async function flushMemberSubscriptionHistory(memberId: string): Promise<{
  seasonYears: number[];
  deletedCount: number;
  deactivatedLinkCount: number;
}> {
  // #3123 / INV-LOCK-004 — the club's day, resolved before the transaction
  // opens. The hosting fan-out inside takes a `Member` row lock and bounds its
  // candidate set on `checkOut >= today`; resolving the club's persisted
  // timezone in there would be a `clubTimeSettings.findUnique` taking a second
  // pooled connection under that lock. The runtime reader, not the server
  // binding: this module is reachable from both a CLI entry point and
  // `instrumentation.node.ts`, where `server-only` is a bare throw at import.
  const clubTodayForFanout = dateOnlyInstantOf(
    clubToday(await readClubTimeZoneOutsideRequest()),
  );
  const outcome = await prisma.$transaction(async (tx) => {
    // ALP-1253: a billing confirm holds its season's key while it finds a row
    // and charges it. Taking the key of every season this member has a row for,
    // oldest first and before anything else here, puts this deletion wholly
    // before or wholly after a confirm. The rows are then read again, because a
    // confirm this waited for may just have billed one.
    const heldSeasons = await tx.memberSubscription.findMany({
      where: { memberId },
      select: { seasonYear: true },
      orderBy: { seasonYear: "asc" },
    });
    for (const { seasonYear } of heldSeasons) {
      await lockSubscriptionBillingSeason(tx, seasonYear);
    }
    const subscriptions = await tx.memberSubscription.findMany({
      where: { memberId, seasonYear: { in: heldSeasons.map(({ seasonYear }) => seasonYear) } },
      select: {
        id: true,
        seasonYear: true,
        manuallyMarkedPaidAt: true,
        // #2147: chargeCoverage is now a list (a released claim is retained
        // alongside a fresh active one). ANY coverage row — active or released —
        // is durable financial history that must survive a contact resync/unlink.
        chargeCoverage: { select: { id: true }, take: 1 },
      },
    });

    if (subscriptions.length === 0) {
      return {
        seasonYears: [],
        deletedCount: 0,
        deactivatedLinkCount: 0,
      };
    }

    // Durable charge coverage is financial history and must never be flushed
    // by a contact resync/unlink. The same holds for a manual mark-paid row
    // (#1944): it records a real cash payment taken outside Xero, so deleting
    // it on link/push/unlink would let a later re-sync recreate NOT_INVOICED
    // and the billing sweep re-invoice a member who already paid. Only
    // legacy/unbilled derived rows are reset.
    const subscriptionIds = subscriptions
      .filter(
        (subscription) =>
          subscription.chargeCoverage.length === 0 && !subscription.manuallyMarkedPaidAt
      )
      .map((subscription) => subscription.id);
    const seasonYears = Array.from(
      new Set(subscriptions.map((subscription) => subscription.seasonYear))
    ).sort((left, right) => right - left);

    // A manual paid mark takes no season key, so one can land after that read: the delete
    // asks again and keeps that row, and a row still here keeps its Xero link (ALP-1264).
    const deletedSubscriptions = subscriptionIds.length > 0 ? await tx.memberSubscription.deleteMany({
      where: { id: { in: subscriptionIds }, manuallyMarkedPaidAt: null },
    }) : { count: 0 };
    const kept = deletedSubscriptions.count < subscriptionIds.length ? await tx.memberSubscription.findMany({
      where: { id: { in: subscriptionIds } }, select: { id: true },
    }) : [];
    const goneIds = subscriptionIds.filter((id) => !kept.some((row) => row.id === id));
    const deactivatedLinks = goneIds.length > 0 ? await tx.xeroObjectLink.updateMany({
      where: { localModel: "MemberSubscription", localId: { in: goneIds }, active: true },
      data: { active: false },
    }) : { count: 0 };

    if (deletedSubscriptions.count > 0) {
      await enqueueHostingCoverageReevaluationForMember(
        memberId,
        tx,
        clubTodayForFanout,
        { cause: "SYSTEM_CHANGE" },
      );
    }

    return {
      seasonYears,
      deletedCount: deletedSubscriptions.count,
      deactivatedLinkCount: deactivatedLinks.count,
    };
  }, { timeout: SUBSCRIPTION_BILLING_SEASON_WAITER_TIMEOUT_MS });
  if (outcome.deletedCount > 0) {
    await settleHostingCoverageAfterCommit({ limit: 50 });
  }
  return outcome;
}

export async function syncMemberSubscriptionHistoryForLinkedContact(
  memberId: string,
  options?: {
    seasonYears?: number[];
    yearEndMonth?: number;
    forceRefreshOnlineInvoiceUrl?: boolean;
  }
): Promise<{
  seasonYears: number[];
  syncedCount: number;
  results: Array<{
    seasonYear: number;
    status: MembershipSubscriptionStatus;
    xeroInvoiceId?: string;
    paidAt?: Date;
    xeroOnlineInvoiceUrl?: string | null;
  }>;
  errors: Array<{ seasonYear: number; error: string }>;
}> {
  const yearEndMonth = options?.yearEndMonth ?? await refreshFinancialYearConfig();
  const seasonYears = Array.from(
    new Set(
      (options?.seasonYears?.length
        ? options.seasonYears
        : [clubSeasonYear(await readClubTimeZoneOutsideRequest(), undefined, yearEndMonth)]
      ).filter(
        (seasonYear): seasonYear is number =>
          Number.isInteger(seasonYear) &&
          seasonYear >= SEASON_YEAR_MIN && seasonYear <= SEASON_YEAR_MAX
      )
    )
  ).sort((left, right) => right - left);

  const results: Array<{
    seasonYear: number;
    status: MembershipSubscriptionStatus;
    xeroInvoiceId?: string;
    paidAt?: Date;
    xeroOnlineInvoiceUrl?: string | null;
  }> = [];
  const errors: Array<{ seasonYear: number; error: string }> = [];

  for (const seasonYear of seasonYears) {
    try {
      const result = await checkMembershipStatus(memberId, seasonYear, {
        yearEndMonth,
        forceRefreshOnlineInvoiceUrl:
          options?.forceRefreshOnlineInvoiceUrl ?? true,
      });
      results.push({
        seasonYear,
        ...result,
      });
    } catch (error) {
      if (recordLinkedContactSubscriptionSyncError(errors, seasonYear, error)) {
        break;
      }
    }
  }

  return {
    seasonYears,
    syncedCount: results.length,
    results,
    errors,
  };
}

/** Testable error boundary for the linked-contact per-season loop. */
export function recordLinkedContactSubscriptionSyncError(
  errors: Array<{ seasonYear: number; error: string }>,
  seasonYear: number,
  error: unknown,
): boolean {
  if (isHostingCoverageParticipantRetry(error)) {
    throw error;
  }
  errors.push({ seasonYear, error: parseXeroError(error) });
  return error instanceof XeroDailyLimitError;
}

/**
 * #1944 non-clobber write fence for Xero-derived subscription state that does
 * NOT link a real Xero invoice (NOT_REQUIRED / NOT_INVOICED / a matched invoice
 * missing its identifier). A row with manual mark-paid provenance and no Xero
 * invoice link records a cash payment taken outside Xero and must never be
 * downgraded by discovery. checkMembershipStatus reads a guard up front, but
 * multiple Xero round-trips happen between that read and the write, so a manual
 * mark-paid landing mid-sync would be clobbered by a blind upsert. This fence
 * re-applies the guard atomically at write time: the conditional updateMany
 * only touches rows that either carry no manual provenance or carry a real
 * Xero invoice link (Xero is authoritative once an invoice links), and
 * create-if-missing covers the no-row case without racing a concurrent writer.
 * Any row the write does touch has its manual provenance cleared, so a row can
 * never read e.g. "NOT_INVOICED (manual)".
 *
 * Returns the surviving row when the fence blocks the write so callers can
 * report the preserved (manual PAID) state instead of the discarded one.
 */
async function writeXeroDerivedSubscriptionState(input: {
  memberId: string;
  seasonYear: number;
  status: MembershipSubscriptionStatus;
  paidAt?: Date | null;
}): Promise<{
  written: boolean;
  survivingStatus: MembershipSubscriptionStatus;
  survivingPaidAt: Date | null;
  survivingOnlineInvoiceUrl: string | null;
}> {
  // #3123 / INV-LOCK-004 — the club's day, resolved before the transaction
  // opens. The hosting fan-out inside takes a `Member` row lock and bounds its
  // candidate set on `checkOut >= today`; resolving the club's persisted
  // timezone in there would be a `clubTimeSettings.findUnique` taking a second
  // pooled connection under that lock. The runtime reader, not the server
  // binding: this module is reachable from both a CLI entry point and
  // `instrumentation.node.ts`, where `server-only` is a bare throw at import.
  const clubTodayForFanout = dateOnlyInstantOf(
    clubToday(await readClubTimeZoneOutsideRequest()),
  );
  // #4519: resolved before the transaction for the same reason.
  const journal = await resolveSubscriptionMoneyPostingContext();
  const outcome = await prisma.$transaction(async (tx) => {
    const existing = await tx.memberSubscription.findUnique({ where: { memberId_seasonYear: { memberId: input.memberId, seasonYear: input.seasonYear } }, select: { id: true } });
    // The charges before the row, as a mark by hand takes them.
    const heldChargeIds = existing ? await lockChargesCovering(tx, existing.id) : [];
    const data = {
      status: input.status,
      xeroInvoiceId: null,
      xeroInvoiceNumber: null,
      xeroOnlineInvoiceUrl: null,
      paidAt: input.paidAt ?? null,
      manuallyMarkedPaidAt: null,
      manuallyMarkedPaidByMemberId: null,
      manualPaymentNote: null,
    };
    const updated = await tx.memberSubscription.updateMany({
      where: {
        memberId: input.memberId,
        seasonYear: input.seasonYear,
        OR: [{ manuallyMarkedPaidAt: null }, { xeroInvoiceId: { not: null } }],
      },
      data,
    });
    if (updated.count === 0) {
      const created = await tx.memberSubscription.createMany({
        data: [
          { memberId: input.memberId, seasonYear: input.seasonYear, ...data },
        ],
        skipDuplicates: true,
      });
      if (created.count === 0) {
        // A row exists but the fence excluded it: it is manually marked paid
        // with no Xero invoice link (or was created concurrently). Preserve it.
        const surviving = await tx.memberSubscription.findUnique({
          where: {
            memberId_seasonYear: {
              memberId: input.memberId,
              seasonYear: input.seasonYear,
            },
          },
          select: { status: true, paidAt: true, xeroOnlineInvoiceUrl: true },
        });
        if (surviving) {
          return {
            written: false,
            survivingStatus: surviving.status as MembershipSubscriptionStatus,
            survivingPaidAt: surviving.paidAt,
            survivingOnlineInvoiceUrl: surviving.xeroOnlineInvoiceUrl,
          };
        }
      }
    }
    // An exempt member may be the last of a family whose others were marked paid by
    // hand. One who owes again takes that cash back out.
    if (existing && input.status === "NOT_REQUIRED") await postManualSubscriptionReceiptWhenSettled(tx, journal, { subscriptionId: existing.id, heldChargeIds, marking: false });
    else await reverseUnsettledSubscriptionReceipts(tx, journal, { heldChargeIds, actorMemberId: null });
    await enqueueHostingCoverageReevaluationForMember(
      input.memberId,
      tx,
      clubTodayForFanout,
      { cause: "SYSTEM_CHANGE" },
    );
    return {
      written: true,
      survivingStatus: input.status,
      survivingPaidAt: input.paidAt ?? null,
      survivingOnlineInvoiceUrl: null,
    };
  });
  if (outcome.written) {
    await settleHostingCoverageAfterCommit({ limit: 50 });
  }
  return outcome;
}

interface MembershipStatusCheck {
  status: MembershipSubscriptionStatus;
  xeroInvoiceId?: string;
  paidAt?: Date;
  xeroOnlineInvoiceUrl?: string | null;
}

/**
 * One member's season as Xero has it now. However the check ends, a voided bill of
 * theirs is then settled against their other invoices (ALP-1396): the check may
 * have voided it, linked the invoice that covers them, or cleared that one.
 */
export async function checkMembershipStatus(
  memberId: string,
  seasonYear?: number,
  options?: CheckMembershipStatusOptions
): Promise<MembershipStatusCheck> {
  const yearEndMonth = options?.yearEndMonth ?? await refreshFinancialYearConfig();
  const year =
    seasonYear ?? clubSeasonYear(await readClubTimeZoneOutsideRequest(), undefined, yearEndMonth);
  try {
    return await readMembershipStatus(memberId, year, { ...options, yearEndMonth });
  } finally {
    await settleVoidedChargesOfRow({ memberId, seasonYear: year });
  }
}

interface SeasonSearch {
  year: number; matchOptions: SubscriptionInvoiceMatchOptions;
  /** The reference of the row's own live charge while its invoice id is still being saved: that invoice is the member's, though the app raised it. */
  ownReference: string | null;
}

/**
 * The live invoice raised by hand among these, where it is as clearly a subscription as
 * `beside` (a hut fee sharing a code is not). ALP-1396: neither voided, nor one the app
 * raised for somebody's charge or joining fee. `named`, the invoice the row is on, stays
 * in the running while it is voided, so its void is still seen and released first.
 */
async function findHandMadeInvoice(invoices: Invoice[], beside: Invoice, { year, matchOptions, ownReference }: SeasonSearch, named: string | null = null): Promise<Invoice | null> {
  const raisedByApp = await membershipFeeInvoices(invoices);
  const live = findSubscriptionInvoice(
    invoices.filter((invoice) => (isVoidedXeroInvoice(invoice)
      ? named !== null && invoice.invoiceID === named
      : !raisedByApp.has(invoice) || (ownReference !== null && invoice.reference === ownReference))),
    year, matchOptions,
  );
  const isStrong = (invoice: Invoice) => hasStrongSubscriptionInvoiceMatch([invoice], year, matchOptions);
  return live && (isStrong(live) || !isStrong(beside)) ? live : null;
}

/** Those that can still be the season's invoice beside a voided one: Xero shows an invoice credited in full as PAID, but nobody paid it. */
const withoutCreditedInFull = (invoices: Invoice[]) => invoices.filter((invoice) => isVoidedXeroInvoice(invoice) || isCreditedInFull(invoice) !== true);

/**
 * The season invoice among a contact's, for a row no live charge bills. ALP-1396: a voided one, or one the app raised for somebody else, must not hide one raised by hand.
 * One credited in full, PAID in Xero though nobody paid it, is never preferred; beside a voided bill, listed or (ALP-1445) known only to the app, it is out, and no fee sharing a code replaces it.
 */
async function findSeasonInvoice(candidates: Invoice[], row: { id: string; xeroInvoiceId: string | null } | null, search: SeasonSearch): Promise<Invoice | null> {
  const isStrong = (invoices: Invoice[]) => hasStrongSubscriptionInvoiceMatch(invoices, search.year, search.matchOptions);
  const uncredited = withoutCreditedInFull(candidates);
  const credited = candidates.filter((invoice) => !uncredited.includes(invoice));
  const besideVoid = credited.length > 0 && (isStrong(candidates.filter(isVoidedXeroInvoice)) || (row !== null && await hasReleasedVoidedBill(prisma, row.id)));
  const standing = !besideVoid ? candidates : isStrong(credited) ? uncredited.filter((invoice) => isStrong([invoice])) : uncredited;
  const pick = findSubscriptionInvoice(standing, search.year, search.matchOptions);
  const handMade = pick && await findHandMadeInvoice(standing, pick, search, row?.xeroInvoiceId);
  return handMade && isCreditedInFull(handMade) !== true ? handMade : pick;
}

type XeroSession = { xero: XeroClient; tenantId: string };

/**
 * A charge's own invoice, read whole by its id, or else every invoice of the
 * season on the member's contact.
 */
async function fetchCandidateInvoices(
  { xero, tenantId }: XeroSession,
  { memberId, year, yearEndMonth, immutableChargeInvoiceId, xeroContactId }: {
    memberId: string; year: number; yearEndMonth: number; immutableChargeInvoiceId: string | null; xeroContactId: string | null;
  },
): Promise<Invoice[]> {
  const response = immutableChargeInvoiceId
    ? await callXeroApi(
        () =>
          xero.accountingApi.getInvoice(
            tenantId,
            immutableChargeInvoiceId
          ),
        {
          operation: "getInvoice",
          resourceType: "INVOICE",
          workflow: "checkMembershipStatus",
          context: `checkMembershipStatus(${memberId}, immutable charge invoice)`,
        }
      )
    : await callXeroApi(
        () =>
          xero.accountingApi.getInvoices(
            tenantId,
            undefined, // ifModifiedSince
            buildMembershipInvoiceWhereClause(
              year,
              yearEndMonth,
              xeroContactId ?? undefined
            ), // where
            undefined, // order
            undefined, // iDs
            undefined, // invoiceNumbers
            undefined, // contactIDs
            undefined, // statuses
            1, // page
            false // includeArchived
          ),
        {
          operation: "getInvoices",
          resourceType: "INVOICE",
          workflow: "checkMembershipStatus",
          context: `checkMembershipStatus(${memberId})`,
        }
      );
  return response.body.invoices ?? [];
}

/** The invoice's public link: the stored one while nothing about the row has changed, else asked of Xero again. Never a reason to fail the check. */
async function readOnlineInvoiceUrl(
  { xero, tenantId }: XeroSession,
  { existing, matchedInvoiceId, matchedInvoiceNumber, status, force, matchedInvoiceChanged }: {
    existing: { status: string; xeroInvoiceId: string | null; xeroInvoiceNumber: string | null; xeroOnlineInvoiceUrl: string | null; paidAt: Date | null } | null;
    matchedInvoiceId: string | null; matchedInvoiceNumber: string | null; status: ReturnType<typeof determineSubscriptionStatus>;
    force: boolean; matchedInvoiceChanged: boolean;
  },
): Promise<{ onlineInvoiceUrl: string | null; fetched: boolean }> {
  const stored = existing?.xeroInvoiceId === matchedInvoiceId ? existing.xeroOnlineInvoiceUrl ?? null : null;
  const refresh = force || !existing || existing.xeroInvoiceId !== matchedInvoiceId || existing.xeroInvoiceNumber !== matchedInvoiceNumber
    || existing.status !== status.status || (existing.paidAt?.getTime() ?? null) !== (status.paidAt?.getTime() ?? null)
    || (matchedInvoiceChanged && !existing.xeroOnlineInvoiceUrl);
  if (!matchedInvoiceId || !refresh) return { onlineInvoiceUrl: stored, fetched: false };
  try {
    const onlineRes = await callXeroApi(() => xero.accountingApi.getOnlineInvoice(tenantId, matchedInvoiceId), {
      operation: "getOnlineInvoice",
      resourceType: "ONLINE_INVOICE",
      workflow: "checkMembershipStatus",
      context: `getOnlineInvoice(${matchedInvoiceId})`,
    });
    // Reading the first online invoice is what says the response carried
    // one; an empty list leaves the URL as it was, as the length check did (#2800).
    const first = onlineRes.body.onlineInvoices?.[0];
    return { onlineInvoiceUrl: first ? first.onlineInvoiceUrl ?? null : stored, fetched: true };
  } catch {
    // Non-critical: continue without a new URL.
    return { onlineInvoiceUrl: stored, fetched: true };
  }
}

/**
 * Puts the season row on the invoice Xero shows, which outranks a mark by hand, and settles the journal with it.
 * ALP-1396: where that invoice stands beside a void, `release` frees the season in the SAME transaction,
 * so no billing confirm can find the season free with the invoice not yet on it.
 */
async function linkSeasonInvoice(
  { xero, tenantId }: XeroSession,
  { memberId, year, rowId, onOwnCharge, clubDay, release, linked }: {
    memberId: string; year: number; rowId: string | null; clubDay: CalendarDate;
    release: VoidRelease | null;
    /** The invoice is the row's own live charge's, so any other live one it was on is kept (`INV-MONEY-059`). */
    onOwnCharge: boolean;
    linked: { status: MembershipSubscriptionStatus; paidAt?: Date; xeroInvoiceId: string; xeroInvoiceNumber: string | null; xeroOnlineInvoiceUrl: string | null };
  },
): Promise<{ rowId: string; released: VoidReleaseOutcome | null }> {
  const rowIds = rowId && onOwnCharge ? [rowId] : [];
  const voidedInvoiceIds = await readVoidedOtherInvoices({ xero, tenantId }, { rowIds, invoiceId: linked.xeroInvoiceId });
  // #4519: resolved before the transaction (`INV-LOCK-004`).
  const journal = await resolveSubscriptionMoneyPostingContext();
  const goneInvoiceIds = release ? await readGoneInvoiceIds(release) : [];
  const saved = await prisma.$transaction(async (tx) => {
    // The charges before the row, as a mark by hand takes them, so whether a
    // hand-recorded payment stands here cannot change before it is cleared.
    const chargeIds = rowId ? await lockChargesCovering(tx, rowId) : [];
    const released = release && await releaseVoidUnderChargeRows(tx, release, goneInvoiceIds);
    const markedByHand = chargeIds.length > 0 && (await tx.memberSubscription.count({ where: { memberId, seasonYear: year, manuallyMarkedPaidAt: { not: null } } })) > 0;
    await recordOtherLiveInvoices(tx, { rowIds, invoice: { id: linked.xeroInvoiceId, number: linked.xeroInvoiceNumber }, seasonYear: year, voidedInvoiceIds });
    const row = await tx.memberSubscription.upsert({
      where: {
        memberId_seasonYear: { memberId, seasonYear: year },
      },
      update: { ...linked, manuallyMarkedPaidAt: null, manuallyMarkedPaidByMemberId: null, manualPaymentNote: null },
      create: { memberId, seasonYear: year, ...linked },
    });
    // Xero's answer replaces the mark, so the cash it recorded comes out too:
    // left in, Xero's own payment for the same money would be counted beside it.
    if (markedByHand) await reverseManualSubscriptionReceipts(tx, journal, { chargeIds, actorMemberId: null });
    else await reverseUnsettledSubscriptionReceipts(tx, journal, { heldChargeIds: chargeIds, actorMemberId: null });
    // Paid on an invoice of their own, they may be the last of a family whose others were marked by hand.
    if (row.status === "PAID") await postManualSubscriptionReceiptWhenSettled(tx, journal, { subscriptionId: row.id, heldChargeIds: chargeIds, marking: false });
    await enqueueHostingCoverageReevaluationForMember(
      memberId,
      tx,
      // #3123 — the SAME club day the subscription status above was judged
      // against, resolved outside this transaction (`INV-LOCK-004`).
      dateOnlyInstantOf(clubDay),
      { cause: "SYSTEM_CHANGE" },
    );
    return { rowId: row.id, released };
  });
  await settleHostingCoverageAfterCommit({ limit: 50 });
  return saved;
}

/**
 * #2147 (D2 + required change 1): a VOIDED/DELETED Xero invoice must not keep the member
 * locked out or un-billable. Before #2147 determineSubscriptionStatus mapped a voided
 * invoice to UNPAID (read as "locked out"), and the write path re-wrote xeroInvoiceId —
 * so the D1 dedup predicate (skip when xeroInvoiceId is set) would make a voided member
 * permanently un-billable. On observing a void we instead atomically (a) null the
 * subscription's Xero invoice link and set a NOT_INVOICED (un-invoiced, NOT locked-out)
 * status, (b) mark the covering charge VOIDED, and (c) release its coverage claim
 * (bumping voidGeneration) so a fresh preview re-bills with a new idempotency key.
 */
interface VoidBeside {
  voided: Invoice; existing: { id: string; status: string; xeroInvoiceId: string | null } | null;
  release: VoidRelease;
  /** The live invoice raised by hand beside it, which the row goes on as the void is released. */
  standing: Invoice | null;
}

/** What the operation's record says of a released void. */
const releasedVoidPayload = ({ voided, existing }: VoidBeside, { coverageReleased, chargeVoidedId }: VoidReleaseOutcome) => ({
  matchedInvoiceId: voided.invoiceID ?? null,
  matchedInvoiceNumber: voided.invoiceNumber ?? null,
  previousStatus: existing?.status ?? null,
  nextStatus: "NOT_INVOICED",
  voided: true,
  coverageReleased,
  chargeVoidedId,
});

/**
 * Looks once for the live invoice raised by hand beside a matched void. Changes nothing.
 * ALP-1396: one raised before the void is on no later list of changes, so no refresh
 * would come back for it. A charge's own void was read alone (`candidates` null), so the
 * contact's invoices are listed for it: one more call to Xero, and none without a contact,
 * whose list would be the whole club's. Everything is asked of Xero BEFORE the void is
 * released, and the release saves with the invoice found (`linkSeasonInvoice`). If either
 * fails the check fails with the void still holding the season, so nobody can be billed
 * beside the other invoice, and the refresh tries this member again.
 */
async function lookBesideVoid(session: XeroSession, { voided, invoices, candidates, memberId, yearEndMonth, xeroContactId, existing, search }: {
  voided: Invoice; invoices: Invoice[]; candidates: Invoice[] | null; memberId: string; yearEndMonth: number; xeroContactId: string | null;
  existing: VoidBeside["existing"]; search: SeasonSearch;
}): Promise<VoidBeside> {
  const { year } = search;
  // Searched for and not found, or credited in full: the row leaves the invoice it names, as it does when nothing at all is found.
  const namedInvoiceId = existing?.xeroInvoiceId ?? null;
  const named = invoices.find(({ invoiceID }) => invoiceID === namedInvoiceId);
  const isLeft = candidates !== null && namedInvoiceId !== voided.invoiceID && (!named || isCreditedInFull(named) === true);
  const listed = candidates ?? (xeroContactId
    ? await seasonCandidates(await fetchCandidateInvoices(session, { memberId, year, yearEndMonth, immutableChargeInvoiceId: null, xeroContactId }), existing?.id) : []);
  const standing = await findHandMadeInvoice(withoutCreditedInFull(listed), voided, search);
  return {
    voided, existing, standing: standing?.invoiceID ? standing : null,
    release: { subscriptionId: existing?.id ?? null, memberId, seasonYear: year, voidedInvoiceId: voided.invoiceID ?? null, leftInvoiceId: isLeft ? namedInvoiceId : null },
  };
}

/** Releases a void with no live invoice beside it, and returns what the operation records. */
async function releaseVoidAlone(tenantId: string, beside: VoidBeside) {
  // #4519: the invoice's deleted payments come out of the journal first. Once
  // the void is released the season can be billed again, and a bill that
  // replaces one still holding a payment is not posted.
  await recordSubscriptionInvoicePayments({ tenantId, invoice: beside.voided });
  return releasedVoidPayload(beside, await releaseVoidedSubscriptionInvoice(beside.release));
}

/** What a check answers when a mark by hand landed first and was left alone. */
const survivingCheck = (write: Awaited<ReturnType<typeof writeXeroDerivedSubscriptionState>>): MembershipStatusCheck =>
  ({ status: write.survivingStatus, paidAt: write.survivingPaidAt ?? undefined, xeroOnlineInvoiceUrl: write.survivingOnlineInvoiceUrl });

/** A contact's invoices that can be this row's season invoice: none retired for it, and (#5190 PR 3) no age-up top-up. */
async function seasonCandidates(invoices: Invoice[], rowId: string | undefined): Promise<Invoice[]> {
  const retired = await readRetiredOtherInvoiceIds(rowId);
  return withoutAgeUpTopUpInvoices(invoices.filter(({ invoiceID }) => !invoiceID || !retired.has(invoiceID)));
}

async function readMembershipStatus(
  memberId: string,
  year: number,
  options: CheckMembershipStatusOptions & { yearEndMonth: number }
): Promise<MembershipStatusCheck> {
  const { yearEndMonth } = options;
  const member = await prisma.member.findUnique({
    where: { id: memberId },
  });
  if (!member) throw new Error(`Member not found: ${memberId}`);

  // #1944 non-clobber guard: never let Xero discovery downgrade a subscription
  // that was manually marked paid outside the Xero pipeline. The finance:edit
  // manual mark-paid action sets status = PAID with provenance and never creates
  // a Xero invoice, so a manual PAID row carries no xeroInvoiceId. If Xero later
  // links a real subscription invoice to this row (xeroInvoiceId becomes set),
  // this guard no longer fires and Xero is authoritative again, exactly as
  // before. This early return is the fast path (it also avoids spending Xero
  // API budget on a row discovery cannot change); the authoritative protection
  // is the write-time fence in writeXeroDerivedSubscriptionState, which
  // re-applies the same condition atomically at each non-linking write so a
  // manual mark-paid landing mid-sync (after this read, across the Xero
  // round-trips below) is still preserved.
  const manualPaidGuard = await prisma.memberSubscription.findUnique({
    where: { memberId_seasonYear: { memberId, seasonYear: year } },
    select: {
      status: true,
      manuallyMarkedPaidAt: true,
      xeroInvoiceId: true,
      xeroOnlineInvoiceUrl: true,
      paidAt: true,
    },
  });
  if (manualPaidGuard?.manuallyMarkedPaidAt && !manualPaidGuard.xeroInvoiceId) {
    return {
      status: manualPaidGuard.status,
      paidAt: manualPaidGuard.paidAt ?? undefined,
      xeroOnlineInvoiceUrl: manualPaidGuard.xeroOnlineInvoiceUrl,
    };
  }

  // #2149: role carries no subscription exemption — the membership TYPE is the
  // sole authority, consistent with the booking gate and every display surface.
  // Resolve the effective type once (assignment, else the role→default-type
  // fallback): a bare ADMIN/LODGE account resolves to its NOT_REQUIRED built-in
  // type and is written NOT_REQUIRED, while a fee-paying human holding the admin
  // permission carries a REQUIRED type and now correctly syncs their real Xero
  // subscription state instead of being force-reset to NOT_REQUIRED.
  const membershipTypePolicy = await resolveMembershipTypePolicyForMember(
    prisma,
    { memberId, seasonYear: year },
  );

  // #5190: a not-required member takes the SAME NOT_REQUIRED write below.
  const subscriptionRequired = await owesSubscriptionForAccess({
    subscriptionBehavior: membershipTypePolicy?.subscriptionBehavior,
    member,
    seasonRowStatus: manualPaidGuard?.status,
    seasonYear: year, yearEndMonth,
  });

  if (!subscriptionRequired) {
    const write = await writeXeroDerivedSubscriptionState({
      memberId,
      seasonYear: year,
      status: "NOT_REQUIRED",
    });
    if (!write.written) return survivingCheck(write);

    return { status: "NOT_REQUIRED" };
  }

  const existingSubscription = await prisma.memberSubscription.findUnique({
    where: {
      memberId_seasonYear: { memberId, seasonYear: year },
    },
    select: {
      id: true,
      status: true,
      xeroInvoiceId: true,
      xeroInvoiceNumber: true,
      xeroOnlineInvoiceUrl: true,
      paidAt: true,
      // #2147: only the ACTIVE coverage claim (releasedAt IS NULL) drives the
      // immutable charge invoice identity. A released claim's charge invoice was
      // voided and must not be re-fetched — after a void the subscription falls
      // back to contact-scoped discovery.
      chargeCoverage: {
        where: { releasedAt: null },
        take: 1,
        select: {
          charge: {
            select: {
              xeroInvoiceId: true,
              invoiceReference: true,
            },
          },
        },
      },
    },
  });
  const immutableChargeInvoiceId =
    existingSubscription?.chargeCoverage?.[0]?.charge.xeroInvoiceId ?? null;

  // Family-billed subscriptions can be covered by an invoice issued to another
  // member. In that case the covered member does not need their own Xero contact,
  // and contact-scoped discovery would fail to find (and then clear) the durable
  // invoice identity persisted by the subscription billing workflow.
  if (!member.xeroContactId && !immutableChargeInvoiceId) {
    return { status: "NOT_INVOICED" };
  }

  const { xero, tenantId } = await getAuthenticatedXeroClient();
  const correlationKey = buildXeroIdempotencyKey(
    "member",
    memberId,
    "subscription",
    year,
    "fetch",
    "v1"
  );
  const operation = await startXeroSyncOperation({
    direction: "OUTBOUND",
    entityType: "SUBSCRIPTION",
    operationType: "FETCH",
    localModel: "Member",
    localId: memberId,
    correlationKey,
    requestPayload: {
      memberId,
      seasonYear: year,
      xeroContactId: member.xeroContactId,
      immutableChargeInvoiceId,
      changedInvoiceIds: options?.changedInvoiceIds
        ? Array.from(options.changedInvoiceIds)
        : [],
    },
  });

  try {
    // A charge snapshot owns an immutable invoice identity. Fetch that invoice
    // directly, including for non-recipient family members. Legacy subscriptions
    // without charge coverage retain contact-scoped discovery.
    // Built BEFORE the query rather than beside the match, because the query's
    // own season window now derives from the same resolved year-end (#3116).
    // Hoisting it also stops the settings/mapping read happening twice per
    // member on the matching path.
    const matchOptions = await buildSubscriptionInvoiceMatchOptions(yearEndMonth);
    const invoices = await fetchCandidateInvoices({ xero, tenantId }, { memberId, year, yearEndMonth: matchOptions.yearEndMonth, immutableChargeInvoiceId, xeroContactId: member.xeroContactId });

    // Look for subscription invoices matching the season year. Detection
    // criteria (account code, item code, text fallback) are admin-configurable.
    const ownReference = existingSubscription?.chargeCoverage?.[0]?.charge.invoiceReference ?? null;
    const search: SeasonSearch = { year, matchOptions, ownReference: immutableChargeInvoiceId ? null : ownReference };
    const candidates = immutableChargeInvoiceId ? [] : await seasonCandidates(invoices, existingSubscription?.id);
    let subscriptionInvoice = immutableChargeInvoiceId
      ? invoices.find((invoice) => invoice.invoiceID === immutableChargeInvoiceId)
      : await findSeasonInvoice(candidates, existingSubscription, search);

    if (!subscriptionInvoice) {
      const write = await writeXeroDerivedSubscriptionState({
        memberId,
        seasonYear: year,
        status: "NOT_INVOICED",
      });

      await completeXeroSyncOperation(operation, {
        responsePayload: {
          fetchedInvoices: invoices.length,
          previousStatus: existingSubscription?.status ?? null,
          nextStatus: write.survivingStatus,
          matchedInvoiceId: null,
          preservedManualPayment: !write.written,
        },
      });

      if (!write.written) return survivingCheck(write);

      return { status: "NOT_INVOICED" };
    }

    let beside: VoidBeside | null = null;
    if (isVoidedXeroInvoice(subscriptionInvoice)) {
      beside = await lookBesideVoid({ xero, tenantId }, {
        voided: subscriptionInvoice, invoices, candidates: immutableChargeInvoiceId ? null : candidates, memberId, yearEndMonth, xeroContactId: member.xeroContactId, existing: existingSubscription, search,
      });
      if (!beside.standing) {
        await completeXeroSyncOperation(operation, { responsePayload: { fetchedInvoices: invoices.length, ...await releaseVoidAlone(tenantId, beside) } });
        return { status: "NOT_INVOICED" };
      }
      subscriptionInvoice = beside.standing;
    }
    const matchedInvoiceId = subscriptionInvoice.invoiceID ?? null;
    const matchedInvoiceNumber = subscriptionInvoice.invoiceNumber ?? null;

    // The club's calendar day, from the PERSISTED club timezone (INV-CONFIG-002)
    // — never the container's. Read once here, outside the pure judgement below.
    const clubTodayCalendarDate = clubToday(await readClubTimeZoneOutsideRequest());
    const status = determineSubscriptionStatus(subscriptionInvoice, clubTodayCalendarDate);
    const matchedInvoiceChanged = Boolean(
      matchedInvoiceId && options?.changedInvoiceIds?.has(matchedInvoiceId)
    );

    const { onlineInvoiceUrl, fetched: onlineInvoiceFetched } = await readOnlineInvoiceUrl({ xero, tenantId }, {
      existing: existingSubscription, matchedInvoiceId, matchedInvoiceNumber, status,
      force: options?.forceRefreshOnlineInvoiceUrl === true, matchedInvoiceChanged,
    });

    // Update local MemberSubscription record. When a real Xero invoice links
    // (matchedInvoiceId set), Xero is authoritative even over a manual
    // mark-paid that landed mid-sync, and the write clears the manual
    // provenance columns so a row can never read e.g. "UNPAID (manual)"
    // (#1944). In the degenerate case where the matched invoice carries no
    // identifier, nothing links, so the manual-payment write fence applies as
    // for the other non-linking writes.
    let subscriptionRecordId: string | null = null;
    let released: VoidReleaseOutcome | null = null;
    if (matchedInvoiceId) {
      // The voided invoice's deleted payments first, as in `releaseVoidAlone`.
      if (beside) await recordSubscriptionInvoicePayments({ tenantId, invoice: beside.voided });
      // ALP-1343 (`INV-MONEY-059`): a check that began before the invoice worker can save another invoice over the charge's own.
      const onOwnCharge = Boolean((immutableChargeInvoiceId && !beside) || (ownReference && ownReference === subscriptionInvoice.reference));
      ({ rowId: subscriptionRecordId, released } = await linkSeasonInvoice({ xero, tenantId }, {
        memberId, year, rowId: existingSubscription?.id ?? null, onOwnCharge, clubDay: clubTodayCalendarDate, release: beside?.release ?? null,
        linked: {
          status: status.status, paidAt: status.paidAt,
          xeroInvoiceId: matchedInvoiceId, xeroInvoiceNumber: matchedInvoiceNumber, xeroOnlineInvoiceUrl: onlineInvoiceUrl,
        },
      }));
    } else {
      const write = await writeXeroDerivedSubscriptionState({
        memberId,
        seasonYear: year,
        status: status.status,
        paidAt: status.paidAt ?? null,
      });
      if (!write.written) {
        await completeXeroSyncOperation(operation, {
          responsePayload: {
            fetchedInvoices: invoices.length,
            matchedInvoiceId: null,
            matchedInvoiceNumber,
            previousStatus: existingSubscription?.status ?? null,
            nextStatus: write.survivingStatus,
            preservedManualPayment: true,
          },
        });
        return survivingCheck(write);
      }
    }

    // R07 (#4519, `INV-MONEY-061`): the payments on the charge's own invoice, from
    // the full read above, never from the discovery list, whose rows can be partial.
    if (immutableChargeInvoiceId && !beside) await recordSubscriptionInvoicePayments({ tenantId, invoice: subscriptionInvoice });

    await completeXeroSyncOperation(operation, {
      responsePayload: {
        fetchedInvoices: invoices.length,
        ...(beside && released ? { released: releasedVoidPayload(beside, released) } : {}),
        matchedInvoiceId,
        matchedInvoiceNumber,
        previousStatus: existingSubscription?.status ?? null,
        nextStatus: status.status,
        previousPaidAt: existingSubscription?.paidAt ?? null,
        nextPaidAt: status.paidAt ?? null,
        onlineInvoiceUrl,
        onlineInvoiceFetched,
      },
      xeroObjectType: matchedInvoiceId ? "SUBSCRIPTION" : null,
      xeroObjectId: matchedInvoiceId,
      xeroObjectNumber: matchedInvoiceNumber,
      xeroObjectUrl: matchedInvoiceId ? buildXeroInvoiceUrl(matchedInvoiceId) : null,
      extraLinks: matchedInvoiceId && subscriptionRecordId
        ? [
            {
              localModel: "MemberSubscription",
              localId: subscriptionRecordId,
              xeroObjectType: "SUBSCRIPTION",
              xeroObjectId: matchedInvoiceId,
              xeroObjectNumber: matchedInvoiceNumber,
              xeroObjectUrl: buildXeroInvoiceUrl(matchedInvoiceId),
              role: "SUBSCRIPTION_INVOICE",
              metadata: { seasonYear: year, onlineInvoiceUrl },
            },
          ]
        : [],
    });

    return {
      status: status.status,
      xeroInvoiceId: matchedInvoiceId ?? undefined,
      paidAt: status.paidAt,
      xeroOnlineInvoiceUrl: onlineInvoiceUrl,
    };
  } catch (error) {
    await failXeroSyncOperation(operation, error);
    throw error;
  }
}

/**
 * #2147 (D2): atomically react to a season subscription's Xero invoice being
 * observed VOIDED/DELETED. In one transaction:
 *  (a) mark + release — if an ACTIVE coverage claim points at the voided
 *      invoice, release it (set releasedAt), mark the covering charge VOIDED
 *      (row KEPT for audit), and bump MemberSubscription.voidGeneration so a
 *      later confirm mints a NEW charge with a fresh idempotency key;
 *  (b) always null the subscription's Xero invoice link and set NOT_INVOICED,
 *      so even a legacy invoiced-but-uncovered member becomes re-billable.
 *
 * ALP-1343: (b) also covers a row naming an other invoice already retired for
 * it. That one is no longer matched, so nothing else would clear the row.
 *
 * Every write is status/link-guarded and keyed on the voided invoice id, so a
 * repeat sync run, a manual-mark-paid row (null xeroInvoiceId), or a concurrent
 * release is a no-op. #4519: the void itself posts nothing to the money journal. It
 * is a fact about a document, not a decision to let the member off, so the debt
 * stands until a new bill replaces it, or another invoice is seen to cover everyone
 * it was for (ALP-1396, `subscription-void-cover-settle.ts`, after this commits). Cash marked by hand for a family comes back
 * out when it was recorded because this invoice was paid. Note the deliberate lockout-reading change: a voided
 * invoice now reads as NOT_INVOICED (not locked out) rather than the pre-#2147
 * UNPAID (locked out) — see docs/guides/subscriptions.md and
 * docs/guides/subscription-lockout.md. Exported for a realdb proof (#4110 F8).
 */
export async function releaseVoidedSubscriptionInvoice(input: VoidRelease): Promise<VoidReleaseOutcome> {
  // #3123 / INV-LOCK-004 — the club's day, resolved before the transaction
  // opens. The hosting fan-out inside takes a `Member` row lock and bounds its
  // candidate set on `checkOut >= today`; resolving the club's persisted
  // timezone in there would be a `clubTimeSettings.findUnique` taking a second
  // pooled connection under that lock. The runtime reader, not the server
  // binding: this module is reachable from both a CLI entry point and
  // `instrumentation.node.ts`, where `server-only` is a bare throw at import.
  const clubTodayForFanout = dateOnlyInstantOf(
    clubToday(await readClubTimeZoneOutsideRequest()),
  );
  const goneInvoiceIds = await readGoneInvoiceIds(input);
  const journal = await resolveSubscriptionMoneyPostingContext();
  const { rowCleared, ...outcome } = await prisma.$transaction(async (tx) => {
    // The charges first, as every other writer takes them: a family's marked cash
    // may have posted because this invoice was paid.
    const chargeIds = input.subscriptionId ? await lockChargesCovering(tx, input.subscriptionId) : [];
    const released = await releaseVoidUnderChargeRows(tx, input, goneInvoiceIds);
    if (released.rowCleared) {
      await reverseUnsettledSubscriptionReceipts(tx, journal, { heldChargeIds: chargeIds, actorMemberId: null });
      await enqueueHostingCoverageReevaluationForMember(input.memberId, tx, clubTodayForFanout, { cause: "SYSTEM_CHANGE" });
    }
    return released;
  });
  if (rowCleared) await settleHostingCoverageAfterCommit({ limit: 50 });
  return outcome;
}

interface VoidRelease {
  subscriptionId: string | null;
  memberId: string;
  seasonYear: number;
  voidedInvoiceId: string | null;
  /** ALP-1396: an invoice the row may still name that is no longer the member's: credited in full, or gone from their contact. The row leaves it; its link stays, as Xero can undo either. */
  leftInvoiceId?: string | null;
}

interface VoidReleaseOutcome { coverageReleased: boolean; chargeVoidedId: string | null }

/** The invoices a release takes a row off. Read before its transaction opens: a retired invoice never comes back. */
const readGoneInvoiceIds = async ({ voidedInvoiceId, subscriptionId }: VoidRelease): Promise<string[]> =>
  (voidedInvoiceId ? [voidedInvoiceId, ...await readRetiredOtherInvoiceIds(subscriptionId)] : []);

/**
 * The release itself, in its caller's transaction. The caller holds the charges covering
 * the row, and afterwards settles hand-recorded cash and queues the hosting review once,
 * for the state the row ends in.
 */
async function releaseVoidUnderChargeRows(tx: Prisma.TransactionClient, input: VoidRelease, goneInvoiceIds: string[]): Promise<VoidReleaseOutcome & { rowCleared: boolean }> {
  let coverageReleased = false;
  let chargeVoidedId: string | null = null;
  let rowCleared = false;

  if (input.subscriptionId && input.voidedInvoiceId) {
    const activeCoverage = await tx.membershipSubscriptionChargeCoverage.findFirst({
      where: {
        subscriptionId: input.subscriptionId,
        releasedAt: null,
        charge: { xeroInvoiceId: input.voidedInvoiceId },
      },
      select: { id: true, chargeId: true },
    });
    if (activeCoverage) {
      const released = await tx.membershipSubscriptionChargeCoverage.updateMany({
        where: { id: activeCoverage.id, releasedAt: null },
        data: { releasedAt: new Date() },
      });
      if (released.count > 0) {
        coverageReleased = true;
        chargeVoidedId = activeCoverage.chargeId;
        await tx.membershipSubscriptionCharge.updateMany({
          where: { id: activeCoverage.chargeId, status: { not: "VOIDED" } },
          data: { status: "VOIDED", lastErrorCode: null, lastErrorMessage: null },
        });
        await tx.memberSubscription.update({
          where: { id: input.subscriptionId },
          data: { voidGeneration: { increment: 1 } },
        });
      }
    }
  }

  if (input.voidedInvoiceId) {
    const subscriptionUpdate = await tx.memberSubscription.updateMany({
      where: {
        memberId: input.memberId,
        seasonYear: input.seasonYear,
        xeroInvoiceId: { in: [...goneInvoiceIds, ...(input.leftInvoiceId ? [input.leftInvoiceId] : [])] },
      },
      data: UNINVOICED_SEASON_ROW,
    });
    rowCleared = subscriptionUpdate.count > 0;
    await tx.xeroObjectLink.updateMany({
      where: {
        localModel: "MemberSubscription",
        xeroObjectId: { in: goneInvoiceIds },
        role: { in: ["SUBSCRIPTION_INVOICE", OTHER_SUBSCRIPTION_INVOICE_ROLE] },
        active: true,
        ...(input.subscriptionId ? { localId: input.subscriptionId } : {}),
      },
      data: { active: false },
    });
  }

  return { coverageReleased, chargeVoidedId, rowCleared };
}

/**
 * ALP-1396: the first refresh of the club's day looks at every voided bill of the
 * season, for a change in Xero no invoice event told the app about, and the next ones
 * only at those Xero did not answer for. It keeps to the member loop's pace, and says
 * nothing to an officer about a bill for a member whose own check failed in this refresh.
 */
async function settleVoidedBillsOnceAClubDay(seasonYear: number, uncheckedMemberIds: readonly string[], before: Pick<XeroSyncCursorMetadata, "voidedBillsSettledOn" | "voidedBillsToAskAgain">): Promise<Pick<XeroSyncCursorMetadata, "voidedBillsSettledOn" | "voidedBillsToAskAgain">> {
  const clubDay = clubToday(await readClubTimeZoneOutsideRequest());
  const askAgain = before.voidedBillsSettledOn === clubDay ? before.voidedBillsToAskAgain ?? {} : undefined;
  if (askAgain && Object.keys(askAgain).length === 0) return { voidedBillsSettledOn: clubDay };
  const left = await settleVoidedChargesOfSeason(seasonYear, { pause: () => throttle(MEMBERSHIP_SYNC_THROTTLE_MS), uncheckedMemberIds, askAgain });
  return left === null ? before : { voidedBillsSettledOn: clubDay, voidedBillsToAskAgain: left };
}

/**
 * Refresh membership status for all active members. Called by the daily
 * cron job.
 */
export async function refreshAllMembershipStatuses(
  seasonYear?: number,
  options?: {
    includeBackfillCandidates?: boolean;
    yearEndMonth?: number;
  }
): Promise<{
  seasonYear: number;
  cursorFrom: string | null;
  cursorTo: string | null;
  changedInvoices: number;
  changedInvoiceIds: string[];
  affectedMembers: number;
  checked: number;
  updated: number;
  errors: number;
  errorDetails: Array<{ member: string; error: string }>;
}> {
  const yearEndMonth = options?.yearEndMonth ?? await refreshFinancialYearConfig();
  const year =
    seasonYear ?? clubSeasonYear(await readClubTimeZoneOutsideRequest(), undefined, yearEndMonth);
  const syncStartedAt = new Date();
  const cursor = await getXeroSyncCursor(MEMBERSHIP_SYNC_CURSOR_RESOURCE, getMembershipSyncCursorScope(year));
  const cursorMetadata = getXeroSyncCursorMetadata(cursor?.metadata);
  const ifModifiedSince = cursor?.cursorDateTime
    ? new Date(cursor.cursorDateTime.getTime() - MEMBERSHIP_CURSOR_OVERLAP_MS)
    : undefined;
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  // One resolution for the whole sweep, so the query window and every invoice
  // classified from it agree, and neither depends on what warmed the process
  // cache (#3116).
  const { start: windowStart, end: windowEnd } = getMembershipSeasonWindow(year, yearEndMonth);

  const changedInvoices = await listChangedMembershipInvoices({
    xero,
    tenantId,
    seasonYear: year,
    yearEndMonth,
    ifModifiedSince,
  });
  const changedContactIds = Array.from(
    new Set(
      changedInvoices
        .map((invoice) => invoice.contact?.contactID)
        .filter((contactId): contactId is string => Boolean(contactId))
    )
  );
  const changedInvoiceIds = Array.from(
    new Set(
      changedInvoices
        .map((invoice) => invoice.invoiceID)
        .filter((invoiceId): invoiceId is string => Boolean(invoiceId))
    )
  );
  // #5190 PR 3: a top-up has no coverage, so its invoice is followed here.
  await syncAgeUpTopUpInvoices(changedInvoices, clubToday(await readClubTimeZoneOutsideRequest()));
  await retireVoidedOtherInvoices(changedInvoices); // ALP-1343
  const changedChargeCoverage = changedInvoiceIds.length > 0
    ? await prisma.membershipSubscriptionChargeCoverage.findMany({
        where: {
          charge: { xeroInvoiceId: { in: changedInvoiceIds } },
          subscription: { member: { active: true, archivedAt: null } },
        },
        select: {
          charge: { select: { xeroInvoiceId: true } },
          subscription: {
            select: {
              member: {
                select: {
                  id: true,
                  email: true,
                  firstName: true,
                  lastName: true,
                  xeroContactId: true,
                  updatedAt: true,
                },
              },
            },
          },
        },
      })
    : [];
  const changedCoveredMemberIds = Array.from(new Set(
    changedChargeCoverage.map((coverage) => coverage.subscription.member.id)
  ));
  const retryMemberIds = Array.from(new Set(cursorMetadata.retryMemberIds ?? []));
  const memberWhereClauses: Array<Record<string, unknown>> = [];
  if (changedContactIds.length > 0) {
    memberWhereClauses.push({ xeroContactId: { in: changedContactIds } });
  }
  if (retryMemberIds.length > 0) {
    memberWhereClauses.push({ id: { in: retryMemberIds } });
  }
  if (changedCoveredMemberIds.length > 0) {
    memberWhereClauses.push({ id: { in: changedCoveredMemberIds } });
  }

  const incrementalAffectedMembers =
    memberWhereClauses.length === 0
      ? []
      : await prisma.member.findMany({
          where: {
            active: true,
            OR: memberWhereClauses,
          },
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            xeroContactId: true,
            updatedAt: true,
          },
        });

  const backfillCandidates = options?.includeBackfillCandidates
    ? await prisma.member.findMany({
        where: {
          active: true,
          xeroContactId: { not: null },
        },
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          xeroContactId: true,
          updatedAt: true,
          subscriptions: {
            where: { seasonYear: year },
            select: {
              status: true,
              xeroInvoiceId: true,
              updatedAt: true,
            },
            orderBy: { updatedAt: "desc" },
            take: 1,
          },
        },
      })
    : [];

  const affectedMembers = new Map<
    string,
    {
      id: string;
      email: string;
      firstName: string;
      lastName: string;
      xeroContactId: string | null;
      updatedAt: Date;
    }
  >();

  for (const member of incrementalAffectedMembers) {
    affectedMembers.set(member.id, member);
  }

  for (const member of backfillCandidates) {
    if (
      !shouldBackfillMembershipStatus({
        memberUpdatedAt: member.updatedAt,
        subscription: member.subscriptions[0] ?? null,
      })
    ) {
      continue;
    }

    affectedMembers.set(member.id, {
      id: member.id,
      email: member.email,
      firstName: member.firstName,
      lastName: member.lastName,
      xeroContactId: member.xeroContactId,
      updatedAt: member.updatedAt,
    });
  }

  const affectedMembersList = Array.from(affectedMembers.values());

  logger.info(
    {
      job: XERO_CRON_JOB_NAMES.memberships,
      seasonYear: year,
      cursorFrom: cursor?.cursorDateTime?.toISOString() ?? null,
      changedInvoices: changedInvoices.length,
      changedContacts: changedContactIds.length,
      retryMembers: retryMemberIds.length,
      backfillCandidates: backfillCandidates.length,
      affectedMembers: affectedMembersList.length,
      includeBackfillCandidates: Boolean(options?.includeBackfillCandidates),
    },
    "Refreshing membership subscriptions from the incremental Xero invoice cursor"
  );

  const changedInvoiceIdsByContact = new Map<string, Set<string>>();
  const changedInvoiceIdsByCoveredMember = new Map<string, Set<string>>();
  for (const invoice of changedInvoices) {
    const contactId = invoice.contact?.contactID;
    const invoiceId = invoice.invoiceID;
    if (!contactId || !invoiceId) {
      continue;
    }

    const existingIds = changedInvoiceIdsByContact.get(contactId) ?? new Set<string>();
    existingIds.add(invoiceId);
    changedInvoiceIdsByContact.set(contactId, existingIds);
  }
  for (const coverage of changedChargeCoverage) {
    const invoiceId = coverage.charge.xeroInvoiceId;
    if (!invoiceId) continue;
    const memberId = coverage.subscription.member.id;
    const existingIds = changedInvoiceIdsByCoveredMember.get(memberId) ?? new Set<string>();
    existingIds.add(invoiceId);
    changedInvoiceIdsByCoveredMember.set(memberId, existingIds);
  }

  let checked = 0;
  let updated = 0;
  let errors = 0;
  const errorDetails: Array<{ member: string; error: string }> = [];
  const nextRetryMemberIds: string[] = [];

  for (const [index, member] of affectedMembersList.entries()) {
    try {
      const before = await prisma.memberSubscription.findFirst({
        where: { memberId: member.id, seasonYear: year },
        select: {
          status: true,
          xeroInvoiceId: true,
          paidAt: true,
          xeroOnlineInvoiceUrl: true,
        },
      });
      const result = await checkMembershipStatus(member.id, year, {
        yearEndMonth,
        changedInvoiceIds: new Set([
          ...(member.xeroContactId
            ? changedInvoiceIdsByContact.get(member.xeroContactId) ?? []
            : []),
          ...(changedInvoiceIdsByCoveredMember.get(member.id) ?? []),
        ]),
      });
      checked++;

      if (didMembershipStatusChange(before, result)) {
        updated++;
      }
    } catch (err) {
      if (err instanceof XeroDailyLimitError) {
        nextRetryMemberIds.push(
          member.id,
          ...affectedMembersList
            .slice(index + 1)
            .map((remaining) => remaining.id)
        );
        logger.warn(
          { job: XERO_CRON_JOB_NAMES.memberships, checked, errors, seasonYear: year },
          "Aborting membership refresh: Xero daily API limit reached"
        );
        errorDetails.push({
          member: "SYSTEM",
          error:
            "Xero daily API limit reached — deferring remaining affected members",
        });
        errors++;
        break;
      }

      nextRetryMemberIds.push(member.id);
      errors++;
      const memberLabel = `${member.firstName} ${member.lastName} (${member.email})`;
      errorDetails.push({ member: memberLabel, error: parseXeroError(err) });
    }

    await throttle(MEMBERSHIP_SYNC_THROTTLE_MS);
  }

  const voidedBills = await settleVoidedBillsOnceAClubDay(year, nextRetryMemberIds, { voidedBillsSettledOn: cursorMetadata.voidedBillsSettledOn, voidedBillsToAskAgain: cursorMetadata.voidedBillsToAskAgain });
  const completedAt = new Date();
  await upsertXeroSyncCursor({
    resourceType: MEMBERSHIP_SYNC_CURSOR_RESOURCE,
    scope: getMembershipSyncCursorScope(year),
    cursorDateTime: syncStartedAt,
    lastSuccessfulSyncAt: completedAt,
    metadata: {
      retryMemberIds: Array.from(new Set(nextRetryMemberIds)),
      changedInvoiceCount: changedInvoices.length,
      affectedMemberCount: affectedMembersList.length,
      windowStart: windowStart.toISOString(),
      windowEnd: windowEnd.toISOString(),
      ...voidedBills,
    },
  });

  return {
    seasonYear: year,
    cursorFrom: cursor?.cursorDateTime?.toISOString() ?? null,
    cursorTo: syncStartedAt.toISOString(),
    changedInvoices: changedInvoices.length,
    changedInvoiceIds,
    affectedMembers: affectedMembersList.length,
    checked,
    updated,
    errors,
    errorDetails,
  };
}
