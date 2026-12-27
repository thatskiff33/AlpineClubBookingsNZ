"use client";

import type { ClubFormat } from "@/lib/club-format";
import { formatStayDateOrNull } from "@/lib/club-time";
import { formatCents } from "@/lib/utils";
import { XERO_CASH_CREDIT_KIND_WORD } from "@/lib/xero-cash-credit-kind-words";
import type { XeroCashCreditQueueRow } from "@/lib/xero-cash-credits";
import { CreditRequestForm } from "./credit-request-form";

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
  const blocked = convertBlockedReason(row, format);
  const word = XERO_CASH_CREDIT_KIND_WORD[row.kind];

  if (blocked || !row.member) {
    return <span className="text-sm text-muted-foreground">{blocked}</span>;
  }
  const { id: memberId, name } = row.member;

  return (
    <CreditRequestForm
      openLabel="Convert to credit"
      groupLabel={`Convert this ${word} to credit`}
      memberId={memberId}
      source={{ xeroCashCreditId: row.id }}
      maxCents={row.convertibleCents}
      overMaxMessage={`At most ${formatCents(row.convertibleCents, format)} of this ${word} is left to convert.`}
      initialReason={`Xero ${word}${row.documentDate ? ` of ${formatStayDateOrNull(row.documentDate, format)}` : ""} converted to credit`}
      refusalFallback="Could not send the conversion for approval."
      sentWhat="the conversion was sent for approval"
      sentMessage={(cents) => `Conversion of ${formatCents(cents, format)} for ${name} sent for approval. A different finance officer approves it in Manual Credit Approvals.`}
      canEdit={canEdit}
      format={format}
      onRequested={onRequested}
      onFailed={onFailed}
    >
      {row.convertLimitedBy === "EARLIER_OWN_MONEY_GRANT" ? (
        <p className="text-xs text-warning-11">
          Part of this {word} is held back: an earlier ordinary grant to this member may be the same money. It counts for what was not since deducted from its own credit. If the grant was for other money, finance applies the rest by hand in Xero; marking it as sorted does not release it here. See Out of step with the app.
        </p>
      ) : null}
      <p className="text-xs text-muted-foreground">
        A different finance officer must approve it. No credit note is raised: the money is already in Xero.
      </p>
    </CreditRequestForm>
  );
}
