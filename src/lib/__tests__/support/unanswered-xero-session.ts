import type { XeroClient } from "xero-node";
import { XERO_REQUEST_TIME_LIMIT_MS, XeroRequestTimedOutError } from "@/lib/xero-request-time-limit";

type Api = XeroClient["accountingApi"];
type Session = { xero: XeroClient; tenantId: string };

/** A write the app ends at its time limit: Xero made what was asked, or never got it. */
export type LostAnswer = "made" | "never-arrived";

/**
 * ALP-1198: a fake Xero session (`xeroTransport`) whose next call of one method
 * is ended at the app's time limit, with the error the app's own limit throws.
 * `sent` lists every write method called since the last `forget`, answered or not.
 */
export function withLostAnswers(session: Session) {
  const lost = new Map<string, { answer: LostAnswer; skip: number }>();
  const sent: string[] = [];
  const accountingApi = new Proxy(session.xero.accountingApi, {
    get(api, name, receiver) {
      const method: unknown = Reflect.get(api, name, receiver);
      if (typeof method !== "function" || typeof name !== "string") return method;
      return async (...args: unknown[]) => {
        if (/^(create|update|delete)/.test(name)) sent.push(name);
        const next = lost.get(name);
        if (next && next.skip === 0) lost.delete(name);
        else if (next) lost.set(name, { ...next, skip: next.skip - 1 });
        if (!next || next.skip > 0) return Reflect.apply(method, api, args);
        if (next.answer === "made") await Reflect.apply(method, api, args);
        throw new XeroRequestTimedOutError(XERO_REQUEST_TIME_LIMIT_MS, true);
      };
    },
  });
  const xero = new Proxy(session.xero, { get: (client, name, receiver) => (name === "accountingApi" ? accountingApi : Reflect.get(client, name, receiver)) });
  return {
    session: { xero, tenantId: session.tenantId } satisfies Session,
    /** The next call of `method` gets no answer; `skip` lets that many calls through first. */
    loseNext: (method: keyof Api & string, answer: LostAnswer, skip = 0) => { lost.set(method, { answer, skip }); },
    /** Every loss asked for has happened: a test whose cut never ran proves nothing. */
    allLost: () => lost.size === 0,
    sent,
    forget: () => { sent.length = 0; },
  };
}
