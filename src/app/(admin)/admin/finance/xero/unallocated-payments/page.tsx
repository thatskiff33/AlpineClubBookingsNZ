"use client";

import Link from "next/link";
import { RefreshCw, Wallet } from "lucide-react";
import { useCallback, useEffect, useId, useState } from "react";
import { AdminPageHeader } from "@/components/admin/admin-page-header";
import { AdminViewOnlySectionBanner, ViewOnlyActionButton } from "@/components/admin/view-only-action";
import { useClubFormat } from "@/components/club-format-provider";
import { useClubTime } from "@/components/club-time-provider";
import { FocusedActionError } from "@/components/focused-action-error";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MoneyInput } from "@/components/ui/money-input";
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useActionFailure } from "@/hooks/use-action-failure";
import { useAdminAreaEditAccess, useCanOpenAdminPath } from "@/hooks/use-admin-area-edit-access";
import { useXeroOrgShortCode } from "@/hooks/use-xero-org-short-code";
import { adminHref } from "@/lib/admin-hubs";
import { amountFieldLabel, invalidAmountMessage } from "@/lib/amount-field-copy";
import { readApiObjectOrEmpty } from "@/lib/api-error-message";
import { loadRefusalFromBody, saveRefusalSentence } from "@/hooks/use-section-edit-state";
import { normaliseClubCurrencyCode, type ClubFormat } from "@/lib/club-format";
import { formatStayDateOrNull, requireInstant } from "@/lib/club-time";
import { parseDecimalDollarsToCents } from "@/lib/money-input";
import { unverifiedCashCreditRefresh, unverifiedWriteMessage } from "@/lib/unverified-write-copy";
import { formatCents, formatCentsPlain, formatCentsWithCurrencyCode } from "@/lib/utils";
import { buildXeroContactUrl } from "@/lib/xero-links";
import { UNALLOCATED_VIEW_FORBIDDEN } from "../../_lib/finance-refusals";
import { xeroWriteSentence } from "../../_lib/xero-refusals";
import type { XeroCashCreditQueue, XeroCashCreditQueueRow } from "@/lib/xero-cash-credits";

/** What `GET /api/admin/xero/cash-credits` sends: the server's own shapes, with the instant as JSON text. */
type QueueRow = XeroCashCreditQueueRow;
type Queue = Omit<XeroCashCreditQueue, "refreshedAt"> & { refreshedAt: string | null };

const LOAD_FALLBACK = "Could not load unallocated payments.";

const KIND_LABEL: Record<QueueRow["kind"], string> = { OVERPAYMENT: "Overpayment", PREPAYMENT: "Prepayment" };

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
  const document = `${KIND_LABEL[row.kind].toLowerCase()}${date ? ` of ${date}` : " with no date"}`;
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
 * for a second officer to approve (`ConvertToCredit`).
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
                      {KIND_LABEL[row.kind].toLowerCase()}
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
                    {KIND_LABEL[row.kind].toLowerCase()}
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
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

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
                      <TableCell>{KIND_LABEL[row.kind]}</TableCell>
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
                          onRequested={(message) => {
                            clearActionError();
                            setRefreshStatus(message);
                            void load();
                          }}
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

/** Why a row cannot be converted, or null when it can. */
function convertBlockedReason(row: XeroCashCreditQueueRow, format: ClubFormat): string | null {
  // The Member column already says "No member linked".
  if (!row.member) return "Link the contact to a member to convert";
  if (row.currencyCode !== format.currencyCode) return "Not in the club's currency";
  if (row.convertibleCents > 0) return null;
  // The same reasons the conversion's cap gives (`conversionRoom`).
  if (row.convertLimitedBy === "BACKING_CHANGING") return "Its credit was changing as the list loaded; reload to try again";
  if (row.convertLimitedBy === "RETURNING") return "Credit is being returned to it; convert once that finishes";
  if (row.convertLimitedBy === "EARLIER_OWN_MONEY_GRANT") return "May already be credit: see Out of step with the app";
  // #5527: the app's own receipts for a member's own money.
  if (row.convertLimitedBy === "APP_RECEIPT") return "The app's receipt for a member's credit: already credit in the app";
  if (row.convertLimitedBy === "RECEIPT_PENDING") return "A receipt for this member's credit is still being recorded; convert once it is";
  if (row.convertLimitedBy === "POSSIBLE_RECEIPT_DUPLICATE") return "May be the app's receipt recorded twice: see Out of step with the app";
  return "Already credit in the app";
}

