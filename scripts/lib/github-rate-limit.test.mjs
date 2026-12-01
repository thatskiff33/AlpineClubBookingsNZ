import { isRateLimited, requestedWaitMs } from "./github-rate-limit.mjs";

// #5362: the one reading of GitHub's rate-limit signal. Every reading comes
// from the answer's own headers, so these need no clock.
const sent = "Tue, 01 Dec 2026 21:00:00 GMT";
const at = (seconds) => new Date(Date.parse(sent) + seconds * 1000).toUTCString();

describe("GitHub's rate-limit signal (#5362)", () => {
  it("counts a 429, and a 403 only when GitHub says the budget is spent", () => {
    expect(isRateLimited(429, undefined)).toBe(true);
    expect(isRateLimited(403, new Headers({ "retry-after": at(30) }))).toBe(true);
    expect(isRateLimited(403, new Headers())).toBe(false);
    expect(isRateLimited(403, undefined)).toBe(false);
  });

  it("reads Retry-After in seconds, or as a date against the answer's own Date", () => {
    expect(requestedWaitMs(new Headers({ "retry-after": " 90 " }))).toBe(90_000);
    expect(requestedWaitMs(new Headers({ "retry-after": at(120), date: sent }))).toBe(120_000);
    // A date already past asks for no wait, never a negative one.
    expect(requestedWaitMs(new Headers({ "retry-after": at(-5), date: sent }))).toBe(0);
  });

  it("does not guess when a date has nothing to be measured against", () => {
    // Without the answer's Date, a Retry-After date or a reset instant would
    // have to be read against this machine's clock: the caller's backoff applies.
    expect(requestedWaitMs(new Headers({ "retry-after": at(120) }))).toBeUndefined();
    expect(requestedWaitMs(new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.parse(sent) / 1000 + 600) }))).toBeUndefined();
    expect(requestedWaitMs(new Headers({ "retry-after": "soon", date: sent }))).toBeUndefined();
  });

  it("reads the primary limit's reset against the answer's Date, only once the budget is spent", () => {
    const reset = String(Date.parse(sent) / 1000 + 600);
    expect(requestedWaitMs(new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset, date: sent }))).toBe(600_000);
    expect(requestedWaitMs(new Headers({ "x-ratelimit-remaining": "12", "x-ratelimit-reset": reset, date: sent }))).toBeUndefined();
    expect(requestedWaitMs(undefined)).toBeUndefined();
  });
});
