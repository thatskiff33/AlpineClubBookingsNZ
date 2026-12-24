"use client";

import type { AgeTier, SubscriptionStatus } from "@prisma/client";
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import type { ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { replaceOwnSearch } from "@/hooks/own-address";
import { useAdminListUrlSync } from "@/hooks/use-admin-list-url-sync";
import { useClubTime } from "@/components/club-time-provider";
import { useClubSeason } from "@/components/club-season-provider";
import { requireInstant } from "@/lib/club-time";
import { subscriptionStatusLabel } from "@/lib/status-colors";
import {
  resetSubscriptionsDatasetSearchParams,
  SUBSCRIPTION_DATASET_QUERY_KEYS,
  withoutDatasetQueryKeys,
} from "@/lib/admin-dataset-reset-state";
import { loadAdminXeroContactGroups } from "@/lib/admin-xero-contact-groups";
import { refusalMessageOr } from "@/lib/api-error-message";
import { ADMIN_LOAD_FAILED_ERROR, ADMIN_LOAD_NETWORK_ERROR } from "@/lib/admin-query-error";
import { financeLoadSentence, financeWriteSentence, SUBSCRIPTIONS_VIEW_FORBIDDEN } from "@/app/(admin)/admin/finance/_lib/finance-refusals";
import { getAgeTierLabel, useAgeTierOptions } from "@/lib/use-age-tier-options";
import { buildHrefWithReturnTo } from "@/lib/internal-return-path";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Alert } from "@/components/ui/alert";
import { MemberLoginStageChip } from "@/components/admin/member-login-stage-chip";
import { MemberDetailLink } from "@/components/admin/member-detail-link";
import { SubscriptionBillingNote } from "@/components/admin/subscription-billing-note";
import { AdminPageHeader } from "@/components/admin/admin-page-header";
import { AdminLoadError } from "@/components/admin/admin-load-error";
import { AdminDataTable } from "@/components/admin/admin-data-table";
import { ViewOnlyActionButton } from "@/components/admin/view-only-action";
import {
  AdminFilterBar,
  type AdminFilterChip,
} from "@/components/admin/admin-filter-bar";
import { DatasetResetButton } from "@/components/admin/dataset-reset-button";
import { SortHeader } from "@/components/admin/sort-header";
import { Pagination } from "@/components/admin/admin-pagination";
import {
  ADMIN_LIST_DEFAULT_PAGE_SIZE,
  adminListPage,
  formatAdminListRange,
  parseAdminListPageParam,
  setAdminListPageParam,
} from "@/lib/admin-list-page";
import { StatusChip } from "@/components/ui/status-chip";
import { EmptyState } from "@/components/ui/empty-state";
import { Spinner } from "@/components/ui/spinner";
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  RefreshCw,
  ShieldCheck,
  Undo2,
  Users,
  Clock,
  type LucideIcon,
} from "lucide-react";
import {
  useAdminAreaEditAccess,
  useAdminAreaViewAccess,
} from "@/hooks/use-admin-area-edit-access";
import { useXeroStatus } from "@/hooks/use-xero-status";
import { useXeroOrgShortCode } from "@/hooks/use-xero-org-short-code";
import { buildXeroInvoiceUrl } from "@/lib/xero-links";
import { CHIP_TONE_CLASSES } from "@/lib/chip-tones";
import { getXeroContactGroupTone } from "@/lib/xero-contact-group-tone";
import { adminHref } from "@/lib/admin-hubs";
import { useConfirm } from "@/components/confirm-dialog";
import { SubscriptionBillingPanel } from "./_components/subscription-billing-panel";
import {
  ManualPaymentDialog,
  type ManualPaymentSubmission,
  type ManualPaymentTarget,
} from "./_components/manual-payment-dialog";

