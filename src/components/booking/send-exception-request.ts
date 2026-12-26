import { sendWrite, type WriteWording } from "@/hooks/refused-write";
import { ApiRefusalError, apiErrorCodeFromBody } from "@/lib/api-error-message";
import type { PolicyExceptionCapacityMode } from "@/lib/booking-policy-exceptions";
import type { MemberExceptionProposal } from "@/lib/member-exception-requests";

/** What the create call answers with — the frozen article. */
export interface ExceptionRequestSubmitResult {
  id: string;
  proposal: MemberExceptionProposal;
  capacityHeld: boolean;
  /**
   * The request's own frozen HOLD-if-any-HOLD aggregate, for the receipt's
   * capacity sentence. Read from the create response rather than from the
   * refusal, so the receipt describes the request that was actually written.
   * Needed because `capacityHeld: false` has two causes and only one of them
   * means "this change needs no extra beds" — see
   * `memberExceptionCapacityWording`.
   */
  capacityMode: PolicyExceptionCapacityMode | null;
}

/**
 * A request that was refused, or whose outcome is unknown (#5347). The message
 * is the sentence to show. `code` is the route's own, so the card can name the
 * next step for the two 409s whose remedy is not "try again", and the caller can
 * put the dependant question back.
 */
export class ExceptionRequestRefusal extends ApiRefusalError {
  constructor(
    message: string,
    readonly code: string | null,
  ) {
    super(message);
  }
}

/**
 * Sends a booking-rule exception request from either door, the wizard or the
 * edit panel. Resolves only when the server confirmed it; anything else is
 * thrown as an {@link ExceptionRequestRefusal} worded by `write`.
 */
export async function sendExceptionRequest(
  url: string,
  payload: Record<string, unknown>,
  write: WriteWording,
): Promise<ExceptionRequestSubmitResult> {
  const reply = await sendWrite(
    () =>
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
    write,
  );
  if (!reply.ok) {
    throw new ExceptionRequestRefusal(reply.message, apiErrorCodeFromBody(reply.body));
  }
  const { id, proposal, capacityHeld, aggregateCapacityMode } = reply.body;
  return {
    id: String(id),
    proposal: proposal as MemberExceptionProposal,
    capacityHeld: capacityHeld === true,
    capacityMode:
      aggregateCapacityMode === "HOLD" || aggregateCapacityMode === "NO_HOLD"
        ? aggregateCapacityMode
        : null,
  };
}
