/**
 * Membership subscription verification and Xero invoice sync.
 *
 * Determines membership subscription status per season by reading
 * matching Xero invoices, refreshes the cached online-invoice URLs, and
 * provides the cron-side `refreshAllMembershipStatuses` driver that
 * walks the incremental membership-invoice cursor.
 */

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
import { getResolvedAccountMapping, getSubscriptionItemCodes } from "./xero-mappings";
import {
  seasonStartMonthOf,
  seasonYearOfCalendarDate,
} from "@/lib/financial-year";
import { clubToday, dateOnlyInstantOf } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { xeroCalendarDate } from "@/lib/xero-provider-dates";
import { UNINVOICED_SEASON_ROW } from "@/lib/member-season-subscription";
import { determineSubscriptionStatus } from "@/lib/xero-subscription-invoice-status";
import { loadMembershipLockoutSettings } from "@/lib/membership-lockout-settings";
import { owesSubscriptionForAccess } from "@/lib/subscription-lockout-facts";
import { syncAgeUpTopUpInvoices, withoutAgeUpTopUpInvoices } from "@/lib/subscription-age-up-sync";
import { OTHER_SUBSCRIPTION_INVOICE_ROLE, readRetiredOtherInvoiceIds, readVoidedOtherInvoices, recordOtherLiveInvoices, retireVoidedOtherInvoices } from "@/lib/subscription-other-live-invoice";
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