/**
 * #5204: Convert turns a document's balance into the linked member's credit.
 * It asks for the two-person credit adjustment (`POST
 * /api/admin/members/[id]/credits` naming the document); a different finance
 * officer approves it in Manual Credit Approvals or on the member's page,
 * where Xero's balance is read again. No credit note is raised.
 */
function ConvertToCredit({
  row,
  canEdit,
  format,
  onRequested,
  onFailed,
}: {
  row: XeroCashCreditQueueRow;
  canEdit: boolean | undefined;
  format: ClubFormat;
  onRequested: (message: string) => void;
  onFailed: (message: string) => void;
}) {
  const formId = useId();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [idempotencyKey, setIdempotencyKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const blocked = convertBlockedReason(row, format);
  const word = KIND_LABEL[row.kind].toLowerCase();

  if (blocked) {
    return <span className="text-sm text-muted-foreground">{blocked}</span>;
  }

  const start = () => {
    setAmount(formatCentsPlain(row.convertibleCents));
    setReason(`Xero ${word}${row.documentDate ? ` of ${formatStayDateOrNull(row.documentDate, format)}` : ""} converted to credit`);
    setIdempotencyKey(crypto.randomUUID());
    setError(null);
    setOpen(true);
  };

  const submit = async () => {
    const cents = parseDecimalDollarsToCents(amount);
    if (cents === null || cents <= 0) {
      setError(invalidAmountMessage(format, { what: "a positive amount" }));
      return;
    }
    if (cents > row.convertibleCents) {
      setError(`At most ${formatCents(row.convertibleCents, format)} of this ${word} is left to convert.`);
      return;
    }
    if (!reason.trim()) {
      setError("Enter a reason.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/members/${row.member!.id}/credits`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amountCents: cents, description: reason.trim(), idempotencyKey, xeroCashCreditId: row.id }),
      });
      const body = await readApiObjectOrEmpty(res);
      if (!res.ok) {
        setError(saveRefusalSentence(res.status, body, "Could not send the conversion for approval."));
        return;
      }
      setOpen(false);
      onRequested(
        `Conversion of ${formatCents(cents, format)} for ${row.member!.name} sent for approval. A different finance officer approves it in Manual Credit Approvals.`,
      );
    } catch {
      // The request may have been saved before the reply was lost (#2668); the same key makes a retry safe.
      onFailed(unverifiedWriteMessage("the conversion was sent for approval", "Check Manual Credit Approvals before trying again."));
    } finally {
      setSaving(false);
    }
  };

  if (!open) {
    return (
      <ViewOnlyActionButton canEdit={canEdit} describeReason={false} size="sm" variant="outline" onClick={start}>
        Convert to credit
      </ViewOnlyActionButton>
    );
  }

  return (
    <div className="min-w-[16rem] space-y-2" role="group" aria-label={`Convert this ${word} to credit`}>
      <div className="space-y-1">
        <Label htmlFor={`${formId}-amount`}>{amountFieldLabel("Amount", format)}</Label>
        <MoneyInput id={`${formId}-amount`} value={amount} onValueChange={setAmount} />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${formId}-reason`}>Reason</Label>
        <Input id={`${formId}-reason`} value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} />
      </div>
      {error ? <p className="text-sm text-danger-11" role="alert">{error}</p> : null}
      {row.convertLimitedBy === "EARLIER_OWN_MONEY_GRANT" ? (
        <p className="text-xs text-warning-11">
          Part of this {word} is held back: an earlier ordinary grant to this member may be the same money, and it counts in full. If the grant was for other money, finance applies the rest by hand in Xero; it cannot be released here. See Out of step with the app.
        </p>
      ) : null}
      <p className="text-xs text-muted-foreground">
        A different finance officer must approve it. No credit note is raised: the money is already in Xero.
      </p>
      <div className="flex gap-2">
        <ViewOnlyActionButton canEdit={canEdit} describeReason={false} size="sm" disabled={saving} onClick={() => void submit()}>
          {saving ? "Sending…" : "Send for approval"}
        </ViewOnlyActionButton>
        <Button size="sm" variant="ghost" disabled={saving} onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
