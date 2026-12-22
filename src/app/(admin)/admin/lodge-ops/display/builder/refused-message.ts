import { saveErrorMessage, saveRefusalFromBody } from "@/hooks/use-section-edit-state";

// The save routes reject a malformed request body (chiefly an invalid key slug)
// with a bare `{ error: "Invalid request" }`. Client-side validation blocks that
// before Save, but if it ever reaches the server this maps the opaque string to a
// message pointing at the field, so the author never sees bare "Invalid request"
// (§U2/U3). Any other server error is passed through unchanged.
function friendlySaveError(raw: string | undefined | null): string | null {
  if (raw === "Invalid request") {
    return "Check the board key — use lower-case letters, numbers and hyphens only (e.g. foyer-board).";
  }
  return raw ?? null;
}

/**
 * The sentence for a refused save or preview. A worded refusal keeps its own
 * sentence (a worded 403 included), a bare 403 reads as the shared reason, and
 * a 5xx or unreadable reply reads as `fallback` (#5347). A reply that carries
 * only a validation list has no sentence: the list is the message.
 */
export function refusedMessage(
  status: number,
  body: { error?: string; errors?: unknown } | null,
  fallback: string,
): string | null {
  if (body?.errors && !body.error) return null;
  return friendlySaveError(saveErrorMessage(saveRefusalFromBody(status, body, fallback), fallback));
}