// THE ACKNOWLEDGED DEFERRALS THIS FILE CARRIED ARE CLOSED — the first two by
// CT-4 group F1 (#2870), the third after it. There were three, not one.
//
// 1. THE ZONE. A module-scope `getSeasonYear(new Date())` with host-local getters,
//    evaluated once at import in a `"use client"` file. It never read the viewer's
//    clock, as several comments on this epic claimed: `APP_TIME_ZONE` is
//    `TZ || NEXT_PUBLIC_TZ || "Pacific/Auckland"` and `next.config.ts` passes no
//    `TZ` into the bundle, so what it actually read was the BUILD's zone — the
//    same wrong answer for every viewer, which is harder to notice, not easier.
//    It is now `useClubSeason().currentSeasonYear()` inside the component, where
//    the zone is the one the SERVER read from `ClubTimeSettings` and handed to the
//    provider. It could not be fixed by passing a better `Date` in: the helper
//    read the argument's host-local components, and measured across a host x club
//    matrix that made a behind-UTC deployment WORSE.
//
// 2. THE SEASON START, which this was NOT a copy of. The hard-coded April was a
//    copy of the shipped DEFAULT rather than of the rule — the shared rule derives
//    the start month from the CONFIGURABLE financial year-end.
//
// 3. THE SELECT'S LABEL, the deferral this comment used to record. Both halves
//    were literal text; `season-label.ts` derives both and says why.
//
// 2 AND 3 MOVED TOGETHER (#5259): the server-resolved year-end reaches this page
// through `ClubSeasonProvider` (`INV-OPS-013`), and `useClubSeason()` derives the
// selected season and its label from it, so the picker cannot name one season
// while selecting another.

interface Subscription {
  id: string;
  memberId: string;
  seasonYear: number;
  status: string;
  xeroInvoiceId: string | null;
  xeroInvoiceNumber: string | null;
  paidAt: string | null;
  manuallyMarkedPaidAt: string | null;
  manualPaymentNote: string | null;
  billingNote?: string | null; // #5190: "Not required" row billing treats as owing
  xeroContactGroupsLoaded: boolean;
  xeroContactGroups: Array<{ id: string; name: string }>;
  member: {
    firstName: string;
    lastName: string;
    email: string;
    ageTier: AgeTier;
    canLogin: boolean;
    hasCompletedAccountSetup: boolean;
    pendingInviteExpiresAt: string | null;
    xeroContactId: string | null;
  };
}

interface Summary { total: number; paid: number; unpaid: number; overdue: number; notInvoiced: number; notRequired: number; }
const EMPTY_SUMMARY: Summary = { total: 0, paid: 0, unpaid: 0, overdue: 0, notInvoiced: 0, notRequired: 0 };
interface XeroContactGroup { id: string; name: string; contactCount: number; }
type MembershipSyncMode = "incremental" | "backfill";
type SubscriptionSortBy =
  | "member"
  | "email"
  | "ageTier"
  | "xeroContactGroup"
  | "status"
  | "xeroInvoice"
  | "paidAt";
type SortDir = "asc" | "desc";

const subscriptionSortColumns = new Set<SubscriptionSortBy>([
  "member",
  "email",
  "ageTier",
  "xeroContactGroup",
  "status",
  "xeroInvoice",
  "paidAt",
]);

/** Where this page is served under the switch: its own address, as officers see it. */
const SUBSCRIPTIONS_HREF = adminHref("subscriptions");

/**
 * `fallbackYear` is passed in rather than read from a module constant (CT-4,
 * #2870): the club's current season now comes from the zone the provider carries,
 * which only exists inside the component tree.
 */
function parseSeasonYearParam(value: string | null, fallbackYear: number) {
  const year = Number(value);
  return Number.isInteger(year) && year >= 2020 && year <= 2040
    ? year
    : fallbackYear;
}

function getSortBy(value: string | null): SubscriptionSortBy {
  return subscriptionSortColumns.has(value as SubscriptionSortBy)
    ? (value as SubscriptionSortBy)
    : "member";
}

function getSortDir(value: string | null): SortDir {
  return value === "desc" ? "desc" : "asc";
}

function getDefaultSortDir(sortBy: SubscriptionSortBy): SortDir {
  return sortBy === "paidAt" ? "desc" : "asc";
}

