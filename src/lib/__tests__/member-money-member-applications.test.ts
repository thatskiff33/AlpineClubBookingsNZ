import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { prepareMemberApplications } from "@/lib/member-money/internal/member-applications";
import { buildMemberMoneyBatch } from "@/lib/member-money/internal/plan";
import { memberMoneyEventKeys } from "@/lib/member-money";
import { memberMoneyTestContext } from "./support/member-money-fixtures";

/** #4519 (Ledger M7): what a collection naming no booking is refused for, before any row is written. */
const root = memberMoneyEventKeys.subscriptionCharge("c1");
const journal = { currency: "NZD" };
const owed = { id: "o1", obligationKey: root, kind: "CHARGE", faceCents: 100, debtorKind: "MEMBER", memberId: "sam", organisationId: null, journal };
const cash = { id: "l1", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: 100, debtorKind: "MEMBER", memberId: "sam", organisationId: null, bookingId: null,
  obligationId: null, journal, source: { sourceKind: "SUBSCRIPTION" }, reversedBy: null as { id: string } | null };
type Applied = { id: string; sourceLineId: string; obligationId: string; amountCents: number; reversesApplicationId: string | null };

function prepare(input: { amountCents?: number; reverses?: string; liveChargeCents?: number | null; obligation?: object; line?: object; applied?: Applied[]; onBooking?: boolean }) {
  const eventKey = memberMoneyEventKeys.collect(memberMoneyEventKeys.subscriptionManualReceipt("c1"));
  const batch = buildMemberMoneyBatch(memberMoneyTestContext(), { kind: "ZERO", eventKey, origin: "APP", source: { kind: "SUBSCRIPTION", id: "c1", version: eventKey }, reason: "collect",
    applications: [{ key: "a", source: { lineId: "l1" }, obligationKey: root, amountCents: input.amountCents ?? 100, ...(input.reverses ? { reversesApplicationId: input.reverses } : {}) }] });
  const db = {
    memberMoneyObligation: { findMany: vi.fn(async () => [{ ...owed, ...input.obligation }]) },
    memberMoneyApplication: { findMany: vi.fn(async () => input.applied ?? []) },
    memberMoneyLine: { findFirst: vi.fn(async () => (input.onBooking ? { id: "x" } : null)), findMany: vi.fn(async () => [{ ...cash, ...input.line }]) },
  } as unknown as Prisma.TransactionClient;
  const live = input.liveChargeCents === undefined ? 100 : input.liveChargeCents;
  return prepareMemberApplications(db, batch, [], ["new"], live === null ? undefined : { liveChargeCents: live });
}
const before: Applied = { id: "a1", sourceLineId: "l1", obligationId: "o1", amountCents: 60, reversesApplicationId: null };

describe("a member's own collection (#4519)", () => {
  it("collects a charge from the member's own credit, and takes that back exactly once", async () => {
    await expect(prepare({})).resolves.toMatchObject({ applications: [] });
    await expect(prepare({ amountCents: 60, reverses: "a1", applied: [before], liveChargeCents: null })).resolves.toBeTruthy();
  });

  it.each([
    ["more than the charge's live amount, after a let-off", { liveChargeCents: 99 }, /C2: collect exceeds/],
    ["no live amount read by the caller", { liveChargeCents: null }, /needs its charge's live amount/],
    ["more than the cash", { line: { amountCents: 99 } }, /C1_source_cap/],
    ["another member's debt", { obligation: { memberId: "ella" } }, /debtor mismatch/],
    ["another currency", { line: { journal: { currency: "AUD" } } }, /mismatch/],
    ["cash that was reversed", { line: { reversedBy: { id: "r" } } }, /reversed source/],
    ["a refund's debt", { obligation: { kind: "REFUND" } }, /may only collect/],
    ["a debt on a booking", { onBooking: true }, /names a booking's obligation/],
    ["a reversal of another amount", { amountCents: 59, reverses: "a1", applied: [before] }, /not an exact unreversed application/],
    ["a second reversal", { amountCents: 60, reverses: "a1", applied: [before, { ...before, id: "a2", reversesApplicationId: "a1" }] }, /not an exact unreversed application/],
  ] as const)("refuses %s", async (_name, input, message) => {
    await expect(prepare(input as Parameters<typeof prepare>[0])).rejects.toThrow(message);
  });
});
