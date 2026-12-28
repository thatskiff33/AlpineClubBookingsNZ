"use client";

import { useId, useState } from "react";
import { ViewOnlyActionButton } from "@/components/admin/view-only-action";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { saveRefusalSentence } from "@/hooks/use-section-edit-state";
import { OVERLAP_MARK_WHEN_TEXT } from "@/lib/admin-credit-grant-account";
import { readApiObjectOrEmpty } from "@/lib/api-error-message";
import type { ClubFormat } from "@/lib/club-format";
import { formatStayDateOrNull } from "@/lib/club-time";
import { unverifiedWriteMessage } from "@/lib/unverified-write-copy";
import { formatCents } from "@/lib/utils";
import { XERO_CASH_CREDIT_KIND_WORD, xeroCashCreditDocumentText } from "@/lib/xero-cash-credit-kind-words";
import type { XeroCashCreditDuplicateGrant } from "@/lib/xero-cash-credit-mismatches";
import type { XeroCashCreditQueueMark, XeroCashCreditQueueRow } from "@/lib/xero-cash-credits";
import { CreditRequestForm } from "./credit-request-form";

interface OverlapMarkActionProps {
  canEdit: boolean | undefined;
  format: ClubFormat;
  /** The change was saved: show the message and read the list again. */
  onDone: (message: string) => void;
  onFailed: (message: string) => void;
}

/**
 * #5682 (`INV-PAY-187`): beside the advice to deduct, each grant it may come
 * from and the two ways to answer it. "Deduct the duplicate" (ALP-1205) takes
 * credit converted from this document only. "Mark as sorted in Xero" says
 * finance already settled the overlap there, and changes no credit. Both ask
 * for the same two-person approval as a credit, and while one waits neither is
 * offered, because the second would answer the same money again. A button that would be
 * refused is left out, with the reason and what to do instead in its place.
 */