function invoiceTextSuggestsMembershipSubscription(
  value: string | null | undefined
): boolean {
  const normalized = (value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

  return normalized.includes("subscription") && normalized.includes("member");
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

export async function checkMembershipStatus(
  memberId: string,
  seasonYear?: number,
  options?: CheckMembershipStatusOptions
): Promise<{
  status: MembershipSubscriptionStatus;
  xeroInvoiceId?: string;
  paidAt?: Date;
  xeroOnlineInvoiceUrl?: string | null;
}> {
  const member = await prisma.member.findUnique({
    where: { id: memberId },
  });
  if (!member) throw new Error(`Member not found: ${memberId}`);

  const yearEndMonth = options?.yearEndMonth ?? await refreshFinancialYearConfig();
  const year =
    seasonYear ?? clubSeasonYear(await readClubTimeZoneOutsideRequest(), undefined, yearEndMonth);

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
    if (!write.written) {
      return {
        status: write.survivingStatus,
        paidAt: write.survivingPaidAt ?? undefined,
        xeroOnlineInvoiceUrl: write.survivingOnlineInvoiceUrl,
      };
    }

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
                matchOptions.yearEndMonth,
                member.xeroContactId ?? undefined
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

    const invoices = response.body.invoices ?? [];

    // Look for subscription invoices matching the season year. Detection
    // criteria (account code, item code, text fallback) are admin-configurable.
    let subscriptionInvoice: Invoice | undefined | null;
    if (immutableChargeInvoiceId) {
      subscriptionInvoice = invoices.find(
        (invoice) => invoice.invoiceID === immutableChargeInvoiceId
      );
    } else {
      // #5190 PR 3: an age-up top-up is never the member's season invoice.
      const retired = await readRetiredOtherInvoiceIds(existingSubscription?.id);
      const candidates = invoices.filter(({ invoiceID }) => !invoiceID || !retired.has(invoiceID));
      subscriptionInvoice = findSubscriptionInvoice(await withoutAgeUpTopUpInvoices(candidates), year, matchOptions);
    }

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

      if (!write.written) {
        return {
          status: write.survivingStatus,
          paidAt: write.survivingPaidAt ?? undefined,
          xeroOnlineInvoiceUrl: write.survivingOnlineInvoiceUrl,
        };
      }

      return { status: "NOT_INVOICED" };
    }

    const matchedInvoiceId = subscriptionInvoice.invoiceID ?? null;
    const matchedInvoiceNumber = subscriptionInvoice.invoiceNumber ?? null;

    // #2147 (D2 + required change 1): a VOIDED/DELETED Xero invoice must not keep
    // the member locked out or un-billable. Before #2147 determineSubscriptionStatus
    // mapped a voided invoice to UNPAID (read as "locked out"), and the write path
    // re-wrote xeroInvoiceId — so the D1 dedup predicate (skip when xeroInvoiceId
    // is set) would make a voided member permanently un-billable. On observing a
    // void we instead atomically (a) null the subscription's Xero invoice link
    // and set a NOT_INVOICED (un-invoiced, NOT locked-out) status, (b) mark the
    // covering charge VOIDED, and (c) release its coverage claim (bumping
    // voidGeneration) so a fresh preview re-bills with a new idempotency key.
    if (isVoidedXeroInvoice(subscriptionInvoice)) {
      // #4519: the invoice's deleted payments come out of the journal first. Once
      // the void is released the season can be billed again, and a bill that
      // replaces one still holding a payment is not posted.
      await recordSubscriptionInvoicePayments({ tenantId, invoice: subscriptionInvoice });
      const release = await releaseVoidedSubscriptionInvoice({
        subscriptionId: existingSubscription?.id ?? null,
        memberId,
        seasonYear: year,
        voidedInvoiceId: matchedInvoiceId,
      });
      await completeXeroSyncOperation(operation, {
        responsePayload: {
          fetchedInvoices: invoices.length,
          matchedInvoiceId,
          matchedInvoiceNumber,
          previousStatus: existingSubscription?.status ?? null,
          nextStatus: "NOT_INVOICED",
          voided: true,
          coverageReleased: release.coverageReleased,
          chargeVoidedId: release.chargeVoidedId,
        },
      });
      return { status: "NOT_INVOICED" };
    }

    // The club's calendar day, from the PERSISTED club timezone (INV-CONFIG-002)
    // — never the container's. Read once here, outside the pure judgement below.
    const clubTodayCalendarDate = clubToday(
      await readClubTimeZoneOutsideRequest(),
    );
    const status = determineSubscriptionStatus(
      subscriptionInvoice,
      clubTodayCalendarDate,
    );
    const matchedInvoiceChanged = Boolean(
      matchedInvoiceId && options?.changedInvoiceIds?.has(matchedInvoiceId)
    );

    let onlineInvoiceUrl =
      existingSubscription?.xeroInvoiceId === matchedInvoiceId
        ? existingSubscription.xeroOnlineInvoiceUrl ?? null
        : null;
    const shouldRefreshOnlineInvoiceUrl = Boolean(
      matchedInvoiceId &&
        (options?.forceRefreshOnlineInvoiceUrl ||
          !existingSubscription ||
          existingSubscription.xeroInvoiceId !== matchedInvoiceId ||
          existingSubscription.xeroInvoiceNumber !== matchedInvoiceNumber ||
          existingSubscription.status !== status.status ||
          (existingSubscription.paidAt?.getTime() ?? null) !==
            (status.paidAt?.getTime() ?? null) ||
          (matchedInvoiceChanged && !existingSubscription.xeroOnlineInvoiceUrl))
    );

    if (matchedInvoiceId && shouldRefreshOnlineInvoiceUrl) {
      try {
        const onlineRes = await callXeroApi(
          () =>
            xero.accountingApi.getOnlineInvoice(tenantId, matchedInvoiceId),
          {
            operation: "getOnlineInvoice",
            resourceType: "ONLINE_INVOICE",
            workflow: "checkMembershipStatus",
            context: `getOnlineInvoice(${matchedInvoiceId})`,
          }
        );
        // Reading the first online invoice is what says the response carried
        // one; an empty list leaves the URL unset, as the length check did
        // (#2800).
        const firstOnlineInvoice = onlineRes.body.onlineInvoices?.[0];
        if (firstOnlineInvoice) {
          onlineInvoiceUrl = firstOnlineInvoice.onlineInvoiceUrl ?? null;
        }
      } catch {
        // Non-critical — continue without online URL
      }
    }

    // Update local MemberSubscription record. When a real Xero invoice links
    // (matchedInvoiceId set), Xero is authoritative even over a manual
    // mark-paid that landed mid-sync, and the write clears the manual
    // provenance columns so a row can never read e.g. "UNPAID (manual)"
    // (#1944). In the degenerate case where the matched invoice carries no
    // identifier, nothing links, so the manual-payment write fence applies as
    // for the other non-linking writes.
    let subscriptionRecordId: string | null = null;
    if (matchedInvoiceId) {
      const clubTodayForFanout = dateOnlyInstantOf(clubTodayCalendarDate);
      const linked = {
        status: status.status, paidAt: status.paidAt,
        xeroInvoiceId: matchedInvoiceId, xeroInvoiceNumber: matchedInvoiceNumber, xeroOnlineInvoiceUrl: onlineInvoiceUrl,
      };
      // ALP-1343 (`INV-MONEY-059`): a check that began before the invoice worker can save another invoice over the charge's own.
      const reference = existingSubscription?.chargeCoverage?.[0]?.charge.invoiceReference;
      const rowIds = existingSubscription && (immutableChargeInvoiceId || (reference && reference === subscriptionInvoice.reference)) ? [existingSubscription.id] : [];
      const voidedInvoiceIds = await readVoidedOtherInvoices({ xero, tenantId }, { rowIds, invoiceId: matchedInvoiceId });
      // #4519: resolved before the transaction (`INV-LOCK-004`).
      const journal = await resolveSubscriptionMoneyPostingContext();
      const subscriptionRecord = await prisma.$transaction(async (tx) => {
        // The charges before the row, as a mark by hand takes them, so whether a
        // hand-recorded payment stands here cannot change before it is cleared.
        const chargeIds = existingSubscription ? await lockChargesCovering(tx, existingSubscription.id) : [];
        const markedByHand = chargeIds.length > 0 && (await tx.memberSubscription.count({ where: { memberId, seasonYear: year, manuallyMarkedPaidAt: { not: null } } })) > 0;
        await recordOtherLiveInvoices(tx, { rowIds, invoice: { id: matchedInvoiceId, number: matchedInvoiceNumber }, seasonYear: year, voidedInvoiceIds });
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
          clubTodayForFanout,
          { cause: "SYSTEM_CHANGE" },
        );
        return row;
      });
      subscriptionRecordId = subscriptionRecord.id;
      await settleHostingCoverageAfterCommit({ limit: 50 });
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
        return {
          status: write.survivingStatus,
          paidAt: write.survivingPaidAt ?? undefined,
          xeroOnlineInvoiceUrl: write.survivingOnlineInvoiceUrl,
        };
      }
    }

    // R07 (#4519, `INV-MONEY-061`): the payments on the charge's own invoice, from
    // the full read above, never from the discovery list, whose rows can be partial.
    if (immutableChargeInvoiceId) await recordSubscriptionInvoicePayments({ tenantId, invoice: subscriptionInvoice });

    await completeXeroSyncOperation(operation, {
      responsePayload: {
        fetchedInvoices: invoices.length,
        matchedInvoiceId,
        matchedInvoiceNumber,
        previousStatus: existingSubscription?.status ?? null,
        nextStatus: status.status,
        previousPaidAt: existingSubscription?.paidAt ?? null,
        nextPaidAt: status.paidAt ?? null,
        onlineInvoiceUrl,
        onlineInvoiceFetched: shouldRefreshOnlineInvoiceUrl,
      },
      xeroObjectType: matchedInvoiceId ? "SUBSCRIPTION" : null,
      xeroObjectId: matchedInvoiceId,
      xeroObjectNumber: matchedInvoiceNumber,
      xeroObjectUrl: matchedInvoiceId
        ? buildXeroInvoiceUrl(matchedInvoiceId)
        : null,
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
              metadata: {
                seasonYear: year,
                onlineInvoiceUrl,
              },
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
 * stands until a new bill replaces it. Cash marked by hand for a family comes back
 * out when it was recorded because this invoice was paid. Note the deliberate lockout-reading change: a voided
 * invoice now reads as NOT_INVOICED (not locked out) rather than the pre-#2147
 * UNPAID (locked out) — see docs/guides/subscriptions.md and
 * docs/guides/subscription-lockout.md. Exported for a realdb proof (#4110 F8).
 */
export async function releaseVoidedSubscriptionInvoice(input: {
  subscriptionId: string | null;
  memberId: string;
  seasonYear: number;
  voidedInvoiceId: string | null;
}): Promise<{ coverageReleased: boolean; chargeVoidedId: string | null }> {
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
  const now = new Date();
  // Read before the transaction opens: a retired invoice never comes back.
  const goneInvoiceIds = input.voidedInvoiceId
    ? [input.voidedInvoiceId, ...await readRetiredOtherInvoiceIds(input.subscriptionId)]
    : [];
  const journal = await resolveSubscriptionMoneyPostingContext();
  const outcome = await prisma.$transaction(async (tx) => {
    // The charges first, as every other writer takes them: a family's marked cash
    // may have posted because this invoice was paid.
    const chargeIds = input.subscriptionId ? await lockChargesCovering(tx, input.subscriptionId) : [];
    let coverageReleased = false;
    let chargeVoidedId: string | null = null;
    let qualificationChanged = false;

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
          data: { releasedAt: now },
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
          xeroInvoiceId: { in: goneInvoiceIds },
        },
        data: UNINVOICED_SEASON_ROW,
      });
      qualificationChanged = subscriptionUpdate.count > 0;
      if (qualificationChanged) {
        await reverseUnsettledSubscriptionReceipts(tx, journal, { heldChargeIds: chargeIds, actorMemberId: null });
        await enqueueHostingCoverageReevaluationForMember(
          input.memberId,
          tx,
          clubTodayForFanout,
          { cause: "SYSTEM_CHANGE" },
        );
      }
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

    return { coverageReleased, chargeVoidedId, qualificationChanged };
  });
  if (outcome.qualificationChanged) {
    await settleHostingCoverageAfterCommit({ limit: 50 });
  }
  return {
    coverageReleased: outcome.coverageReleased,
    chargeVoidedId: outcome.chargeVoidedId,
  };
}

