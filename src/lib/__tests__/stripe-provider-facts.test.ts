/**
 * The payout candidate cutoff is the frozen start, not the earliest capture (#4520).
 */
import { describe, expect, it } from "vitest";
import { memberMoneyEventKeys } from "@/lib/member-money";
import { readStripeProviderFactCandidates } from "@/lib/member-money/internal/provider-facts";
import type { StripeBalanceTransactionEvidence } from "@prisma/client";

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

  it("builds the fee's journal keys with the shared event keys and the shared derivation", async () => {
    const capture = memberMoneyEventKeys.capture("pi_1");
    const row = {
      id: "txn-1", type: "charge", reportingCategory: "charge", amountCents: 100, feeCents: 10, netCents: 90, currency: "nzd",
      feeDetails: [], sourceId: null, paymentIntentId: "pi_1", stripeRefundId: null, payoutId: null, stripeCreatedAt: new Date("2026-07-01T00:00:00.000Z"),
    } satisfies StripeBalanceTransactionEvidence;
    const db = {
      $queryRaw: async () => [{ id: "txn-1", kind: "FEE" }],
      stripeBalanceTransactionEvidence: { findMany: async () => [row] },
      memberMoneyEvent: { findMany: async ({ where }: { where: { eventKey: { in: string[] } } }) => {
        expect(where.eventKey.in).toContain(capture);
        return [{ eventKey: capture, journal: { reversedBy: { id: "rev" } } }];
      } },
    };
    const result = await readStripeProviderFactCandidates(db as never, { limit: 10, currency: "NZD", payoutsFrom: row.stripeCreatedAt });
    expect(result.journalledEventKeys).toEqual(new Set([capture]));
    expect(result.reversedEventKeys).toEqual(new Set([capture]));
  });
});
