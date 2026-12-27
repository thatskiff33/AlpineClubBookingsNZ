"use client";

import { Checkbox } from "@/components/ui/checkbox";
import { useClubFormat } from "@/components/club-format-provider";
import {
  OWN_MONEY_GRANT_CONFIRMATION_LABEL,
  readOwnMoneyGrantConfirmationRecord,
  type OwnMoneyDocumentNotice,
  type OwnMoneyExistingDocument,
  type OwnMoneyGrantConfirmation,
} from "@/lib/admin-credit-grant-account";
import { formatCents } from "@/lib/utils";
import { xeroCashCreditKindLabel } from "@/lib/xero-cash-credit-kind-words";

export function OwnMoneyGrantDocuments({ notice, confirmation, onConfirm, disabled }: {
  notice: OwnMoneyDocumentNotice | null | undefined;
  confirmation?: OwnMoneyGrantConfirmation;
  onConfirm?: (confirmation: OwnMoneyGrantConfirmation) => void;
  disabled?: boolean;
}) {
  if (!notice?.documents.length) return null;
  return (
    <div className="space-y-2 rounded-md border border-warning-6 bg-warning-3 p-3 text-sm">
      <p>This member already has open or converted money in Xero. If this grant is for the same money, use Xero Unallocated Payments instead.</p>
      <DocumentList documents={notice.documents} />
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

function DocumentList({ documents }: { documents: readonly OwnMoneyExistingDocument[] }) {
  const format = useClubFormat();
  return (
    <ul className="space-y-1">
      {documents.map((document) => (
        <li key={document.id}>
          {xeroCashCreditKindLabel(document.kind)} {document.xeroDocumentId}, {document.documentDate ?? "date unknown"}: {formatCents(document.totalCents, { ...format, currencyCode: document.currencyCode })} total; {formatCents(document.remainingCents, { ...format, currencyCode: document.currencyCode })} open; {formatCents(document.convertedCents, { ...format, currencyCode: document.currencyCode })} converted to account credit.
        </li>
      ))}
    </ul>
  );
}

/** #5527: a decided grant's stored confirmation: the documents the approver was shown then, not today's. */
export function OwnMoneyGrantConfirmationRecord({ stored }: { stored: unknown }) {
  const record = readOwnMoneyGrantConfirmationRecord(stored);
  if (!record?.documents.length) return null;
  return (
    <div className="space-y-1 text-sm">
      <p className="text-muted-foreground">The approver confirmed this grant was different money from:</p>
      <DocumentList documents={record.documents} />
    </div>
  );
}