export interface SubscriptionInvoiceMatchOptions {
  /**
   * The club's financial year-end month (1-12), RESOLVED by the caller.
   *
   * Required and never defaulted: see the note in
   * {@link collectSubscriptionInvoiceMatches}. Build these options with
   * {@link buildSubscriptionInvoiceMatchOptions}, which resolves it.
   */
  yearEndMonth: number;
  /** Chart-of-account code that marks a line as a membership subscription. */
  accountCode: string;
  /**
   * Xero item codes that also mark a line as a subscription (#2109). Off =
   * the single configured `subscriptionIncome.itemCode` (or empty); on = that
   * flat code UNION every distinct fee-schedule component code. Build with
   * {@link buildSubscriptionInvoiceMatchOptions}.
   */
  itemCodes?: readonly string[];
  /**
   * The single flat "fallback" item code — always included in `itemCodes`. A
   * line matched via this code (or via the account code) is a STRONG match and
   * outranks a line matched only via a union-only fee-schedule code when
   * choosing between several candidate invoices (#2109 prefer-paid selection).
   */
  primaryItemCode?: string | null;
  /**
   * When true (default), an invoice whose reference/description text reads like
   * a membership subscription also matches, in addition to account/item code.
   */
  textFallbackEnabled?: boolean;
}

