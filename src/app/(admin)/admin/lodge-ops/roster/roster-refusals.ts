export const ROSTER_LOAD_FALLBACK = "Roster could not be loaded. Try again."
export const ROSTER_UNREADABLE_LOAD =
  "Roster could not be loaded because the service returned an unreadable response. Try again."
export const VIEW_FORBIDDEN_REASON =
  "Your admin role cannot view the roster. Lodge view access is required. Refresh the page to see the latest permissions."

/**
 * A roster reply's body, or `null` and `unreadable: true` when it is not JSON
 * (a proxy's HTML error page), so the caller can word it with its own sentence.
 */
export async function readRosterReply(
  response: Response,
): Promise<{ body: unknown; unreadable: boolean }> {
  try {
    return { body: await response.json(), unreadable: false }
  } catch {
    return { body: null, unreadable: true }
  }
}
