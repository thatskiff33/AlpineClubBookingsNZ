"use client";

import { useEffect, useRef, useState } from "react";

import { UncoveredNightsQuestion } from "@/components/uncovered-nights-question";
import { scrollToError } from "@/hooks/use-scroll-to-feedback";
import { uncoveredChildrenAsked, type UncoveredChildNights } from "@/lib/adult-supervision-question";
import type { PublicBookingRequestData } from "./public-booking-request-model";

type AskedRequest = Pick<PublicBookingRequestData, "id" | "version">;
type Asked = { sentAs: string; childNights: UncoveredChildNights[]; reason: string };

/**
 * The questions approvals answer when a public request has a child's night with no
 * adult (`INV-HOST-061`), and the officer's reason for each. One belongs to its request
 * exactly as it was sent: once the request or the chosen contact changes it is not
 * shown, and its reason is not sent.
 */
export function useApprovalNightsQuestion<Request extends AskedRequest>(
  contactFor: (request: Request) => string | undefined,
) {
  const [askedById, setAskedById] = useState<Record<string, Asked>>({});

  const sentAs = (request: Request) => JSON.stringify([request.version, contactFor(request) ?? null]);
  const questionFor = (request: Request): Asked | null => {
    const asked = askedById[request.id];
    return asked?.sentAs === sentAs(request) ? asked : null;
  };
  const keep = (request: Request, asked: Asked) => setAskedById((all) => ({ ...all, [request.id]: asked }));

  return {
    questionFor,
    setReason(request: Request, reason: string) {
      const asked = questionFor(request);
      if (asked) keep(request, { ...asked, reason });
    },
    /** What the approval sends: the reason, with the nights it was given for. */
    answerFor(request: Request): Record<string, unknown> {
      const asked = questionFor(request);
      return asked ? { adultSupervisionReason: asked.reason.trim(), adultSupervisionShown: asked.childNights } : {};
    },
    /**
     * Keeps the question from a refused approval. The first time, it says all there is to
     * say; asked again, the refusal's own sentence says the nights have changed. Null when
     * the refusal is about something else.
     */
    ask(request: Request, status: number, body: unknown): "first" | "again" | null {
      const childNights = uncoveredChildrenAsked(status, body);
      if (!childNights) return null;
      const before = questionFor(request);
      keep(request, { sentAs: sentAs(request), childNights, reason: before?.reason ?? "" });
      return before ? "again" : "first";
    },
    needsReason(request: Request): boolean {
      const asked = questionFor(request);
      return asked !== null && !asked.reason.trim();
    },
    approveLabel: (request: Request) =>
      questionFor(request) ? "Record the reason and approve" : "Approve & send payment link",
  };
}

/** The question above a request's approve button. It takes the focus when it appears. */
export function ApprovalNightsQuestion<Request extends AskedRequest>({
  nights,
  request,
  disabled,
}: {
  nights: ReturnType<typeof useApprovalNightsQuestion<Request>>;
  request: Request;
  disabled: boolean;
}) {
  const question = useRef<HTMLDivElement>(null);
  const asked = nights.questionFor(request);
  const isAsked = asked !== null;
  useEffect(() => {
    if (isAsked) scrollToError(question, { block: "center" });
  }, [isAsked]);

  return asked ? (
    <div ref={question} tabIndex={-1} role="group" aria-label="Nights with no adult" className="outline-none">
      <UncoveredNightsQuestion
        id={`approve-request-${request.id}`}
        childNights={asked.childNights}
        explanation="Nothing has been saved. Say why this is alright, then approve again. Your reason and your name are kept with the booking."
        reasonLabel="Reason"
        reason={asked.reason}
        onReasonChange={(reason) => nights.setReason(request, reason)}
        disabled={disabled}
      />
    </div>
  ) : null;
}