export function DuplicateGrantActions({ row, grants, canEdit, format, onDone, onFailed }: OverlapMarkActionProps & {
  row: XeroCashCreditQueueRow;
  grants: readonly XeroCashCreditDuplicateGrant[];
}) {
  const word = XERO_CASH_CREDIT_KIND_WORD[row.kind];
  const documentText = `${word}${row.documentDate ? ` of ${formatStayDateOrNull(row.documentDate, format)}` : ""}`;
  return (
    <ul className="mt-2 space-y-2">
      {grants.map((grant) => {
        const grantText = `${formatCents(grant.amountCents, format)} granted on ${formatStayDateOrNull(grant.grantedOn, format)}`;
        const names = { grantRequestId: grant.requestId, xeroCashCreditId: row.id };
        const waitingMarkCents = row.overlapMarks.reduce((sum, mark) => sum + (mark.pending && mark.grantRequestId === grant.requestId ? mark.amountCents : 0), 0);
        return (
          <li key={grant.requestId} className="space-y-1">
            <p>{grantText}, up to {formatCents(grant.duplicateCents, format)} of it may be the same money.</p>
            {waitingMarkCents > 0 ? (
              <p>A mark for {formatCents(waitingMarkCents, format)} is waiting for a different finance officer in Manual Credit Approvals.</p>
            ) : grant.waitingDeductionCents > 0 ? (
              <p>A deduction of {formatCents(grant.waitingDeductionCents, format)} for this duplicate is waiting for a different finance officer in Manual Credit Approvals.</p>
            ) : (
              <>
                {grant.deductionLimitReason ? <p className="max-w-prose">{grant.deductionLimitReason}</p>
                  : grant.deductible ? null : <p>The member holds no unspent credit converted from this {word}, so there is nothing to deduct here now.</p>}
                {grant.markLimitReason ? <p className="max-w-prose">{grant.markLimitReason}</p> : null}
                <div className="flex flex-wrap items-start gap-2">
                  {grant.deductible ? (
                    <CreditRequestForm
                      openLabel="Deduct the duplicate"
                      groupLabel={`Deduct the duplicate of ${grantText}`}
                      memberId={grant.deductible.memberId}
                      source={{ duplicateDeduction: names }}
                      maxCents={grant.deductible.cents}
                      overMaxMessage={`At most ${formatCents(grant.deductible.cents, format)} of the credit converted from this ${word} can be deducted for this grant.`}
                      initialReason={`Duplicate of the ${documentText}`}
                      refusalFallback="Could not send the deduction for approval."
                      sentWhat="the deduction was sent for approval"
                      sentMessage={(cents) => `Deduction of ${formatCents(cents, format)} sent for approval. A different finance officer approves it in Manual Credit Approvals.`}
                      canEdit={canEdit}
                      format={format}
                      onRequested={onDone}
                      onFailed={onFailed}
                    >
                      <p className="max-w-prose text-xs">
                        {`Takes credit only from this ${word}, never the member's other credit. Do not use it for any part of this duplicate that was settled in Xero and the member does not have twice, or that was already deducted, unless this page says to deduct it and then put back the extra: if so, say that in the reason. A different finance officer must approve it. Afterwards finance resolves the same amount in Xero, without paying it to the member.`}
                      </p>
                    </CreditRequestForm>
                  ) : null}
                  {grant.markableCents > 0 ? (
                    <CreditRequestForm
                      openLabel="Mark as sorted in Xero"
                      groupLabel={`Mark the overlap with ${grantText} as sorted in Xero`}
                      memberId={grant.memberId}
                      source={{ sortedInXero: names }}
                      maxCents={grant.markableCents}
                      overMaxMessage={`At most ${formatCents(grant.markableCents, format)} of this grant can be marked.`}
                      initialReason={`Sorted in Xero on the ${documentText}`}
                      refusalFallback="Could not send the mark for approval."
                      sentWhat="the mark was sent for approval"
                      sentMessage={(cents) => `Mark that ${formatCents(cents, format)} was sorted in Xero sent for approval. A different finance officer approves it in Manual Credit Approvals.`}
                      canEdit={canEdit}
                      format={format}
                      onRequested={onDone}
                      onFailed={onFailed}
                    >
                      <p className="max-w-prose text-xs">
                        {`Mark it ${OVERLAP_MARK_WHEN_TEXT} A different finance officer must approve it. No credit is added or deducted, and nothing more can be converted.`}
                      </p>
                    </CreditRequestForm>
                  ) : null}
                </div>
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** A mark with the name of the member whose grant it is, or null when no row on the page is theirs. */
type ListedMark = XeroCashCreditQueueMark & { memberName: string | null };

/** Every mark waiting or in force, once each: a mark counts for its grant on every document the list shows. */
export function queueOverlapMarks(rows: readonly XeroCashCreditQueueRow[]): ListedMark[] {
  const names = new Map(rows.flatMap((row) => row.member ? [[row.member.id, row.member.name] as const] : []));
  return [...new Map(rows.flatMap((row) => row.overlapMarks.map((mark) => (
    [mark.requestId, { ...mark, memberName: names.get(mark.memberId) ?? null }] as const)))).values()];
}

/** The grant and the document a mark names: "$100.00 granted to Kim Jones on 1 Jul 2026, on the overpayment of $300.00 dated 1 Jun 2026, balance $60.00". */
const markedGrantText = (mark: ListedMark, amountCents: number, format: ClubFormat) =>
  `${formatCents(amountCents, format)} granted to ${mark.memberName ?? "another member"} on ${formatStayDateOrNull(mark.grantedOn, format)}, on the ${xeroCashCreditDocumentText(mark.document, format)}, balance ${formatCents(mark.document.remainingCents, format)}`;

/** The marks finance recorded, each approved one with Withdraw. */
export function OverlapMarkList({ marks, canEdit, format, onDone, onFailed }: OverlapMarkActionProps & { marks: readonly ListedMark[] }) {
  return (
    <section aria-labelledby="xero-unallocated-payments-marks" className="space-y-2">
      <h2 id="xero-unallocated-payments-marks" className="text-sm font-medium">Marked as sorted in Xero</h2>
      <p className="text-sm text-muted-foreground">
        Finance said some or all of an earlier grant was already dealt with, in Xero or by an ordinary deduction. Once a mark is approved, this page stops asking for the marked amount to be deducted. A mark still waiting for approval changes nothing yet. Withdraw a mark made by mistake.
      </p>
      <ul className="space-y-2">
        {marks.map((mark) => (
          <li key={mark.requestId} className="space-y-2 rounded-md border px-3 py-2 text-sm">
            <p>
              <span className="font-medium">{formatCents(mark.amountCents, format)}</span>
              {` of ${markedGrantText(mark, mark.grantAmountCents, format)}`}
              {mark.pending ? ": waiting for a different finance officer in Manual Credit Approvals" : ""}
            </p>
            {mark.pending ? null : <WithdrawMark mark={mark} canEdit={canEdit} format={format} onDone={onDone} onFailed={onFailed} />}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** One finance officer withdraws a mark, with a reason: it only brings the warning back. */
function WithdrawMark({ mark, canEdit, format, onDone, onFailed }: OverlapMarkActionProps & { mark: ListedMark }) {
  const reasonId = useId();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!reason.trim()) {
      setError("Enter a reason.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/members/${mark.memberId}/credits/${mark.requestId}/withdraw-mark`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: reason.trim() }),
      });
      const body = await readApiObjectOrEmpty(res);
      if (!res.ok) {
        setError(saveRefusalSentence(res.status, body, "Could not withdraw the mark."));
        return;
      }
      setOpen(false);
      onDone(`Mark for ${formatCents(mark.amountCents, format)} withdrawn. This page asks for a deduction again while the credit may still be held twice.`);
    } catch {
      onFailed(unverifiedWriteMessage("the mark was withdrawn", "Reload the page before trying again."));
    } finally {
      setSaving(false);
    }
  };

  if (!open) {
    return (
      <ViewOnlyActionButton
        canEdit={canEdit}
        size="sm"
        variant="outline"
        aria-label={`Withdraw the mark for ${markedGrantText(mark, mark.amountCents, format)}`}
        onClick={() => {
          setReason("");
          setError(null);
          setOpen(true);
        }}
      >
        Withdraw
      </ViewOnlyActionButton>
    );
  }

  return (
    <div className="max-w-md space-y-2" role="group" aria-label="Withdraw this mark">
      <div className="space-y-1">
        <Label htmlFor={reasonId}>Reason</Label>
        <Input id={reasonId} value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} />
      </div>
      {error ? <p className="text-sm text-danger-11" role="alert">{error}</p> : null}
      <div className="flex gap-2">
        <ViewOnlyActionButton canEdit={canEdit} size="sm" disabled={saving} onClick={() => void submit()}>
          {saving ? "Withdrawing…" : "Withdraw mark"}
        </ViewOnlyActionButton>
        <Button size="sm" variant="ghost" disabled={saving} onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
