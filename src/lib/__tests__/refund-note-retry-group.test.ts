/**
 * #4051 case 1: which refund-note rows are one note - an original and its
 * retries, by a shared correlation key or the retry's recorded original.
 */
import { describe, expect, it } from "vitest";
import { readRetryOfOperationId, refundNoteRetryGroups, retryOfOperationStamp } from "@/lib/refund-note-retry-group";
import { REDACTED_SECRET } from "@/lib/redact-sensitive-json";

const row = (id: string, correlationKey: string | null, retryOf?: string, day = 1) => ({
  id,
  createdAt: new Date(Date.UTC(2026, 5, day)),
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

  const named = (id: string, correlationKey: string, names: object, day = 1) => ({ ...row(id, correlationKey, undefined, day), requestPayload: { ...row(id, correlationKey).requestPayload, ...names } });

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

  const orders = <T,>(rows: T[]): T[][] => (rows.length < 2 ? [rows] : rows.flatMap((first, at) => orders(rows.filter((_, index) => index !== at)).map((rest) => [first, ...rest])));
  /** Which rows are together, whatever the group is called. */
  const together = (rows: Parameters<typeof refundNoteRetryGroups>[0]) => {
    const groups = refundNoteRetryGroups(rows);
    return [...new Set(groups.values())].map((group) => rows.filter(({ id }) => groups.get(id) === group).map(({ id }) => id).sort().join("+")).sort();
  };

  it.each([
    ["the oldest", 1, 2, 3, ["a+none", "b"]],
    ["the newest, so it goes with the older of the two", 3, 1, 2, ["a+none", "b"]],
    ["between them", 2, 3, 1, ["a", "b+none"]],
    ["made in the same moment, so the id decides", 1, 1, 1, ["a+none", "b"]],
  ])("MUTATION (ALP-1270): a row that names nothing, %s, is grouped the same in every order the rows are read in", (_which, noneDay, aDay, bDay, expected) => {
    const rows = [named("none", "k", {}, noneDay), named("a", "k", { cardRefundId: "1" }, aDay), named("b", "k", { cardRefundId: "2" }, bDay)];
    expect(orders(rows)).toHaveLength(6);
    for (const order of orders(rows)) expect(together(order)).toEqual(expected);
  });

  it("MUTATION (ALP-1270): what a later row names becomes its note's: one that names another refund is not taken in through the row that named none", () => {
    expect(together([named("none", "k", {}, 1), named("a", "k", { cardRefundId: "1" }, 2), named("b", "k", { cardRefundId: "2" }, 3), named("a2", "k", { cardRefundId: "1" }, 4)])).toEqual(["a+a2+none", "b"]);
  });

  it("MUTATION (ALP-1270): a change's account credit note and the old version's Retry of it, under the note's other name and naming no original, are one note; a review task's share, another amount and the change's note against the invoice are not", () => {
    const key = (name: string, task = "", cents = 3000) => `booking-mod:edit:${task}${name}:${cents}:v1`;
    const keys = {
      queued: key("mod-account-credit-note"), retried: key("mod-unapplied-credit-note"),
      share: key("mod-account-credit-note", "review-task:t:"), shareRetried: key("mod-unapplied-credit-note", "review-task:t:"),
      dearer: key("mod-unapplied-credit-note", "", 4000), onInvoice: key("mod-credit-note"),
    };
    const groups = refundNoteRetryGroups(Object.entries(keys).map(([id, correlationKey], index) => ({ id, createdAt: new Date(Date.UTC(2026, 5, 1 + index)), correlationKey, requestPayload: {} })));
    expect(groups.get("retried")).toBe(groups.get("queued"));
    expect(groups.get("shareRetried")).toBe(groups.get("share"));
    expect(new Set(groups.values()).size).toBe(4);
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
