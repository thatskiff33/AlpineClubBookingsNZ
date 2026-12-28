"use client";

import { useClubFormat } from "@/components/club-format-provider";
import { useClubTime } from "@/components/club-time-provider";
import { adjustmentIsNamedDeduction, adjustmentIsOverlapMark, creditGrantedAt, OVERLAP_MARK_WHEN_TEXT, REACHED_MEMBER_AGAIN_TEXT } from "@/lib/admin-credit-grant-account";
import { formatPayloadInstantDate, formatPayloadInstantDateTimeOrRaw } from "@/lib/payload-instant";
import { formatCents, formatSignedCents } from "@/lib/utils";
import { XERO_CASH_CREDIT_KIND_WORD, xeroCashCreditDocumentText } from "@/lib/xero-cash-credit-kind-words";

/** A credit request as the approval screens read what it names off it: a mark that an overlap was sorted in Xero (#5682), or a deduction of a duplicate (ALP-1205). */
export interface OverlapMarkDetailFields {
  amountCents: number;
  /** The grant's request it names. A mark (a positive amount) adds no credit; a deduction takes only the named document's. */
  overlapGrantRequestId?: string | null;
  overlapGrantRequest?: { amountCents: number; createdAt: string; reviewedAt: string | null } | null;
  overlapXeroCashCredit?: { kind: "OVERPAYMENT" | "PREPAYMENT"; documentDate: string | null; totalCents: number } | null;
  /** What Xero held on the document at the last refresh, while the request waits. */
  overlapXeroFigures?: { remainingCents: number; readAt: string; leftOutsideAppCents: number | null; xeroShortOfCreditCents: number | null; unnamedDeductionsSinceGrantCents: number | null } | null;
  overlapWithdrawnAt?: string | null;
  overlapWithdrawnReason?: string | null;
}

/** A request's amount: signed and coloured for credit added or deducted, plain for a mark, which does neither. */
export function AdjustmentRequestAmount({ request }: { request: OverlapMarkDetailFields }) {
  const format = useClubFormat();
  if (adjustmentIsOverlapMark(request)) return <span className="font-medium">{formatCents(request.amountCents, format)}</span>;
  return (
    <span className={`font-medium ${request.amountCents > 0 ? "text-success-11" : "text-danger-11"}`}>
      {formatSignedCents(request.amountCents, format)}
    </span>
  );
}

/** The grant and the Xero document a mark or a deduction of a duplicate names, for the officer deciding it. Nothing for any other request. */
export function OverlapMarkDetails({ request }: { request: OverlapMarkDetailFields }) {
  const format = useClubFormat();
  const clubTime = useClubTime();
  const { overlapGrantRequest: grant, overlapXeroCashCredit: document, overlapXeroFigures: figures } = request;
  const isDeduction = adjustmentIsNamedDeduction(request);
  if (!(isDeduction || adjustmentIsOverlapMark(request)) || !grant || !document) return null;
  const word = XERO_CASH_CREDIT_KIND_WORD[document.kind];
  const left = figures && (figures.leftOutsideAppCents === null
    ? "What has left it outside the app cannot be judged until any credit being returned to it is back and the list is then refreshed from Xero"
    : `${formatCents(figures.leftOutsideAppCents, format)} of the ${word}'s ${formatCents(document.totalCents, format)} had left Xero outside the app, beyond the credit converted from it, and no approved mark or deduction of a duplicate accounts for it`);
  const short = figures?.xeroShortOfCreditCents
    ? ` Xero also holds ${formatCents(figures.xeroShortOfCreditCents, format)} less than the credit converted from this ${word} that is still in the app. ${isDeduction ? "This deduction may not explain that, yet once it is approved the page may stop listing it" : "This mark does not settle that"}: find out why before you approve.${isDeduction ? ` If that money was ${REACHED_MEMBER_AGAIN_TEXT}, deduct that much as well, with an ordinary deduction.` : ""}`
    : "";
  const grantText = `${formatCents(grant.amountCents, format)} on ${formatPayloadInstantDate(clubTime, creditGrantedAt(grant))}`;
  const documentText = `the Xero ${xeroCashCreditDocumentText(document, format)}`;
  const held = figures && `When Xero was last read, ${formatPayloadInstantDateTimeOrRaw(clubTime, figures.readAt)}, it held ${formatCents(figures.remainingCents, format)} on this ${word}.`;
  if (isDeduction) {
    // The app cannot tell whether an earlier deduction or a refund already dealt with the duplicate: only the approver can.
    return (
      <span className="block text-sm">
        {`Takes ${formatCents(-request.amountCents, format)} only from credit converted from ${documentText}, as the duplicate of the grant of ${grantText}.${figures ? ` ${held} Since the grant, ${formatCents(figures.unnamedDeductionsSinceGrantCents ?? 0, format)} was deducted without naming a duplicate, counting any since undone in Xero. ${left}.${short} If money that left Xero already settled any of this amount, reject this. If one of those deductions did, reject it too, unless the reason says the extra will be put back. Money ${REACHED_MEMBER_AGAIN_TEXT} does not settle it while they still have it twice.` : ""}`}
      </span>
    );
  }
  return (
    <span className="block text-sm">
      {`Grant of ${grantText}, beside ${documentText}. ${figures ? `${held} ${left}.${short} ` : ""}Approve ${OVERLAP_MARK_WHEN_TEXT}`}
    </span>
  );
}

/** That a decided mark was withdrawn, when and why. Nothing for a mark still in force. */
export function OverlapMarkWithdrawnNote({ request }: { request: OverlapMarkDetailFields }) {
  const clubTime = useClubTime();
  if (!request.overlapWithdrawnAt) return null;
  return <p className="text-warning-11">{`Mark withdrawn ${formatPayloadInstantDateTimeOrRaw(clubTime, request.overlapWithdrawnAt)}: ${request.overlapWithdrawnReason ?? ""}`}</p>;
}