interface SubscriptionInvoiceMatch {
  invoice: Invoice;
  /** Original list position — the stable tie-break, preserving first-seen order. */
  index: number;
  /** PAID/settled invoice; the SECOND selection tier, below strength (#2109). */
  isPaid: boolean;
  /**
   * A STRONG (distinguishing) match — account code, the flat primary/fallback
   * item code, OR the text fallback — rather than ONLY a union-only fee-schedule
   * code shared with hut/joining/promo fees. Strong matches outrank union-only
   * ones in selection (#2109 FIX-1) and gate the member-less inbound path
   * (#2109 FIX-3).
   */
  isStrong: boolean;
}

/**
 * Collect EVERY invoice in the season window whose lines mark it as a membership
 * subscription (#2109). An invoice matches if any line uses the configured
 * account code OR any configured item code, or (when the text fallback is
 * enabled) its reference/description reads like a subscription. Each match is
 * tagged paid/strong so the caller can apply prefer-paid selection instead of
 * returning the first match over a widened item-code set (which could return an
 * earlier UNPAID hut-fee invoice sharing a code and falsely mark a paid member
 * unpaid). Exported for testing.
 */
export function collectSubscriptionInvoiceMatches(
  invoices: Invoice[],
  seasonYear: number,
  options: SubscriptionInvoiceMatchOptions
): SubscriptionInvoiceMatch[] {
  const {
    accountCode,
    itemCodes = [],
    primaryItemCode = null,
    textFallbackEnabled = true,
  } = options;
  const itemCodeSet = new Set(itemCodes.filter((code): code is string => Boolean(code)));
  // The club's configured financial year-end, taken from the options so it is
  // read once for the whole sweep and a single batch cannot classify two
  // invoices against two different windows.
  //
  // IT IS RESOLVED BY THE CALLER AND REQUIRED, never defaulted (#3116). This ran
  // `getFinancialYearEndMonth()` - the `financial-year.ts` process cache - and
  // the membership sweep's caller is `xero-cron-runner.ts`, a background path
  // that never calls `refreshFinancialYearConfig()`. On a cold process that
  // answered March regardless of the club's setting, so for a non-March club
  // this classified invoices into the WRONG SEASON and drove a paid member's
  // status from a season row that is not theirs - the same failure
  // `subscription-lockout-enforcement.ts` records for the diagnostics path, and
  // worse here than a wrong label because it decides who reads as unfinancial.
  const { yearEndMonth } = options;

  const matches: SubscriptionInvoiceMatch[] = [];

  invoices.forEach((invoice, index) => {
    // `Invoice.date` is a CALENDAR DATE, so the season window is decided on the
    // calendar and never on the host's clock (#2869). The previous form built
    // `new Date(seasonYear, startMonth - 1, 1)` — host-LOCAL midnight — and
    // compared it against `new Date(invoice.date)`, whose meaning depends on
    // which of the four Xero wire shapes arrived. On a container west of
    // Greenwich the two disagreed by the offset, so an invoice dated the first
    // day of a season fell OUTSIDE it and a paid member read as unpaid. Comparing
    // the invoice's own season year against the one asked for removes the host
    // from the question entirely; plain `CalendarDate` string ordering would work
    // too, and this spelling also says what the window MEANS.
    const invoiceDate = xeroCalendarDate(invoice.date);
    if (!invoiceDate) return;

    if (seasonYearOfCalendarDate(invoiceDate, yearEndMonth) !== seasonYear) return;

    // Match on the configured chart-of-account code (e.g. 203 "Annual Subs").
    const hasAccountCode = Boolean(
      invoice.lineItems?.some((li) => li.accountCode === accountCode)
    );

    // Match on the flat primary item code (a strong signal) versus a union-only
    // fee-schedule code (a weaker signal shared with hut/joining/promo fees).
    const hasPrimaryItemCode = Boolean(
      primaryItemCode &&
        invoice.lineItems?.some((li) => li.itemCode === primaryItemCode)
    );
    const hasUnionItemCode =
      itemCodeSet.size > 0 &&
      Boolean(
        invoice.lineItems?.some(
          (li) => li.itemCode != null && itemCodeSet.has(li.itemCode)
        )
      );

    let hasTextMatch = false;
    if (textFallbackEnabled) {
      const hasRefMatch = invoiceTextSuggestsMembershipSubscription(
        invoice.reference
      );
      const hasDescriptionMatch = invoice.lineItems?.some((lineItem) =>
        invoiceTextSuggestsMembershipSubscription(lineItem.description)
      );
      hasTextMatch = Boolean(hasRefMatch || hasDescriptionMatch);
    }

    if (!(hasAccountCode || hasPrimaryItemCode || hasUnionItemCode || hasTextMatch)) {
      return;
    }

    matches.push({
      invoice,
      index,
      // A settled invoice, decided by STATUS alone. This used to ask
      // `determineSubscriptionStatus(invoice).status === "PAID"`, which computes
      // the identical answer — only that function's PAID branch can return
      // "PAID" — while also dragging the due-date comparison, and therefore the
      // club's calendar, into a ranking that has no use for either (#2869).
      isPaid: invoice.status === Invoice.StatusEnum.PAID,
      // "Strong" = matched by a DISTINGUISHING signal (the account code, the
      // flat primary/fallback item code, or the text fallback) rather than ONLY
      // a union-only fee-schedule code shared with hut/joining/promo fees. A
      // union-only match is the sole weak signal; every strong signal outranks
      // it in selection (#2109 FIX-1) and qualifies the member-less inbound path
      // (#2109 FIX-3).
      isStrong: hasAccountCode || hasPrimaryItemCode || hasTextMatch,
    });
  });

  return matches;
}

