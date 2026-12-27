"use client";

import { useClubFormat } from "@/components/club-format-provider";
import { useClubTime } from "@/components/club-time-provider";
import { adjustmentIsOverlapMark, creditGrantedAt, OVERLAP_MARK_WHEN_TEXT } from "@/lib/admin-credit-grant-account";
import { formatPayloadInstantDate, formatPayloadInstantDateTimeOrRaw } from "@/lib/payload-instant";
import { formatCents, formatSignedCents } from "@/lib/utils";
import { XERO_CASH_CREDIT_KIND_WORD, xeroCashCreditDocumentText } from "@/lib/xero-cash-credit-kind-words";

/** A credit request as the approval screens read a mark that an overlap was sorted in Xero off it (#5682). */
export interface OverlapMarkDetailFields {
  amountCents: number;
  /** The grant's request a mark names; such a request adds no credit. */
  overlapGrantRequestId?: string | null;
  overlapGrantRequest?: { amountCents: number; createdAt: string; reviewedAt: string | null } | null;
  overlapXeroCashCredit?: { kind: "OVERPAYMENT" | "PREPAYMENT"; documentDate: string | null; totalCents: number } | null;
  /** What Xero held on the document at the last refresh, while the mark waits. */
  overlapXeroFigures?: { remainingCents: number; readAt: string; leftOutsideAppCents: number | null; xeroShortOfCreditCents: number | null } | null;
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

/** The grant and the Xero document a mark names, for the officer deciding it. Nothing for any other request. */
export function OverlapMarkDetails({ request }: { request: OverlapMarkDetailFields }) {
  const format = useClubFormat();
  const clubTime = useClubTime();
  const { overlapGrantRequest: grant, overlapXeroCashCredit: document, overlapXeroFigures: figures } = request;
  if (!adjustmentIsOverlapMark(request) || !grant || !document) return null;
  const word = XERO_CASH_CREDIT_KIND_WORD[document.kind];
  const left = figures && (figures.leftOutsideAppCents === null
    ? "What has left it outside the app cannot be judged until any credit being returned to it is back and the list is then refreshed from Xero"
    : `${formatCents(figures.leftOutsideAppCents, format)} of the ${word}'s ${formatCents(document.totalCents, format)} had left Xero outside the app, beyond the credit converted from it, and is not covered by an approved mark`);
  const short = figures?.xeroShortOfCreditCents
    ? ` Xero also holds ${formatCents(figures.xeroShortOfCreditCents, format)} less than the credit converted from this ${word} that is still in the app. This mark does not settle that: find out why before you approve.`
    : "";
  return (
    <span className="block text-sm">
      {`Grant of ${formatCents(grant.amountCents, format)} on ${formatPayloadInstantDate(clubTime, creditGrantedAt(grant))}, beside the Xero ${xeroCashCreditDocumentText(document, format)}. ${figures ? `When Xero was last read, ${formatPayloadInstantDateTimeOrRaw(clubTime, figures.readAt)}, it held ${formatCents(figures.remainingCents, format)} on this ${word}. ${left}.${short} ` : ""}Approve ${OVERLAP_MARK_WHEN_TEXT}`}
    </span>
  );
}

/** That a decided mark was withdrawn, when and why. Nothing for a mark still in force. */
export function OverlapMarkWithdrawnNote({ request }: { request: OverlapMarkDetailFields }) {
  const clubTime = useClubTime();
  if (!request.overlapWithdrawnAt) return null;
  return <p className="text-warning-11">{`Mark withdrawn ${formatPayloadInstantDateTimeOrRaw(clubTime, request.overlapWithdrawnAt)}: ${request.overlapWithdrawnReason ?? ""}`}</p>;
}
