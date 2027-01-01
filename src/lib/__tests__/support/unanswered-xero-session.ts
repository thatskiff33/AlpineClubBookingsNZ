import type { XeroClient } from "xero-node";
import { XERO_REQUEST_TIME_LIMIT_MS, XeroRequestTimedOutError } from "@/lib/xero-request-time-limit";
import { xeroRejection, xeroRequestGoesOut } from "@/lib/__tests__/support/unanswered-xero-request";

type Api = XeroClient["accountingApi"];
type Session = { xero: XeroClient; tenantId: string };

/** A write that gets no clear answer: Xero made what was asked, or never got it. */
export type LostAnswer = "made" | "never-arrived";

/**
 * How the call ends (ALP-1198, ALP-1270). Each of these leaves the app not
 * knowing whether Xero has what was sent. A 5xx is answered to the app's
 * repeat too. The dead worker's call does not return (the harness's `workerDies`)
 * unless `answerLate` lets it.
 */
export const UNCLEAR_ENDINGS = ["time-out", "dropped", "503", "dead worker"] as const;
export type Ending = (typeof UNCLEAR_ENDINGS)[number] | Refusal;
/** And each of these leaves nothing in Xero, and the app knows it. A 429 is answered to all of the app's repeats. */
type Refusal = "never opened" | "timed out opening" | "400" | "429";
const CALLS_IT_ENDS: Partial<Record<Ending, number>> = { "503": 2, "429": 4 };
const REJECTIONS: Record<Exclude<Ending, "time-out" | "dead worker">, string> = {
  dropped: xeroRejection(0, "read ECONNRESET"),
  "503": xeroRejection(503, { Title: "Service unavailable", Status: 503 }),
  "never opened": xeroRejection(0, "connect ECONNREFUSED 127.0.0.1:443"),
  "timed out opening": xeroRejection(0, "connect ETIMEDOUT 203.0.113.1:443"),
  "400": xeroRejection(400, { Message: "Account code '999' is not a valid code" }),
  "429": xeroRejection(429, { Title: "Too many requests" }, { "retry-after": "0" }),
};
const LEAVES_NOTHING: readonly Ending[] = ["never opened", "timed out opening", "400", "429"];

function end(ending: Exclude<Ending, "dead worker">): Promise<never> {
  if (ending === "time-out") throw new XeroRequestTimedOutError(XERO_REQUEST_TIME_LIMIT_MS, true);
  // xero-node rejects with JSON text, not an Error.
  return Promise.reject(REJECTIONS[ending] as unknown as Error);
}

/**
 * A fake Xero session (`xeroTransport`) whose next call of one method ends
 * without a clear answer. `sent` lists every write method called since the last
 * `forget`, answered or not.
 */
export function withLostAnswers(session: Session) {
  const lost = new Map<string, { answer: LostAnswer; skip: number; ending: Ending; ends: number; reached: number }>();
  const sent: string[] = [];
  /** The calls of dead workers, each given its answer when called. */
  const hanging: Array<() => void> = [];
  const accountingApi = new Proxy(session.xero.accountingApi, {
    get(api, name, receiver) {
      const method: unknown = Reflect.get(api, name, receiver);
      if (typeof method !== "function" || typeof name !== "string") return method;
      return async (...args: unknown[]) => {
        const writes = /^(create|update|delete)/.test(name);
        if (writes) sent.push(name);
        const next = lost.get(name);
        if (next && next.skip > 0) lost.set(name, { ...next, skip: next.skip - 1 });
        if (!next || next.skip > 0) return Reflect.apply(method, api, args);
        // The app's limit learns that this request went out, as it does from the real client. Any other
        // call is the fake's to answer, and its refusals carry no status for the app to know them by.
        xeroRequestGoesOut(writes ? "POST" : "GET");
        if (next.reached + 1 >= next.ends) lost.delete(name);
        else lost.set(name, { ...next, reached: next.reached + 1 });
        const made = next.answer === "made" && !LEAVES_NOTHING.includes(next.ending) && next.reached === 0;
        const answer: unknown = made ? await Reflect.apply(method, api, args) : undefined;
        if (next.ending === "dead worker") return new Promise((resolve) => hanging.push(() => resolve(answer)));
        return end(next.ending);
      };
    },
  });
  const xero = new Proxy(session.xero, { get: (client, name, receiver) => (name === "accountingApi" ? accountingApi : Reflect.get(client, name, receiver)) });
  return {
    session: { xero, tenantId: session.tenantId } satisfies Session,
    /** The next call of `method` gets no clear answer; `skip` lets that many calls through first. */
    loseNext: (method: keyof Api & string, answer: LostAnswer, skip = 0, ending: Ending = "time-out") => { lost.set(method, { answer, skip, ending, ends: CALLS_IT_ENDS[ending] ?? 1, reached: 0 }); },
    /** Every loss asked for has happened: a test whose cut never ran proves nothing. */
    allLost: () => lost.size === 0,
    /** The dead workers were only stalled: each now hears what Xero made. */
    answerLate: () => { for (const answer of hanging.splice(0)) answer(); },
    sent,
    forget: () => { sent.length = 0; },
  };
}