/**
 * Find THE subscription invoice for a season from a list of Xero invoices
 * (#2109). Collects every match, then — WHEN fee-schedule look-through is on
 * (the effective options carry union codes BEYOND the single flat primary) —
 * applies strong-first selection:
 *   (1) a STRONG match (account code, the flat primary/fallback item code, or
 *       the text fallback) outranks a union-only fee-schedule match, then
 *   (2) a PAID/settled invoice outranks an UNPAID/OVERDUE one, then
 *   (3) earliest/first-seen order breaks remaining ties (stable).
 * Strong-first is deliberate (#2109 FIX-1): a PAID union-only match must never
 * outrank an UNPAID strong match, or the lockout would unlock exactly the member
 * it should hold. In the motivating scenario (a paid subscription plus an
 * earlier unpaid overlapping hut invoice) the paid subscription is ALSO strong,
 * so it still wins and a genuinely paid member is never marked unpaid.
 * When look-through is OFF (no union codes beyond the primary) selection is
 * skipped entirely and the legacy first-match-in-list-order invoice is returned,
 * byte-for-byte with the pre-#2109 behaviour (#2109 FIX-2). VOIDED/DELETED
 * invoices stay in the collection as unpaid, union-only losers — pre-existing
 * and benign. Exported for testing.
 */
