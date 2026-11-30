"use client";

import { useId, useState } from "react";
import { ViewOnlyActionButton } from "@/components/admin/view-only-action";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MoneyInput } from "@/components/ui/money-input";
import { apiErrorMessageFromBody, readApiObjectOrEmpty } from "@/lib/api-error-message";
import type { ClubFormat } from "@/lib/club-format";
import { parseDecimalDollarsToCents } from "@/lib/money-input";
import { unverifiedWriteMessage } from "@/lib/unverified-write-copy";
import { formatCents, formatCentsPlain } from "@/lib/utils";
import type { XeroCashCreditQueueRow } from "@/lib/xero-cash-credits";

const KIND_WORD: Record<XeroCashCreditQueueRow["kind"], string> = { OVERPAYMENT: "overpayment", PREPAYMENT: "prepayment" };

/** Why a row cannot be converted, or null when it can. */
export function convertBlockedReason(row: XeroCashCreditQueueRow, format: ClubFormat): string | null {
  // The Member column already says "No member linked".
  if (!row.member) return "Link the contact to a member to convert";
  if (row.currencyCode !== format.currencyCode) return "Not in the club's currency";
  if (row.convertibleCents <= 0) return "Already credit in the app";
  return null;
}

/**
 * #5204: Convert turns a document's balance into the linked member's credit.
 * It asks for the two-person credit adjustment (`POST
 * /api/admin/members/[id]/credits` naming the document); a different finance
 * officer approves it in Manual Credit Approvals or on the member's page,
 * where Xero's balance is read again. No credit note is raised.
 */
export function ConvertToCredit({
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
  const word = KIND_WORD[row.kind];

  if (blocked) {
    return <span className="text-sm text-muted-foreground">{blocked}</span>;
  }

  const start = () => {
    setAmount(formatCentsPlain(row.convertibleCents));
    setReason(`Xero ${word}${row.documentDate ? ` of ${row.documentDate}` : ""} converted to credit`);
    setIdempotencyKey(crypto.randomUUID());
    setError(null);
    setOpen(true);
  };

  const submit = async () => {
    const cents = parseDecimalDollarsToCents(amount);
    if (cents === null || cents <= 0) {
      setError("Enter an amount in dollars and cents, for example 25.00.");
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
        setError(apiErrorMessageFromBody(body, "Could not send the conversion for approval."));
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
        <Label htmlFor={`${formId}-amount`}>Amount ($)</Label>
        <MoneyInput id={`${formId}-amount`} value={amount} onValueChange={setAmount} />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${formId}-reason`}>Reason</Label>
        <Input id={`${formId}-reason`} value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} />
      </div>
      {error ? <p className="text-sm text-danger-11" role="alert">{error}</p> : null}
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
