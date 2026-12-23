import { keptWordedSentence } from "@/hooks/refused-write"
import { loadRefusalFromBody, saveRefusalSentence } from "@/hooks/use-section-edit-state"

/**
 * How the Finance > Xero screens word a refused request (#5347). It is the one
 * shared reading (`use-section-edit-state.ts`): a worded 403 keeps its own
 * sentence, a bare 403 is the shared save reason on a write and the screen's
 * own view-forbidden sentence on a read, and a 4xx shows the route's sentence.
 *
 * A 5xx is the one difference, and only for the two statuses the Xero routes
 * word for the officer when Xero itself failed or another update holds the
 * lock: a 502 (Xero's own `clientMessage`, "Xero is temporarily unavailable
 * ...", a refresh's "nothing was refreshed") and a 503 ("try again shortly").
 * Each screen's own fallback says less, so those keep the route's sentence.
 * Every other 5xx shows the screen's own message, so a route that ever answers
 * a 500 with internal text never reaches the officer (#5347's rule).
 */
const WORDED_XERO_STATUSES: ReadonlySet<number> = new Set([502, 503])

function keptFiveXx(status: number, body: unknown, fallback: string): string | null {
  return WORDED_XERO_STATUSES.has(status) ? keptWordedSentence(status, body, fallback, status) : null
}

/** The sentence for a refused write. */
export function xeroWriteSentence(status: number, body: unknown, fallback: string): string {
  return keptFiveXx(status, body, fallback) ?? saveRefusalSentence(status, body, fallback)
}

/** The sentence for a refused read, `viewForbidden` being its bare 403's. */
export function xeroLoadSentence(status: number, body: unknown, fallback: string, viewForbidden: string): string {
  return keptFiveXx(status, body, fallback) ?? loadRefusalFromBody(status, body, fallback, viewForbidden).message
}