export function findSubscriptionInvoice(
  invoices: Invoice[],
  seasonYear: number,
  options: SubscriptionInvoiceMatchOptions
): Invoice | null {
  // The first match is read here rather than after the code-set branch: it is
  // both the legacy single-code answer and the ranking's starting point, so
  // reading it once is what says there is a match at all (#2800).
  const [firstMatch, ...laterMatches] = collectSubscriptionInvoiceMatches(
    invoices,
    seasonYear,
    options
  );
  if (firstMatch === undefined) return null;

  // Look-through is ON only when the item-code set carries codes BEYOND the
  // single flat primary. With an off (single-code) set, reproduce the legacy
  // first-match-in-list-order semantics exactly — no re-ranking.
  const unionCodes = new Set(
    (options.itemCodes ?? []).filter((code): code is string => Boolean(code))
  );
  if (options.primaryItemCode) unionCodes.delete(options.primaryItemCode);
  if (unionCodes.size === 0) return firstMatch.invoice;

  let best = firstMatch;
  for (const candidate of laterMatches) {
    // (1) strong-first: a strong match always outranks a union-only one,
    // regardless of paid status.
    if (candidate.isStrong !== best.isStrong) {
      if (candidate.isStrong) best = candidate;
      continue;
    }
    // (2) then prefer a PAID/settled invoice.
    if (candidate.isPaid !== best.isPaid) {
      if (candidate.isPaid) best = candidate;
      continue;
    }
    // (3) equal on strength + paid: keep the earliest (stable first-seen) match.
  }

  return best.invoice;
}

/**
 * Does ANY of these invoices carry a STRONG subscription match for the season
 * (#2109 FIX-3)? "Strong" = matched by the account code, the flat
 * primary/fallback item code, or the text fallback — never ONLY a union-only
 * fee-schedule code shared with hut/joining/promo fees. The member-less inbound
 * reconciler uses this (not `findSubscriptionInvoice`) so a single invoice
 * matched only via a union-only code is NOT treated as a subscription: that
 * would otherwise write SUBSCRIPTION_INVOICE audit links and fan out a
 * per-member `checkMembershipStatus` refresh (a recurring per-webhook Xero API
 * cost) for what is really a fee invoice. Union-only inbound invoices are simply
 * not treated as subscriptions here; per-member detection still sees them when a
 * member's full invoice set is evaluated. Exported for testing.
 */
export function hasStrongSubscriptionInvoiceMatch(
  invoices: Invoice[],
  seasonYear: number,
  options: SubscriptionInvoiceMatchOptions
): boolean {
  return collectSubscriptionInvoiceMatches(invoices, seasonYear, options).some(
    (match) => match.isStrong
  );
}

/**
 * Build the shared subscription detection options from configuration (#2109),
 * used by both `checkMembershipStatus` (member-scoped, single contact) and the
 * inbound invoice reconciler (member-less, single invoice). Reads the frozen
 * `subscriptionIncome` mapping for the account/flat item code and the lockout
 * settings for the text fallback and the fee-schedule look-through toggle. The
 * flat primary item code is ALWAYS folded into `itemCodes` so it participates in
 * matching regardless of the fee-schedule read.
 */
export async function buildSubscriptionInvoiceMatchOptions(
  yearEndMonth: number,
): Promise<SubscriptionInvoiceMatchOptions> {
  const [subscriptionMapping, lockoutSettings] = await Promise.all([
    getResolvedAccountMapping("subscriptionIncome"),
    loadMembershipLockoutSettings(),
  ]);
  const primaryItemCode = subscriptionMapping.itemCode;
  const feeScheduleCodes = lockoutSettings.useFeeScheduleItemCodes
    ? await getSubscriptionItemCodes()
    : [];
  const itemCodes = Array.from(
    new Set([
      ...(primaryItemCode ? [primaryItemCode] : []),
      ...feeScheduleCodes,
    ])
  ).sort();
  return {
    yearEndMonth,
    accountCode: subscriptionMapping.code ?? "203",
    itemCodes,
    primaryItemCode,
    textFallbackEnabled: lockoutSettings.textFallbackEnabled,
  };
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
  const { start: windowStart, end: windowEnd } =
    getMembershipSeasonWindow(year, yearEndMonth);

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

    const existingIds =
      changedInvoiceIdsByContact.get(contactId) ?? new Set<string>();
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
