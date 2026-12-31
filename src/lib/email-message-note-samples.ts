/**
 * The email registry's preview samples for the one-line notes about a member's
 * application, booking or waitlist offer (#2268). Moved out of `sampleValue` in
 * `email-message-registry.ts`, which is past its size ceiling; that function
 * asks here for these tokens.
 */

/** The sample for one of these tokens, or undefined for any other token. */
export function memberNoteSampleValue(token: string): string | undefined {
  if (token === "committeeNote") return "Committee note: Welcome aboard.\n\n";
  if (token === "adminNoteLine") {
    return "Admin note: Reviewed by the committee.\n\n";
  }
  if (token === "adminNotesLine") {
    return "Notes: Reviewed by the committee.\n\n";
  }
  if (token === "reasonNote") return "Reason: Moving overseas.\n\n";
  if (token === "nightsPassedNote") {
    return "You asked for 1 to 4 September. The night of 1 September has passed, so this offer is for the nights left.\n\n";
  }
  if (token === "rejoinProcessNote") {
    return "To rejoin later, submit a new membership application.\n\n";
  }
  if (token === "reviewNoteLine") {
    return "Review note: Approved on review.\n\n";
  }
  if (token === "reviewReasonNote") {
    return "This booking needs review: a child has a night with no adult who has agreed to come.\n\n";
  }
  return undefined;
}
