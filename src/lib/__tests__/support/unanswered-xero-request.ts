import { installXeroRequestTimeLimit } from "@/lib/xero-request-time-limit";

type RequestHook = Parameters<Parameters<typeof installXeroRequestTimeLimit>[0]["setDefaultAuthentication"]>[0];

/**
 * Hands one request to the app's real hook, as xero-node does before it sends
 * one: the app's limit then knows a write went out, as it knows a real one.
 */
export function xeroRequestGoesOut(method: "POST" | "GET" = "POST"): { method: string; signal?: AbortSignal } {
  let hook: RequestHook | undefined;
  installXeroRequestTimeLimit({ setDefaultAuthentication: (auth) => { hook = auth; } });
  const request: { method: string; signal?: AbortSignal } = { method };
  void hook!.applyToRequest(request as Parameters<RequestHook["applyToRequest"]>[0]);
  return request;
}

/** What xero-node rejects with, as the JSON text it is: status 0 and Node's own words where there was no answer. */
export const xeroRejection = (statusCode: number, body: unknown, headers: Record<string, string> = {}): string => JSON.stringify({ response: { statusCode, body, headers }, body });

/**
 * ALP-1198: what a mocked accounting write does when Xero never answers. It
 * settles only if the limit the caller runs under ends that request.
 */
export function neverAnsweredXeroWrite(): Promise<never> {
  const request = xeroRequestGoesOut();
  return new Promise((_, reject) => {
    request.signal?.addEventListener("abort", () => reject(new Error("canceled")));
  });
}
