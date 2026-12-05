"use client";

import { Checkbox } from "@/components/ui/checkbox";
import { useClubFormat } from "@/components/club-format-provider";
import { OWN_MONEY_GRANT_CONFIRMATION_LABEL, type OwnMoneyDocumentNotice, type OwnMoneyGrantConfirmation } from "@/lib/admin-credit-grant-account";
import { formatCents } from "@/lib/utils";

export function OwnMoneyGrantDocuments({ notice, confirmation, onConfirm, disabled }: {
  notice: OwnMoneyDocumentNotice | null | undefined;
  confirmation?: OwnMoneyGrantConfirmation;
  onConfirm?: (confirmation: OwnMoneyGrantConfirmation) => void;
  disabled?: boolean;
}) {
  const format = useClubFormat();
  if (!notice?.documents.length) return null;
  return (
    <div className="space-y-2 rounded-md border border-warning-6 bg-warning-3 p-3 text-sm">
      <p>This member already has open or converted money in Xero. If this grant is for the same money, use Xero Unallocated Payments instead.</p>
      <ul className="space-y-1">
        {notice.documents.map((document) => (
          <li key={document.id}>
            {document.kind === "OVERPAYMENT" ? "Overpayment" : "Prepayment"} {document.xeroDocumentId}, {document.documentDate ?? "date unknown"}: {formatCents(document.totalCents, { ...format, currencyCode: document.currencyCode })} total; {formatCents(document.remainingCents, { ...format, currencyCode: document.currencyCode })} open; {formatCents(document.convertedCents, { ...format, currencyCode: document.currencyCode })} converted to account credit.
          </li>
        ))}
      </ul>
      {onConfirm && (
        <label className="flex items-start gap-2">
          <Checkbox
            checked={confirmation?.snapshot === notice.snapshot && confirmation.confirmed}
            disabled={disabled}
            onCheckedChange={(confirmed) => onConfirm({ confirmed, snapshot: notice.snapshot })}
          />
          <span>{OWN_MONEY_GRANT_CONFIRMATION_LABEL}</span>
        </label>
      )}
    </div>
  );
}
