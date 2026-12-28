import { describe, expect, it } from "vitest";

import { DEFAULT_XERO_MAX_RETRIES, DEFAULT_XERO_MAX_WAIT_SEC } from "@/lib/xero-api-client";
import { XERO_REQUEST_TIME_LIMIT_MS } from "@/lib/xero-request-time-limit";
import { STALE_RUNNING_XERO_OPERATION_MINUTES } from "@/lib/xero-stale-operations";
import { XERO_CREATE_TIME_LIMIT_MS } from "@/lib/xero-supplementary-invoice-attempts";
import { WEBHOOK_PROCESSING_LEASE_MINUTES } from "@/lib/webhook-processing-lease";

/**
 * ALP-1198 (`INV-INT-039`): the lease and the stale window rest on how long one
 * Xero call can last. Raising the limit, the tries or the waits must fail here
 * rather than make their comments false again.
 */
describe("one Xero call and the windows that wait for it (ALP-1198)", () => {
  const MINUTE_MS = 60_000;
  /** Every try unanswered to the last moment, and the longest rate-limit wait between each. */
  const longestCallMs = (DEFAULT_XERO_MAX_RETRIES + 1) * XERO_REQUEST_TIME_LIMIT_MS + DEFAULT_XERO_MAX_RETRIES * DEFAULT_XERO_MAX_WAIT_SEC * 1000;

  it("MUTATION: ends inside the webhook lease with a third of it to spare", () => {
    expect(longestCallMs).toBeLessThanOrEqual((WEBHOOK_PROCESSING_LEASE_MINUTES * MINUTE_MS * 2) / 3);
  });

  it("MUTATION: ends before a running operation is called stale, which is no later than the lease", () => {
    expect(longestCallMs).toBeLessThan(STALE_RUNNING_XERO_OPERATION_MINUTES * MINUTE_MS);
    expect(STALE_RUNNING_XERO_OPERATION_MINUTES).toBeLessThanOrEqual(WEBHOOK_PROCESSING_LEASE_MINUTES);
  });

  it("the extra invoice's own limit is the shorter one, so it is the one that ends its create", () => {
    expect(XERO_CREATE_TIME_LIMIT_MS).toBeLessThan(XERO_REQUEST_TIME_LIMIT_MS);
  });
});
