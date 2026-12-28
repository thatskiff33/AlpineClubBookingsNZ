"use client";

import { useId, useState, type ReactNode } from "react";
import { ViewOnlyActionButton } from "@/components/admin/view-only-action";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MoneyInput } from "@/components/ui/money-input";
import { saveRefusalSentence } from "@/hooks/use-section-edit-state";
import type { OverlapNames } from "@/lib/admin-credit-grant-account";
import { amountFieldLabel, invalidAmountMessage } from "@/lib/amount-field-copy";
import { readApiObjectOrEmpty } from "@/lib/api-error-message";
import type { ClubFormat } from "@/lib/club-format";
import { parseDecimalDollarsToCents } from "@/lib/money-input";
import { unverifiedWriteMessage } from "@/lib/unverified-write-copy";
import { formatCentsPlain } from "@/lib/utils";

/**
 * A button that opens an amount and a reason, and sends them as a two-person
 * credit request (`POST /api/admin/members/[id]/credits`): a conversion of a
 * document, a mark that an overlap was sorted in Xero, or a deduction of a
 * duplicate (ALP-1205), whose amount is entered as a positive figure and sent as
 * a negative one. `source` is what the request names; a different finance
 * officer approves it.
 */
export function CreditRequestForm({
  openLabel,
  groupLabel,
  memberId,
  source,
  maxCents,
  overMaxMessage,
  initialReason,
  refusalFallback,
  sentWhat,
  sentMessage,
  canEdit,
  format,
  onRequested,
  onFailed,
  children,
}: {
  openLabel: string;
  groupLabel: string;
  memberId: string;
  source: { xeroCashCreditId: string } | { sortedInXero: OverlapNames } | { duplicateDeduction: OverlapNames };
  maxCents: number;
  overMaxMessage: string;
  initialReason: string;
  refusalFallback: string;
  /** What may have been saved when the reply is lost, for example "the conversion was sent for approval". */
  sentWhat: string;
  sentMessage: (cents: number) => string;
  canEdit: boolean | undefined;
  format: ClubFormat;
  onRequested: (message: string) => void;
  onFailed: (message: string) => void;
  /** What the officer should know before sending. */
  children: ReactNode;
}) {
  const formId = useId();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [idempotencyKey, setIdempotencyKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = () => {
    setAmount(formatCentsPlain(maxCents));
    setReason(initialReason);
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
    if (cents > maxCents) {
      setError(overMaxMessage);
      return;
    }
    if (!reason.trim()) {
      setError("Enter a reason.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/members/${memberId}/credits`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amountCents: "duplicateDeduction" in source ? -cents : cents, description: reason.trim(), idempotencyKey, ...source }),
      });
      const body = await readApiObjectOrEmpty(res);
      if (!res.ok) {
        setError(saveRefusalSentence(res.status, body, refusalFallback));
        return;
      }
      setOpen(false);
      onRequested(sentMessage(cents));
    } catch {
      // The request may have been saved before the reply was lost (#2668); the same key makes a retry safe.
      onFailed(unverifiedWriteMessage(sentWhat, "Check Manual Credit Approvals before trying again."));
    } finally {
      setSaving(false);
    }
  };

  if (!open) {
    return (
      <ViewOnlyActionButton canEdit={canEdit} size="sm" variant="outline" onClick={start}>
        {openLabel}
      </ViewOnlyActionButton>
    );
  }

  return (
    <div className="min-w-[16rem] space-y-2" role="group" aria-label={groupLabel}>
      <div className="space-y-1">
        <Label htmlFor={`${formId}-amount`}>{amountFieldLabel("Amount", format)}</Label>
        <MoneyInput id={`${formId}-amount`} value={amount} onValueChange={setAmount} />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${formId}-reason`}>Reason</Label>
        <Input id={`${formId}-reason`} value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} />
      </div>
      {error ? <p className="text-sm text-danger-11" role="alert">{error}</p> : null}
      {children}
      <div className="flex gap-2">
        <ViewOnlyActionButton canEdit={canEdit} size="sm" disabled={saving} onClick={() => void submit()}>
          {saving ? "Sending…" : "Send for approval"}
        </ViewOnlyActionButton>
        <Button size="sm" variant="ghost" disabled={saving} onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
