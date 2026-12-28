"use client";

import Link from "next/link";
import { RefreshCw, Wallet } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { AdminPageHeader } from "@/components/admin/admin-page-header";
import { AdminViewOnlySectionBanner, ViewOnlyActionButton } from "@/components/admin/view-only-action";
import { useClubFormat } from "@/components/club-format-provider";
import { useClubTime } from "@/components/club-time-provider";
import { FocusedActionError } from "@/components/focused-action-error";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useActionFailure } from "@/hooks/use-action-failure";
import { useAdminAreaEditAccess, useCanOpenAdminPath } from "@/hooks/use-admin-area-edit-access";
import { useXeroOrgShortCode } from "@/hooks/use-xero-org-short-code";
import { adminHref } from "@/lib/admin-hubs";
import { readApiObjectOrEmpty } from "@/lib/api-error-message";
import { loadRefusalFromBody } from "@/hooks/use-section-edit-state";
import { normaliseClubCurrencyCode, type ClubFormat } from "@/lib/club-format";
import { formatStayDateOrNull, requireInstant } from "@/lib/club-time";
import { unverifiedCashCreditRefresh } from "@/lib/unverified-write-copy";
import { formatCents, formatCentsPlain, formatCentsWithCurrencyCode } from "@/lib/utils";
import { buildXeroContactUrl } from "@/lib/xero-links";
import { UNALLOCATED_VIEW_FORBIDDEN } from "../../_lib/finance-refusals";
import { xeroWriteSentence } from "../../_lib/xero-refusals";
import { XERO_CASH_CREDIT_KIND_WORD, xeroCashCreditKindLabel } from "@/lib/xero-cash-credit-kind-words";
import type { XeroCashCreditQueue, XeroCashCreditQueueRow } from "@/lib/xero-cash-credits";
import { ConvertToCredit } from "./_components/convert-to-credit";
import { DuplicateGrantActions, OverlapMarkList, queueOverlapMarks } from "./_components/overlap-marks";

/** What `GET /api/admin/xero/cash-credits` sends: the server's own shapes, with the instant as JSON text. */
type QueueRow = XeroCashCreditQueueRow;
type Queue = Omit<XeroCashCreditQueue, "refreshedAt"> & { refreshedAt: string | null };

const LOAD_FALLBACK = "Could not load unallocated payments.";

function documentAmount(cents: number, row: QueueRow, format: ClubFormat) {
  if (row.currencyCode === format.currencyCode) return formatCents(cents, format);
  const currencyCode = normaliseClubCurrencyCode(row.currencyCode);
  return currencyCode ? formatCentsWithCurrencyCode(cents, { ...format, currencyCode }) : `${row.currencyCode} ${formatCentsPlain(cents)}`;
}

/**
 * The "Open contact in Xero" link's accessible name (#5359): its visible text
 * first (WCAG 2.5.3), then what the row itself shows (the balance as the row
 * shows it keeps two links for the same date and member apart), and the new tab.
 */
function contactLinkName(row: QueueRow, format: ClubFormat) {
  const date = formatStayDateOrNull(row.documentDate, format);
  const document = `${XERO_CASH_CREDIT_KIND_WORD[row.kind]}${date ? ` of ${date}` : " with no date"}`;
  const balance = documentAmount(row.remainingCents, row, format);
  return `Open contact in Xero for ${document}, balance ${balance}, ${row.member ? row.member.name : "no member linked"} (opens in a new tab)`;
}

/**
 * #5204: money a contact paid the club in Xero that no invoice has taken yet.
 * Finance sees each document and who it belongs to, and finance edit can
 * refresh the list from Xero. Above the list sits anything that went wrong
 * spending a document's credit on a booking's invoice or returning it
 * (`INV-PAY-168`): the failed operation's own message, the booking, and where
 * to retry, and where the app's credit and Xero's balance disagree (#5204,
 * owner decision 3). It is outside the table so a narrow screen never clips the
 * message. Finance edit can convert a linked member's document into credit,
 * for a second officer to approve (`ConvertToCredit`), and say the same way
 * that a possible duplicate was already sorted in Xero (`DuplicateGrantActions`).
 */
