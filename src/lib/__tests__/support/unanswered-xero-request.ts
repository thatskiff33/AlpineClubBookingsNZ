import { installXeroRequestTimeLimit } from "@/lib/xero-request-time-limit";

type RequestHook = Parameters<Parameters<typeof installXeroRequestTimeLimit>[0]["setDefaultAuthentication"]>[0];

/**
 * ALP-1198: what a mocked accounting write does when Xero never answers. It
 * hands its request to the app's real hook, as xero-node does, and then settles
 * only if the limit the caller runs under ends that request.
 */
export function neverAnsweredXeroWrite(): Promise<never> {
  let hook: RequestHook | undefined;
  installXeroRequestTimeLimit({ setDefaultAuthentication: (auth) => { hook = auth; } });
  const request: { method: string; signal?: AbortSignal } = { method: "POST" };
  void hook!.applyToRequest(request as Parameters<RequestHook["applyToRequest"]>[0]);
  return new Promise((_, reject) => {
    request.signal?.addEventListener("abort", () => reject(new Error("canceled")));
  });
}
