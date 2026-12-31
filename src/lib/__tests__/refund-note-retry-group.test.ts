/**
 * #4051 case 1: which refund-note rows are one note - an original and its
 * retries, by a shared correlation key or the retry's recorded original.
 */
import { describe, expect, it } from "vitest";
import { readRetryOfOperationId, refundNoteRetryGroups, retryOfOperationStamp } from "@/lib/refund-note-retry-group";
import { REDACTED_SECRET } from "@/lib/redact-sensitive-json";

const row = (id: string, correlationKey: string | null, retryOf?: string) => ({
  id,
  correlationKey,
  requestPayload: { refundAmountCents: 100, ...retryOfOperationStamp(retryOf) },
});

describe("refundNoteRetryGroups", () => {
  it("MUTATION: a shared correlation key is one group", () => {
    const groups = refundNoteRetryGroups([row("a", "k1"), row("b", "k1"), row("c", "k2")]);
    expect(groups.get("a")).toBe(groups.get("b"));
    expect(groups.get("c")).not.toBe(groups.get("a"));
  });

  it("MUTATION: a retry's recorded original joins them, through a chain of retries, whatever the keys", () => {
    const groups = refundNoteRetryGroups([row("r2", "k3", "r1"), row("r1", "k2", "o"), row("o", "k1"), row("x", null)]);
    expect(new Set([groups.get("o"), groups.get("r1"), groups.get("r2")]).size).toBe(1);
    expect(groups.get("x")).toBe("x");
  });

  const named = (id: string, correlationKey: string, names: object, retryOf?: string) => ({ ...row(id, correlationKey, retryOf), requestPayload: { ...row(id, correlationKey, retryOf).requestPayload, ...names } });

  it("MUTATION (ALP-1270): two retries under one key stay with the originals they name, and so does one under another original's key", () => {
    const groups = refundNoteRetryGroups([row("a", "k1"), row("b", "k2"), row("retry-a", "total", "a"), row("retry-b", "total", "b"), row("late-b", "k1", "b")]);
    expect(groups.get("retry-a")).toBe(groups.get("a"));
    expect([groups.get("retry-b"), groups.get("late-b")]).toEqual([groups.get("b"), groups.get("b")]);
    expect(groups.get("a")).not.toBe(groups.get("b"));
  });

  it.each(["reviewTaskId", "handBackTaskId", "paidAnotherWayTaskId", "cardRefundId", "refundRequestId"])("MUTATION (ALP-1270): two rows under one key that name a different %s are two notes; the same one, or none, is one", (key) => {
    const groups = refundNoteRetryGroups([named("a", "k", { [key]: "1" }), named("b", "k", { [key]: "2" }), named("a2", "k", { [key]: "1" }), row("none", "k")]);
    expect(groups.get("a")).not.toBe(groups.get("b"));
    expect(groups.get("a2")).toBe(groups.get("a"));
    expect(groups.get("none")).toBe(groups.get("a"));
  });

  it("a retry whose original is not among the rows stands alone; a row with no key and no original is its own group", () => {
    const groups = refundNoteRetryGroups([row("r", "k2", "elsewhere"), row("a", null), row("b", null)]);
    expect([groups.get("r"), groups.get("a"), groups.get("b")]).toEqual(["r", "a", "b"]);
  });
});

describe("the retry's recorded original", () => {
  it("is read back as stamped, and a missing or redacted value is none", () => {
    expect(retryOfOperationStamp(undefined)).toEqual({});
    expect(readRetryOfOperationId(retryOfOperationStamp("op_1"))).toBe("op_1");
    expect(readRetryOfOperationId({ retryOfOperationId: REDACTED_SECRET })).toBeNull();
    expect(readRetryOfOperationId(null)).toBeNull();
  });
});
