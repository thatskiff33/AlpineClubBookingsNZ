/**
 * The payout candidate cutoff is the frozen start, not the earliest capture (#4520).
 */
import { describe, expect, it } from "vitest";
import { readStripeProviderFactCandidates } from "@/lib/member-money/internal/provider-facts";

function sqlText(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === "object" && "strings" in value && Array.isArray((value as { strings: unknown }).strings)) {
    const nested = value as { strings: string[]; values: unknown[] };
    return nested.strings.map((part, index) => part + (index < nested.values.length ? sqlText(nested.values[index]) : "")).join("");
  }
  return "";
}

describe("readStripeProviderFactCandidates payout start", () => {
  it("uses the frozen instant and posts no payout when that instant was never stored", async () => {
    const payoutsFrom = new Date("2026-07-01T00:00:00.000Z");
    const seen: string[] = [];
    const db = {
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        seen.push(strings.join("") + values.map(sqlText).join(""));
        return [];
      },
      stripeBalanceTransactionEvidence: { findMany: async () => [] },
      memberMoneyEvent: { findMany: async () => [] },
    };
    await readStripeProviderFactCandidates(db as never, { limit: 10, currency: "NZD", payoutsFrom });
    expect(seen[0]).toContain("2026-07-01T00:00:00.000Z");
    expect(seen[0]).not.toContain("min(");
    await readStripeProviderFactCandidates(db as never, { limit: 10, currency: "NZD", payoutsFrom: null });
    expect(seen[1]).toContain("FALSE");
  });
});
