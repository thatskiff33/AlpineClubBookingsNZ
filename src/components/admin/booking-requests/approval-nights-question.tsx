"use client";

import { useState } from "react";

import { UncoveredNightsQuestion } from "@/components/uncovered-nights-question";
import { uncoveredChildrenAsked, type UncoveredChildNights } from "@/lib/adult-supervision-question";
import type { PublicBookingRequestData } from "./public-booking-request-model";

type AskedRequest = Pick<PublicBookingRequestData, "id" | "version">;

/**
 * The question an approval answers when a public request has a child's night with no
 * adult (`INV-HOST-061`), and the officer's reason. It belongs to the request exactly
 * as it was sent: once the request or the chosen contact changes it is not shown, and
 * its reason is not sent.
 */
export function useApprovalNightsQuestion<Request extends AskedRequest>(
  contactFor: (request: Request) => string | undefined,
) {
  const [asked, setAsked] = useState<{ sentAs: string; childNights: UncoveredChildNights[] } | null>(null);
  const [reason, setReason] = useState("");

  const sentAs = (request: Request) => JSON.stringify([request.id, request.version, contactFor(request) ?? null]);
  const questionFor = (request: Request) => (asked?.sentAs === sentAs(request) ? asked.childNights : null);

  return {
    reason,
    setReason,
    questionFor,
    /** What the approval sends: the reason, with the nights it was given for. */
    answerFor(request: Request): Record<string, unknown> {
      const childNights = questionFor(request);
      return childNights ? { adultSupervisionReason: reason.trim(), adultSupervisionShown: childNights } : {};
    },
    /**
     * Keeps the question from a refused approval. The first time, it says all there is to
     * say; asked again, the refusal's own sentence says the nights have changed. Null when
     * the refusal is about something else.
     */
    ask(request: Request, status: number, body: unknown): "first" | "again" | null {
      const childNights = uncoveredChildrenAsked(status, body);
      if (!childNights) return null;
      const again = questionFor(request) !== null;
      if (!again) setReason("");
      setAsked({ sentAs: sentAs(request), childNights });
      return again ? "again" : "first";
    },
    needsReason: (request: Request) => questionFor(request) !== null && !reason.trim(),
    approveLabel: (request: Request) =>
      questionFor(request) ? "Record the reason and approve" : "Approve & send payment link",
  };
}

export function ApprovalNightsQuestion<Request extends AskedRequest>({
  nights,
  request,
  disabled,
}: {
  nights: ReturnType<typeof useApprovalNightsQuestion<Request>>;
  request: Request;
  disabled: boolean;
}) {
  const childNights = nights.questionFor(request);
  return childNights ? (
    <UncoveredNightsQuestion
      id={`approve-request-${request.id}`}
      childNights={childNights}
      explanation="Nothing has been saved. Say why this is alright, then approve again. Your reason and your name are kept with the booking."
      reasonLabel="Reason"
      reason={nights.reason}
      onReasonChange={nights.setReason}
      disabled={disabled}
    />
  ) : null;
}