function SummaryCard({
  title,
  icon: Icon,
  value,
  valueClassName,
  iconClassName,
}: {
  title: string;
  icon: LucideIcon;
  value: ReactNode;
  valueClassName?: string;
  iconClassName?: string;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
        <CardTitle headingLevel="none" className="text-sm font-medium text-muted-foreground">
          {title}
        </CardTitle>
        <Icon
          className={cn("h-4 w-4", iconClassName ?? "text-muted-foreground")}
          aria-hidden="true"
        />
      </CardHeader>
      <CardContent>
        <div
          className={cn(
            "text-2xl font-bold tabular-nums text-foreground",
            valueClassName,
          )}
        >
          {value}
        </div>
      </CardContent>
    </Card>
  );
}

export default function SubscriptionsPage() {
  // `paidAt` is a real INSTANT. date-fns `format` read it with HOST-LOCAL
  // getters, so a treasurer abroad saw their own day rather than the club's
  // (CT-4, #2870; INV-CONFIG-002). The "16 Apr 2026" shape is unchanged.
  const clubTime = useClubTime();
  const season = useClubSeason();
  const searchParams = useSearchParams();
  const ageTierOptions = useAgeTierOptions();
  const canEditFinance = useAdminAreaEditAccess("finance");
  const canViewMembership = useAdminAreaViewAccess("membership");
  // Org short code for the Xero invoice deep links (#2283). One mount per
  // page; served from the server-side 12h org cache, and null degrades the
  // links to the generic Xero URL rather than hiding them.
  const { connected: xeroConnected } = useXeroStatus();
  const { shortCode: xeroOrgShortCode } = useXeroOrgShortCode(
    xeroConnected === true,
  );
  const { confirm, confirmDialog } = useConfirm();
  // The CLUB's current season and its five-year window; see the note above.
  const currentYear = season.currentSeasonYear();
  const yearOptions = useMemo(
    () => Array.from({ length: 5 }, (_, i) => currentYear - 2 + i),
    [currentYear],
  );
  const [seasonYear, setSeasonYear] = useState(() =>
    parseSeasonYearParam(searchParams.get("seasonYear"), currentYear),
  );
  const [status, setStatus] = useState(searchParams.get("status") || "all");
  const [ageTier, setAgeTier] = useState<AgeTier | "all">(
    (searchParams.get("ageTier") as AgeTier | "all" | null) || "all"
  );
  const [xeroContactGroup, setXeroContactGroup] = useState(searchParams.get("xeroContactGroup") || "all");
  const [sortBy, setSortBy] = useState<SubscriptionSortBy>(() => getSortBy(searchParams.get("sortBy")));
  const [sortDir, setSortDir] = useState<SortDir>(() => getSortDir(searchParams.get("sortDir")));
  const [page, setPage] = useState(() => parseAdminListPageParam(searchParams.get("page")));
  const [pageSize] = useState(ADMIN_LIST_DEFAULT_PAGE_SIZE);
  const [data, setData] = useState<Subscription[]>([]);
  const [total, setTotal] = useState(0);
  const [summary, setSummary] = useState<Summary>(EMPTY_SUMMARY);
  const [loading, setLoading] = useState(false);
  // #4961: the third outcome of the read. Without it a failed load showed zero
  // counts and "No subscriptions found", or kept last season's rows under this
  // season's name.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState<MembershipSyncMode | null>(null);
  const [syncActionPending, setSyncActionPending] = useState(false);
  const syncActionInFlight = useRef(false);
  const [syncMessage, setSyncMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [xeroContactGroupsList, setXeroContactGroupsList] = useState<XeroContactGroup[]>([]);
  const [xeroContactGroupsError, setXeroContactGroupsError] = useState("");
  const [xeroContactGroupsLoaded, setXeroContactGroupsLoaded] = useState(true);

  async function handleSync(mode: MembershipSyncMode) {
    // The ref closes the same-tick double-dispatch window before React can
    // paint the disabled state. The permission check is defense in depth for a
    // stale/forged client event; the route independently requires finance:edit.
    if (canEditFinance !== true || syncActionInFlight.current) return;
    syncActionInFlight.current = true;
    setSyncActionPending(true);
    // #2260: the last browser confirm() on this page. Plain confirmation with
    // no email choice, so the shared useConfirm helper is the right idiom here.
    try {
      const confirmed = await confirm(
        mode === "incremental"
          ? {
              title: "Run the incremental Xero refresh?",
              description: `This re-reads paid status from Xero for linked members in the ${seasonYear} season.`,
              confirmLabel: "Run refresh",
            }
          : {
              title: "Run the repair backfill?",
              description:
                "This checks a broader stale-member set for linked members still showing Not Invoiced, and may take longer.",
              confirmLabel: "Run repair",
            },
      );
      if (!confirmed) return;
      setSyncing(mode);
      setSyncMessage(null);
      const res = await fetch(
        `/api/admin/xero/sync-memberships?seasonYear=${seasonYear}&mode=${mode}`,
        { method: "POST" }
      );
      if (res.ok) {
        const data = await res.json();
        setSyncMessage({
          type: "success",
          text:
            mode === "incremental"
              ? `Incremental sync checked ${data.checked} members (${data.updated} updated)`
              : `Backfill repair checked ${data.checked} members (${data.updated} updated)`,
        });
        fetchData();
      } else {
        setSyncMessage({ type: "error", text: await financeWriteSentence(res, "Sync failed") });
      }
    } catch {
      setSyncMessage({ type: "error", text: "Sync failed" });
    } finally {
      setSyncing(null);
      setSyncActionPending(false);
      syncActionInFlight.current = false;
    }
  }

  // Manual mark-paid / mark-unpaid (E14 #1944). Finance-edit only — the whole
  // action column is hidden for finance-view users (E1 gating pattern). The
  // endpoint never calls Xero; it only writes local status + provenance.
  //
  // #2260: confirmation (and the note, and the "email the member or not"
  // choice on the paid path) now happens in ManualPaymentDialog instead of the
  // browser's confirm()/prompt().
  const [manualWorkingId, setManualWorkingId] = useState<string | null>(null);
  const [manualTarget, setManualTarget] = useState<ManualPaymentTarget | null>(
    null,
  );

  function openManualPayment(sub: Subscription, direction: "paid" | "unpaid") {
    // Synthetic NOT_REQUIRED rows have no real subscription row to write to.
    if (sub.id.startsWith("not-required:")) return;
    setManualTarget({
      subscriptionId: sub.id,
      memberName: `${sub.member.firstName} ${sub.member.lastName}`.trim(),
      seasonYear: sub.seasonYear,
      direction,
    });
  }

  async function submitManualPayment(submission: ManualPaymentSubmission) {
    const target = manualTarget;
    if (!target) return;
    setManualTarget(null);
    setManualWorkingId(target.subscriptionId);
    setSyncMessage(null);
    try {
      const res = await fetch(
        `/api/admin/subscriptions/${target.subscriptionId}/manual-payment`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            direction: target.direction,
            note: submission.note,
            confirmed: true,
            // The API requires the choice on "paid" and rejects it on
            // "unpaid", so send exactly what the dialog collected.
            ...(submission.notifyMember === undefined
              ? {}
              : { notifyMember: submission.notifyMember }),
          }),
        },
      );
      if (res.ok) {
        const json = await res.json();
        setSyncMessage({ type: "success", text: json.message || "Subscription updated." });
        fetchData();
      } else {
        setSyncMessage({
          type: "error",
          text: await financeWriteSentence(res, "Manual payment failed."),
        });
      }
    } catch {
      setSyncMessage({ type: "error", text: "Manual payment failed." });
    } finally {
      setManualWorkingId(null);
    }
  }

  useEffect(() => {
    loadAdminXeroContactGroups()
      .then((result) => setXeroContactGroupsList(result.groups))
      .catch((error: unknown) =>
        setXeroContactGroupsError(refusalMessageOr(error, "Failed to load Xero contact groups")),
      );
  }, []);

  const buildSubscriptionsSearchParams = useCallback(() => {
    const params = withoutDatasetQueryKeys(
      searchParams.toString(),
      SUBSCRIPTION_DATASET_QUERY_KEYS,
    );
    params.set("seasonYear", String(seasonYear));
    if (status !== "all") params.set("status", status);
    if (ageTier !== "all") params.set("ageTier", ageTier);
    if (xeroContactGroup !== "all") params.set("xeroContactGroup", xeroContactGroup);
    if (sortBy !== "member") params.set("sortBy", sortBy);
    if (sortDir !== getDefaultSortDir(sortBy)) params.set("sortDir", sortDir);
    setAdminListPageParam(params, page);
    return params;
  }, [seasonYear, status, ageTier, xeroContactGroup, sortBy, sortDir, page, searchParams]);

  const subscriptionsQuery = buildSubscriptionsSearchParams().toString();
  const currentSubscriptionsPath = subscriptionsQuery
    ? `${SUBSCRIPTIONS_HREF}?${subscriptionsQuery}`
    : SUBSCRIPTIONS_HREF;

  useAdminListUrlSync(currentSubscriptionsPath);

  const fetchData = useCallback(async () => {
    // #4961: a failed read clears the previous query's rows and counts, so last
    // season's figures never sit under this season's name. The Xero group flag
    // is the route's to report and is left as it was.
    const clearDataset = () => {
      setData([]);
      setTotal(0);
      setSummary(EMPTY_SUMMARY);
    };
    setLoading(true);
    try {
      const params = buildSubscriptionsSearchParams();
      params.set("status", status);
      params.set("ageTier", ageTier);
      params.set("page", String(page));
      params.set("pageSize", String(pageSize));
      params.set("sortBy", sortBy);
      params.set("sortDir", sortDir);
      const res = await fetch(`/api/admin/subscriptions?${params}`);
      if (res.ok) {
        const json = await res.json();
        setData(json.data);
        setTotal(json.total);
        setSummary(json.summary);
        setXeroContactGroupsLoaded(json.xeroContactGroupsLoaded !== false);
        setLoadError(null);
      } else {
        clearDataset();
        setLoadError(await financeLoadSentence(res, ADMIN_LOAD_FAILED_ERROR, SUBSCRIPTIONS_VIEW_FORBIDDEN));
      }
    } catch {
      clearDataset();
      setLoadError(ADMIN_LOAD_NETWORK_ERROR);
    } finally { setLoading(false); }
  }, [ageTier, buildSubscriptionsSearchParams, page, pageSize, sortBy, sortDir, status]);

  useEffect(() => { fetchData(); }, [fetchData]);
  const { totalPages } = adminListPage({ page, pageSize, total });
  // The manual mark-paid action column only exists for finance-edit users.
  const columnCount = canEditFinance ? 9 : 8;

  function toggleSort(column: SubscriptionSortBy) {
    setPage(1);
    if (sortBy === column) {
      setSortDir((current) => (current === "asc" ? "desc" : "asc"));
      return;
    }

    setSortBy(column);
    setSortDir(getDefaultSortDir(column));
  }

  const isDatasetDefault =
    status === "all" &&
    ageTier === "all" &&
    xeroContactGroup === "all" &&
    sortBy === "member" &&
    sortDir === getDefaultSortDir("member") &&
    page === 1;

  function resetDataset() {
    setStatus("all");
    setAgeTier("all");
    setXeroContactGroup("all");
    setSortBy("member");
    setSortDir(getDefaultSortDir("member"));
    setPage(1);
    const params = resetSubscriptionsDatasetSearchParams(searchParams.toString());
    replaceOwnSearch(params);
  }

  // Thin wrapper over the shared admin SortHeader (#1805): callback mode with the
  // page's existing toggleSort behaviour.
  function SubscriptionSortHeader({
    column,
    children,
  }: {
    column: SubscriptionSortBy;
    children: ReactNode;
  }) {
    return (
      <SortHeader
        active={sortBy === column}
        direction={sortDir}
        onSort={() => toggleSort(column)}
      >
        {children}
      </SortHeader>
    );
  }

  // Active-filter chips. Removing a chip resets just that filter to "all" (the
  // same effect as selecting the "All" option), so query semantics are unchanged.
  const filterChips: AdminFilterChip[] = [];
  if (status !== "all") {
    filterChips.push({
      key: "status",
      label: "Status",
      value: subscriptionStatusLabel(status),
      onRemove: () => { setStatus("all"); setPage(1); },
    });
  }
  if (ageTier !== "all") {
    filterChips.push({
      key: "ageTier",
      label: "Age group",
      value: getAgeTierLabel(ageTierOptions, ageTier),
      onRemove: () => { setAgeTier("all"); setPage(1); },
    });
  }
  if (xeroContactGroup !== "all") {
    filterChips.push({
      key: "xeroContactGroup",
      label: "Xero group",
      value:
        xeroContactGroupsList.find((group) => group.id === xeroContactGroup)?.name ??
        xeroContactGroup,
      onRemove: () => { setXeroContactGroup("all"); setPage(1); },
    });
  }

  return (
    <div className="space-y-6">
      {confirmDialog}
      <AdminPageHeader
        title="Subscriptions"
        description="Track member subscription status by season"
        actions={
          <>
            <ViewOnlyActionButton
              canEdit={canEditFinance}
              variant="outline"
              onClick={() => handleSync("incremental")}
              disabled={syncActionPending}
            >
              <RefreshCw className={`h-4 w-4 mr-1 ${syncing ? "animate-spin" : ""}`} />
              {syncing === "incremental" ? "Syncing..." : "Incremental Sync"}
            </ViewOnlyActionButton>
            <ViewOnlyActionButton
              canEdit={canEditFinance}
              variant="outline"
              onClick={() => handleSync("backfill")}
              disabled={syncActionPending}
            >
              <RefreshCw className={`h-4 w-4 mr-1 ${syncing ? "animate-spin" : ""}`} />
              {syncing === "backfill" ? "Repairing..." : "Repair Stale Linked Members"}
            </ViewOnlyActionButton>
          </>
        }
      />

      <SubscriptionBillingPanel seasonYear={seasonYear} />

      <AdminFilterBar
        idPrefix="subscriptions-filters"
        chips={filterChips}
        actions={
          <DatasetResetButton disabled={isDatasetDefault} onReset={resetDataset} />
        }
        primary={
          <>
            <div>
              <Label htmlFor="subscriptions-filter-season" className="text-xs">Season Year</Label>
              <Select value={String(seasonYear)} onValueChange={(v) => { setSeasonYear(Number(v)); setPage(1); setSyncMessage(null); }}>
                <SelectTrigger id="subscriptions-filter-season" className="w-48"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {yearOptions.map((y) => (
                    <SelectItem key={y} value={String(y)}>{season.selectLabel(y)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label htmlFor="subscriptions-filter-status" className="text-xs">Status</Label>
              <Select value={status} onValueChange={(v) => { setStatus(v); setPage(1); }}>
                <SelectTrigger id="subscriptions-filter-status" className="w-40"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All</SelectItem>
                  <SelectItem value="PAID">Paid</SelectItem>
                  <SelectItem value="UNPAID">Unpaid</SelectItem>
                  <SelectItem value="OVERDUE">Overdue</SelectItem>
                  <SelectItem value="NOT_INVOICED">Not Invoiced</SelectItem>
                  <SelectItem value="NOT_REQUIRED">Not Required</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label htmlFor="subscriptions-filter-age-group" className="text-xs">Age Group</Label>
              <Select value={ageTier} onValueChange={(v) => { setAgeTier(v as AgeTier | "all"); setPage(1); }}>
                <SelectTrigger id="subscriptions-filter-age-group" className="w-44"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Age Groups</SelectItem>
                  {ageTierOptions.map((option) => (
                    <SelectItem key={option.tier} value={option.tier}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {xeroContactGroupsList.length > 0 && (
              <div>
                <Label htmlFor="subscriptions-filter-xero-group" className="text-xs">Xero Contact Group</Label>
                <Select value={xeroContactGroup} onValueChange={(v) => { setXeroContactGroup(v); setPage(1); }}>
                  <SelectTrigger id="subscriptions-filter-xero-group" className="w-56"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All Xero Contact Groups</SelectItem>
                    {xeroContactGroupsList.map((group) => (
                      <SelectItem key={group.id} value={group.id}>
                        {group.name} ({group.contactCount})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            {/* The filter is missing because its groups did not load, not because there are none. */}
            {xeroContactGroupsError && (
              <p role="alert" className="max-w-xs self-end text-xs text-destructive">
                The Xero contact group filter is not available. {xeroContactGroupsError}
              </p>
            )}
          </>
        }
      />

      <div className="space-y-2">
        <p className="text-xs text-warning">
          Only linked members are checked in Xero. Unlinked members stay Not
          Invoiced until a Xero contact is linked or created.
        </p>
        <p className="text-xs text-muted-foreground">
          Incremental sync is the normal low-cost refresh. The repair action is a
          manual backfill for linked members who may be stuck after historical
          Xero invoices were created before the link existed.
        </p>
        {!xeroContactGroupsLoaded && (
          <p className="text-xs text-muted-foreground">
            Cached Xero contact groups have not been refreshed yet, so linked
            members may appear without group badges.
          </p>
        )}
      </div>

      {syncMessage && (
        <Alert variant={syncMessage.type === "success" ? "success" : "error"}>
          {syncMessage.text}
        </Alert>
      )}

      {/* #4961: no counts are drawn while the load has failed — zero Unpaid
          would read as a real answer. */}
      {loadError ? (
        <AdminLoadError
          title="Subscriptions could not be loaded"
          message={loadError}
          onRetry={fetchData}
          data-testid="subscriptions-load-error"
        />
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-4">
          <SummaryCard title="Total" icon={Users} value={summary.total} />
          <SummaryCard
            title="Paid"
            icon={CheckCircle2}
            iconClassName="text-success"
            valueClassName="text-success"
            value={summary.paid}
          />
          <SummaryCard
            title="Unpaid"
            icon={Clock}
            iconClassName="text-warning"
            valueClassName="text-warning"
            value={summary.unpaid}
          />
          <SummaryCard
            title="Overdue"
            icon={AlertCircle}
            iconClassName="text-danger"
            valueClassName="text-danger"
            value={summary.overdue}
          />
          <SummaryCard
            title="Not Required"
            icon={ShieldCheck}
            iconClassName="text-info"
            valueClassName="text-info"
            value={summary.notRequired}
          />
        </div>
      )}

      <AdminDataTable
        aria-label="Subscriptions"
        toolbar={
          loadError ? null : (
            <p>
              {total} subscription{total === 1 ? "" : "s"}
            </p>
          )
        }
      >
        <TableHeader>
          <TableRow>
            <SubscriptionSortHeader column="member">Member</SubscriptionSortHeader>
            <SubscriptionSortHeader column="email">Email</SubscriptionSortHeader>
            <TableHead>Access</TableHead>
            <SubscriptionSortHeader column="ageTier">Age Group</SubscriptionSortHeader>
            <SubscriptionSortHeader column="xeroContactGroup">Xero Contact Group</SubscriptionSortHeader>
            <SubscriptionSortHeader column="status">Status</SubscriptionSortHeader>
            <SubscriptionSortHeader column="xeroInvoice">Xero Invoice</SubscriptionSortHeader>
            <SubscriptionSortHeader column="paidAt">Paid Date</SubscriptionSortHeader>
            {canEditFinance ? <TableHead>Actions</TableHead> : null}
          </TableRow>
        </TableHeader>
        <TableBody>
          {loading ? (
            <TableRow>
              <TableCell colSpan={columnCount} className="py-10 text-center">
                <div className="flex justify-center">
                  <Spinner label="Loading subscriptions…" />
                </div>
              </TableCell>
            </TableRow>
          ) : loadError ? (
            <TableRow>
              <TableCell colSpan={columnCount} className="py-10 text-center text-muted-foreground">
                No subscriptions are shown because they could not be loaded.
              </TableCell>
            </TableRow>
          ) : data.length === 0 ? (
            <TableRow>
              <TableCell colSpan={columnCount} className="p-0">
                <EmptyState
                  icon={Users}
                  title="No subscriptions found"
                  description="No subscriptions match your current filters. Try a different season or status."
                />
              </TableCell>
            </TableRow>
          ) : (
            data.map((sub) => (
              <TableRow key={sub.id}>
                <TableCell className="font-medium">
                  <MemberDetailLink
                    canViewMembership={canViewMembership}
                    href={buildHrefWithReturnTo(
                      `${adminHref("member-detail", { id: sub.memberId })}`,
                      currentSubscriptionsPath,
                    )}
                    className="rounded-sm text-foreground hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {sub.member.lastName}, {sub.member.firstName}
                  </MemberDetailLink>
                </TableCell>
                <TableCell className="text-sm">{sub.member.email}</TableCell>
                <TableCell>
                  <MemberLoginStageChip member={sub.member} />
                </TableCell>
                <TableCell className="text-sm">{getAgeTierLabel(ageTierOptions, sub.member.ageTier)}</TableCell>
                <TableCell>
                  {sub.xeroContactGroups.length > 0 ? (
                    <div className="flex flex-wrap gap-1">
                      {sub.xeroContactGroups.map((group) => (
                        <span
                          key={group.id}
                          className={`inline-flex items-center rounded-md border border-transparent px-2 py-0.5 text-xs font-medium whitespace-nowrap ${CHIP_TONE_CLASSES[getXeroContactGroupTone(group.id)]}`}
                        >
                          {group.name}
                        </span>
                      ))}
                    </div>
                  ) : sub.member.xeroContactId && !sub.xeroContactGroupsLoaded ? (
                    <span className="text-xs text-muted-foreground">Cached groups not refreshed yet</span>
                  ) : (
                    "—"
                  )}
                </TableCell>
                <TableCell>
                  <StatusChip
                    kind="subscription"
                    value={sub.status as SubscriptionStatus}
                    label={sub.manuallyMarkedPaidAt ? `${subscriptionStatusLabel(sub.status)} (manual)` : undefined}
                    title={sub.manuallyMarkedPaidAt ? `Marked paid manually${sub.manualPaymentNote ? `: ${sub.manualPaymentNote}` : ""}` : undefined}
                  />
                  <SubscriptionBillingNote note={sub.billingNote} />
                </TableCell>
                <TableCell>
                  {sub.xeroInvoiceId ? (
                    <a
                      href={buildXeroInvoiceUrl(sub.xeroInvoiceId, { shortCode: xeroOrgShortCode })}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 rounded-sm text-xs text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {sub.xeroInvoiceNumber || sub.xeroInvoiceId.slice(0, 8)}
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  ) : "—"}
                </TableCell>
                <TableCell className="text-sm">{sub.paidAt ? clubTime.instantDate(requireInstant(sub.paidAt)) : "—"}</TableCell>
                {canEditFinance ? (
                  <TableCell>
                    {sub.id.startsWith("not-required:") ? (
                      "—"
                    ) : sub.manuallyMarkedPaidAt ? (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={manualWorkingId === sub.id}
                        onClick={() => openManualPayment(sub, "unpaid")}
                      >
                        <Undo2 className="h-4 w-4 mr-1" />
                        Mark as unpaid
                      </Button>
                    ) : sub.status !== "PAID" && sub.status !== "NOT_REQUIRED" && !sub.xeroInvoiceId ? (
                      // Manual mark-paid is for cash payments where NO Xero
                      // invoice exists (#1944 owner decision). A row with a Xero
                      // invoice link must be settled against the invoice in
                      // Xero, and a NOT_REQUIRED row has nothing to pay, so
                      // neither offers the action.
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={manualWorkingId === sub.id}
                        onClick={() => openManualPayment(sub, "paid")}
                      >
                        <CheckCircle2 className="h-4 w-4 mr-1" />
                        Mark as paid (manual)
                      </Button>
                    ) : (
                      "—"
                    )}
                  </TableCell>
                ) : null}
              </TableRow>
            ))
          )}
        </TableBody>
      </AdminDataTable>

      <ManualPaymentDialog
        target={manualTarget}
        submitting={manualWorkingId !== null}
        onCancel={() => setManualTarget(null)}
        onSubmit={submitManualPayment}
      />

      <Pagination
        as="div"
        aria-label="Subscriptions pagination"
        page={page}
        totalPages={totalPages}
        onPageChange={setPage}
        summary={formatAdminListRange({ page, pageSize, total })}
      />
    </div>
  );
}
