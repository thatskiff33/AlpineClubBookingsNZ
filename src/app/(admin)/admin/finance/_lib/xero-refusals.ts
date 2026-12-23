import { keptWordedSentence } from "@/hooks/refused-write"
import { loadRefusalFromBody, saveRefusalSentence } from "@/hooks/use-section-edit-state"

/**
 * How the Finance > Xero screens word a refused request (#5347). It is the one
 * shared reading (`use-section-edit-state.ts`): a worded 403 keeps its own
 * sentence, a bare 403 is the shared save reason on a write and the screen's
 * own view-forbidden sentence on a read, and a 4xx shows the route's sentence.
 *
 * A 5xx is the one difference. The Xero routes word their 5xx for the officer
 * on purpose (Xero's own `clientMessage`: "Xero is temporarily unavailable ...",
 * a 503 "try again shortly", a refresh's "nothing was refreshed"), and each
 * screen's own fallback says less, so a 5xx keeps the route's sentence and only
 * a reply with none shows the screen's.
 */
function keptFiveXx(status: number, body: unknown, fallback: string): string | null {
  return keptWordedSentence(status, body, fallback, status >= 500 ? status : undefined)
}

/** The sentence for a refused write. */
export function xeroWriteSentence(status: number, body: unknown, fallback: string): string {
  return keptFiveXx(status, body, fallback) ?? saveRefusalSentence(status, body, fallback)
}

/** The sentence for a refused read, `viewForbidden` being its bare 403's. */
export function xeroLoadSentence(status: number, body: unknown, fallback: string, viewForbidden: string): string {
  return keptFiveXx(status, body, fallback) ?? loadRefusalFromBody(status, body, fallback, viewForbidden).message
}
