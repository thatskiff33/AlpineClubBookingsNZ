/**
 * The payout candidate cutoff is the frozen start, not the earliest capture (#4520).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemberMoneyPlanError, memberMoneyEventKeys } from "@/lib/member-money";
import { postStripeProviderFact, readStripeProviderFactCandidates } from "@/lib/member-money/internal/provider-facts";
import type { MemberMoneyPostingContext } from "@/lib/member-money";
import type { StripeProviderFact } from "@/lib/member-money/internal/provider-facts";
import type { StripeBalanceTransactionEvidence } from "@prisma/client";

const mockPostEvent = vi.hoisted(() => vi.fn());
vi.mock("@/lib/member-money/internal/post", () => ({
  postMemberMoneyEvent: (...args: unknown[]) => mockPostEvent(...args),
}));

function sqlText(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" || typeof value === "number") return String(value);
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
      memberMoneyLine: { findMany: async () => [] },
      memberMoneyEvent: { findMany: async ({ where }: { where: { eventKey: { in: string[] } } }) => {
        expect(where.eventKey.in).toContain(capture);
        return [{ eventKey: capture, journal: { reversedBy: { id: "rev" } } }];
      } },
    };
    const result = await readStripeProviderFactCandidates(db as never, { limit: 10, currency: "NZD", payoutsFrom: row.stripeCreatedAt });
    expect(result.journalledEventKeys).toEqual(new Set([capture]));
    expect(result.reversedEventKeys).toEqual(new Set([capture]));
  });

  it("selects a group receipt fee and includes its journal key without a per-child capture", async () => {
    const group = memberMoneyEventKeys.groupCardReceipt("settlement-1", "pi-group");
    const row = { id: "txn-group", paymentIntentId: "pi-group", stripeRefundId: null };
    const db = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: row.id, kind: "FEE" }]),
      stripeBalanceTransactionEvidence: { findMany: vi.fn().mockResolvedValue([row]) },
      memberMoneyLine: { findMany: vi.fn().mockResolvedValue([{ evidence: { stripePaymentIntentId: "pi-group" }, journal: { event: { eventKey: group, sourceIdentity: "settlement-1" } } }]) },
      memberMoneyEvent: { findMany: vi.fn().mockResolvedValue([{ eventKey: group, journal: { reversedBy: null } }]) },
    };
    const result = await readStripeProviderFactCandidates(db as never, { limit: 10, currency: "NZD", payoutsFrom: null });
    const [strings, ...values] = db.$queryRaw.mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]];
    const sql = sqlText({ strings: [...strings], values }).replace(/\s+/g, " ");
    // The one SQL spelling of `readStripeGroupReceiptKeys`: the receipt's own cash leg, under exactly its two keys.
    expect(sql).toContain(`OR e."paymentIntentId" IN (SELECT l.evidence ->> stripePaymentIntentId::text FROM "MemberMoneyLine" l`);
    expect(sql).toContain(`WHERE l.account = 'STRIPE_CLEARING' AND l.side = 'DEBIT' AND l.evidence ->> stripePaymentIntentId::text IS NOT NULL`);
    expect(sql).toContain(`m."eventKey" IN (group-receipt:::text || m."sourceIdentity", group-receipt:::text || m."sourceIdentity" || :stripe:::text || (l.evidence ->> stripePaymentIntentId::text))`);
    expect(sql).not.toContain("GroupBookingSettlement");
    expect(db.memberMoneyEvent.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { eventKey: { in: expect.arrayContaining([group]) } },
    }));
    expect(result.journalledEventKeys).toEqual(new Set([group]));
  });

  it("leaves out ids this run already skipped or refused", async () => {
    const seen: string[] = [];
    const db = {
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        seen.push(strings.join("") + values.map(sqlText).join(""));
        return [];
      },
      stripeBalanceTransactionEvidence: { findMany: async () => [] },
      memberMoneyEvent: { findMany: async () => [] },
    };
    await readStripeProviderFactCandidates(db as never, { limit: 10, currency: "NZD", payoutsFrom: null, excludeIds: ["txn-skip"] });
    expect(seen[0]).toContain("NOT IN");
    expect(seen[0]).toContain("txn-skip");
  });
});

const context = { currency: "NZD" } as MemberMoneyPostingContext;
const at = new Date("2026-07-01T00:00:00.000Z");

function fact(overrides: Partial<StripeProviderFact> & Pick<StripeProviderFact, "kind">): StripeProviderFact {
  return {
    id: "txn_1", type: "charge", reportingCategory: "charge", amountCents: 1_000, feeCents: 59, netCents: 941, currency: "nzd",
    feeDetails: [
      { type: "stripe_fee", amount: 50, currency: "nzd", description: null, application: null },
      { type: "tax", amount: 9, currency: "nzd", description: "GST", application: null },
    ],
    sourceId: "ch_1", paymentIntentId: "pi_1", stripeRefundId: null, payoutId: "po_1", stripeCreatedAt: at, ...overrides,
  };
}

describe("postStripeProviderFact plans", () => {
  beforeEach(() => {
    mockPostEvent.mockReset();
    mockPostEvent.mockResolvedValue({ replayed: false, eventId: "event-1", journalId: "journal-1" });
  });

  it("keeps Stripe's tax component on the fee leg", async () => {
    await postStripeProviderFact({} as never, context, fact({ kind: "FEE" }));
    const event = mockPostEvent.mock.calls[0][2] as { kind: string; legs: Array<{ account: string; amountCents: number; evidence: { component?: string } }> };
    expect(event.kind).toBe("FEE");
    expect(event.legs.filter((leg) => leg.account === "STRIPE_FEES").map((leg) => leg.evidence.component)).toEqual(["stripe_fee", "tax"]);
    expect(event.legs.find((leg) => leg.account === "STRIPE_CLEARING")?.amountCents).toBe(59);
    expect(event.legs.some((leg) => leg.account === "INPUT_GST" || leg.account === "GST_PAYABLE")).toBe(false);
  });

  it("posts the tax component to input GST when the club has chosen that", async () => {
    await postStripeProviderFact({} as never, { ...context, stripeFeeTaxTreatment: "INPUT_GST" }, fact({ kind: "FEE" }));
    const event = mockPostEvent.mock.calls[0][2] as { legs: Array<{ account: string; amountCents: number; evidence: { component?: string } }> };
    expect(event.legs.filter((leg) => leg.account === "STRIPE_FEES").map((leg) => [leg.evidence.component, leg.amountCents])).toEqual([["stripe_fee", 50]]);
    expect(event.legs.filter((leg) => leg.account === "INPUT_GST").map((leg) => [leg.evidence.component, leg.amountCents])).toEqual([["tax", 9]]);
    expect(event.legs.find((leg) => leg.account === "STRIPE_CLEARING")?.amountCents).toBe(59);
  });

  it("credits input GST when Stripe returns the tax on a refunded fee", async () => {
    await postStripeProviderFact({} as never, { ...context, stripeFeeTaxTreatment: "INPUT_GST" }, fact({
      kind: "FEE", type: "refund", amountCents: -1_000, feeCents: -59, netCents: -941,
      feeDetails: [
        { type: "stripe_fee", amount: -50, currency: "nzd", description: null, application: null },
        { type: "tax", amount: -9, currency: "nzd", description: "GST", application: null },
      ],
    }));
    const event = mockPostEvent.mock.calls[0][2] as { legs: Array<{ account: string; side: string; amountCents: number; evidence: { component?: string } }> };
    expect(event.legs.find((leg) => leg.account === "INPUT_GST")).toMatchObject({ side: "CREDIT", amountCents: 9, evidence: { component: "tax" } });
    expect(event.legs.find((leg) => leg.account === "STRIPE_FEES")).toMatchObject({ side: "CREDIT", amountCents: 50, evidence: { component: "stripe_fee" } });
    expect(event.legs.find((leg) => leg.account === "STRIPE_CLEARING")).toMatchObject({ side: "DEBIT", amountCents: 59 });
  });

  it("posts a payout's amount to the bank and a return the other way", async () => {
    await postStripeProviderFact({} as never, context, fact({ kind: "PAYOUT", type: "payout", amountCents: -8_000, feeCents: 0, feeDetails: [] }));
    const payout = mockPostEvent.mock.calls[0][2] as { kind: string; legs: Array<{ account: string; side: string; amountCents: number }> };
    expect(payout.kind).toBe("TRANSFER");
    expect(payout.legs.find((leg) => leg.account === "BANK")).toMatchObject({ side: "DEBIT", amountCents: 8_000 });
    await postStripeProviderFact({} as never, context, fact({ kind: "PAYOUT_RETURN", type: "payout_failure", amountCents: 8_000, feeCents: 0, feeDetails: [] }));
    const returned = mockPostEvent.mock.calls[1][2] as { legs: Array<{ account: string; side: string; amountCents: number }> };
    expect(returned.legs.find((leg) => leg.account === "BANK")).toMatchObject({ side: "CREDIT", amountCents: 8_000 });
  });

  it("refuses a fee the journal cannot post", async () => {
    await expect(postStripeProviderFact({} as never, context, fact({ kind: "FEE", currency: "aud" }))).rejects.toThrow(MemberMoneyPlanError);
    await expect(postStripeProviderFact({} as never, context, fact({ kind: "FEE", feeCents: 0, feeDetails: [] }))).rejects.toThrow(/carries no fee/);
    await expect(postStripeProviderFact({} as never, context, fact({ kind: "FEE", feeDetails: [{ type: "stripe_fee" }] }))).rejects.toThrow(/not Stripe's components/);
    await expect(postStripeProviderFact({} as never, context, fact({ kind: "FEE", feeCents: 59, feeDetails: [{ type: "stripe_fee", amount: 1 }] }))).rejects.toThrow(/do not sum/);
    await expect(postStripeProviderFact({} as never, context, fact({ kind: "PAYOUT", amountCents: 100, feeCents: 0, feeDetails: [] }))).rejects.toThrow(/wrong way/);
    expect(mockPostEvent).not.toHaveBeenCalled();
  });
});