export default function XeroUnallocatedPaymentsPage() {
  const format = useClubFormat();
  const clubTime = useClubTime();
  const canEdit = useAdminAreaEditAccess("finance");
  // The booking page is gated on bookings, not finance: link to it only for an admin who may open it.
  const canOpenBookings = useCanOpenAdminPath(adminHref("bookings")) === true;
  const { shortCode } = useXeroOrgShortCode(true);
  const [queue, setQueue] = useState<Queue | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshStatus, setRefreshStatus] = useState<string | null>(null);
  const { error: actionError, attentionKey, fail: failAction, clear: clearActionError } = useActionFailure();

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const res = await fetch("/api/admin/xero/cash-credits");
      const body = await readApiObjectOrEmpty(res);
      if (!res.ok) throw loadRefusalFromBody(res.status, body, LOAD_FALLBACK, UNALLOCATED_VIEW_FORBIDDEN);
      setQueue(body as unknown as Queue);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : LOAD_FALLBACK);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    setRefreshStatus(null);
    clearActionError();
    try {
      const res = await fetch("/api/admin/xero/cash-credits", { method: "POST" });
      const body = await readApiObjectOrEmpty(res);
      if (!res.ok) {
        failAction(xeroWriteSentence(res.status, body, unverifiedCashCreditRefresh));
        return;
      }
      if (body.queue) {
        setQueue(body.queue as Queue);
        setLoadError(null);
        setRefreshStatus("Refreshed from Xero.");
      } else if (body.result) {
        setRefreshStatus("Refresh saved. Reload the page to see the list.");
      } else {
        failAction(unverifiedCashCreditRefresh);
      }
    } catch {
      // The server may have saved the refresh before the reply was lost (#2668).
      failAction(unverifiedCashCreditRefresh);
    } finally {
      setRefreshing(false);
    }
  }, [clearActionError, failAction]);

  const flagged = (queue?.rows ?? []).flatMap((row) => row.problems.map((problem) => ({ row, problem })));
  const marks = queueOverlapMarks(queue?.rows ?? []);
  // A request was sent or a mark withdrawn: say so, and read the list again.
  const saved = (message: string) => {
    clearActionError();
    setRefreshStatus(message);
    void load();
  };
  const outOfStep = (queue?.rows ?? []).flatMap((row) => row.mismatches.map((mismatch) => ({ row, mismatch })));

  return (
    <div>
      <AdminViewOnlySectionBanner canEdit={canEdit} className="mb-6" />
      <div className="space-y-6">
        <AdminPageHeader
          title="Xero Unallocated Payments"
          description="Overpayments and prepayments in Xero that no invoice has used yet, with the member each one belongs to, and any credit from one that Xero could not apply or return."
          actions={
            <ViewOnlyActionButton
              canEdit={canEdit}
              describeReason={false}
              variant="outline"
              size="sm"
              disabled={refreshing}
              onClick={() => void refresh()}
            >
              <RefreshCw className={`mr-1 h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />
              {refreshing ? "Refreshing…" : "Refresh from Xero"}
            </ViewOnlyActionButton>
          }
        />
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="font-medium">Last refreshed:</span>
          <span className="text-muted-foreground">
            {queue?.refreshedAt
              ? clubTime.instantDateTime(requireInstant(queue.refreshedAt))
              : queue
                ? "never. The list fills on the nightly refresh, or when you refresh from Xero."
                : "…"}
          </span>
        </div>
        {refreshStatus ? <p className="text-sm text-success" role="status">{refreshStatus}</p> : null}
        {loadError ? <p className="text-sm text-danger" role="alert">{loadError}</p> : null}
        <FocusedActionError id="xero-unallocated-payments-action-error" error={actionError} attentionKey={attentionKey} />

        {flagged.length > 0 ? (
          <section aria-labelledby="xero-unallocated-payments-attention" className="space-y-2">
            <h2 id="xero-unallocated-payments-attention" className="text-sm font-medium">Needs attention</h2>
            <ul className="space-y-2">
              {flagged.map(({ row, problem }) => (
                <li key={`${row.id}-${problem.kind}-${problem.bookingId}-${problem.operationId ?? "none"}`} className="rounded-md border border-danger-6 bg-danger-3 px-3 py-2 text-sm text-danger-11">
                  <p>{problem.message}</p>
                  <p className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
                    <span>
                      {problem.cents > 0 ? <span className="font-medium">{formatCents(problem.cents, format)}</span> : null}
                      {problem.cents > 0 ? " from the " : "The "}
                      {XERO_CASH_CREDIT_KIND_WORD[row.kind]}
                      {row.documentDate ? ` of ${formatStayDateOrNull(row.documentDate, format)}` : ""}
                      {row.member ? `, ${row.member.name}` : ""}
                    </span>
                    {canOpenBookings ? (
                      <Link href={`${adminHref("bookings")}/${problem.bookingId}`} className="underline">
                        Open booking
                      </Link>
                    ) : null}
                    {problem.operationId ? (
                      <Link href={`${adminHref("xero")}?section=operations`} className="underline">
                        Retry in Xero operations
                      </Link>
                    ) : null}
                  </p>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {outOfStep.length > 0 ? (
          <section aria-labelledby="xero-unallocated-payments-mismatch" className="space-y-2">
            <h2 id="xero-unallocated-payments-mismatch" className="text-sm font-medium">Out of step with the app</h2>
            <ul className="space-y-2">
              {outOfStep.map(({ row, mismatch }) => (
                <li key={`${row.id}-${mismatch.kind}`} className="rounded-md border border-warning-6 bg-warning-3 px-3 py-2 text-sm text-warning-11">
                  <p>{mismatch.message}</p>
                  <p className="mt-1">
                    <span className="font-medium">{formatCents(mismatch.cents, format)}</span>
                    {" on the "}
                    {XERO_CASH_CREDIT_KIND_WORD[row.kind]}
                    {row.documentDate ? ` of ${formatStayDateOrNull(row.documentDate, format)}` : ""}
                    {row.member ? `, ${row.member.name}` : ""}
                  </p>
                  {mismatch.parts && mismatch.parts.length > 0 ? (
                    <ul className="mt-1 list-disc space-y-1 pl-5">
                      {mismatch.parts.map((part) => (
                        <li key={part.message}>
                          <span className="font-medium">{formatCents(part.cents, format)}</span>
                          {": "}
                          {part.message}
                          {part.grants && part.grants.length > 0 ? (
                            <DuplicateGrantActions row={row} grants={part.grants} canEdit={canEdit} format={format} onDone={saved} onFailed={failAction} />
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {marks.length > 0 ? <OverlapMarkList marks={marks} canEdit={canEdit} format={format} onDone={saved} onFailed={failAction} /> : null}

        {queue && queue.rows.length === 0 ? (
          <EmptyState icon={Wallet} title="No unallocated payments" description="Xero showed no overpayment or prepayment with a balance left at the last refresh, and none needs attention or is out of step with the app." />
        ) : queue ? (
          <Card>
            <CardContent className="overflow-x-auto p-0">
              <Table>
                <TableCaption className="sr-only">Unallocated Xero overpayments and prepayments</TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead>Type</TableHead>
                    <TableHead>Date</TableHead>
                    <TableHead className="text-right">Balance</TableHead>
                    <TableHead>Member</TableHead>
                    <TableHead>Xero</TableHead>
                    <TableHead>Credit</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {queue.rows.map((row) => (
                    <TableRow key={row.id}>
                      <TableCell>{xeroCashCreditKindLabel(row.kind)}</TableCell>
                      <TableCell className="whitespace-nowrap">{formatStayDateOrNull(row.documentDate, format) ?? "No date"}</TableCell>
                      <TableCell className="whitespace-nowrap text-right">
                        <span className="font-medium">{documentAmount(row.remainingCents, row, format)}</span>
                        {row.remainingCents !== row.totalCents ? (
                          <span className="block text-xs text-muted-foreground">of {documentAmount(row.totalCents, row, format)}</span>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        {row.member ? (
                          <Link href={adminHref("member-detail", { id: row.member.id })} className="text-primary hover:underline">
                            {row.member.name}
                          </Link>
                        ) : (
                          <span className="text-muted-foreground">No member linked</span>
                        )}
                      </TableCell>
                      <TableCell>
                        {/* Xero documents no web address for an overpayment or prepayment;
                            the contact's page lists it. */}
                        <a href={buildXeroContactUrl(row.xeroContactId, { shortCode })} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline"
                          aria-label={contactLinkName(row, format)}>
                          Open contact in Xero
                        </a>
                      </TableCell>
                      <TableCell>
                        <ConvertToCredit
                          row={row}
                          canEdit={canEdit}
                          format={format}
                          onRequested={saved}
                          onFailed={failAction}
                        />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        ) : null}
      </div>
    </div>
  );
}
