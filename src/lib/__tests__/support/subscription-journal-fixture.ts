import type { Prisma, PrismaClient } from "@prisma/client";
import { memberMoneyEventKeys } from "@/lib/member-money";

/**
 * #4519 (Ledger M7): rows and balances for the subscription journal's real-database
 * suites. Journal rows are append-only, so each suite names its own members and
 * charges by `prefix` and leaves them: the database is the race harness's throwaway.
 */
export function subscriptionJournalFixture(prefix: string, database: () => PrismaClient) {
  let sequence = 0;
  const next = (kind: string) => `${prefix}${kind}${++sequence}`;

  async function member(overrides: Partial<Prisma.MemberUncheckedCreateInput> = {}): Promise<string> {
    const id = next("m");
    await database().member.create({ data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Sam", lastName: id, ageTier: "ADULT", ...overrides } });
    return id;
  }

  /** A confirmed charge with its frozen components, covering `covered` (its recipient unless given). An earlier claim is released first, as a void or a close releases it. */
  async function charge(recipientMemberId: string, components: number[], overrides: Partial<Prisma.MembershipSubscriptionChargeUncheckedCreateInput> = {}, covered = [recipientMemberId]) {
    const id = next("c");
    const cents = components.reduce((sum, c) => sum + c, 0);
    const subscriptions = [];
    for (const memberId of covered) {
      subscriptions.push(await database().memberSubscription.upsert({
        where: { memberId_seasonYear: { memberId, seasonYear: 2026 } }, update: {}, create: { memberId, seasonYear: 2026, status: "NOT_INVOICED" }, select: { id: true, memberId: true } }));
    }
    await database().membershipSubscriptionChargeCoverage.updateMany({ where: { subscriptionId: { in: subscriptions.map((s) => s.id) }, releasedAt: null }, data: { releasedAt: new Date() } });
    const row = await database().membershipSubscriptionCharge.create({ data: {
      id, idempotencyKey: id, invoiceReference: id, seasonYear: 2026, source: "ANNUAL_BATCH", membershipTypeId: `${prefix}type`,
      membershipTypeKey: "adult", membershipTypeName: "Adult", billingBasis: covered.length > 1 ? "PER_FAMILY" : "PER_MEMBER", prorationRule: "NONE",
      annualAmountCents: cents, chargedAmountCents: cents, coveredMonths: 12, decisionDate: new Date("2026-07-01"),
      coverageStart: new Date("2026-04-01"), coverageEnd: new Date("2027-03-31"), createdAt: new Date("2026-07-01T00:00:00Z"),
      recipientMemberId, recipientName: "Sam", recipientEmail: `${recipientMemberId}@example.invalid`, dueDays: 20, ...overrides,
      components: { create: components.map((c, index) => ({ id: `${id}-k${index}`, label: `Part ${index}`, description: "part", annualAmountCents: c,
        chargedAmountCents: c, prorated: false, xeroAccountCode: "200", sortOrder: index })) },
      coverage: { create: subscriptions.map((subscription) => ({ subscriptionId: subscription.id, memberId: subscription.memberId, memberName: "Sam" })) },
    } });
    return {
      row, subscriptionIds: subscriptions.map((subscription) => subscription.id),
      facts: { chargeId: id, recipientMemberId, billingBasis: row.billingBasis, chargedAmountCents: cents, coveredSubscriptionIds: subscriptions.map((s) => s.id),
        components: components.map((c, index) => ({ id: `${id}-k${index}`, label: `Part ${index}`, chargedAmountCents: c })) },
    };
  }

  const cents = (lines: { side: string; amountCents: number }[]) => lines.reduce((sum, line) => sum + (line.side === "DEBIT" ? line.amountCents : -line.amountCents), 0);

  return {
    member, charge,
    /** What the member owes on their own account: debits less credits, no booking named. */
    balance: async (memberId: string) => cents(await database().memberMoneyLine.findMany({ where: { account: "MEMBER_RECEIVABLE", memberId, bookingId: null }, select: { side: true, amountCents: true } })),
    /** What the charge still asks for, across its components. */
    live: async (chargeId: string) => (await database().memberMoneyLine.findMany({ where: { account: "SUBSCRIPTION_REVENUE", chargeIdentity: { startsWith: `subscription:${chargeId}:` } },
      select: { side: true, grossCents: true, amountCents: true } })).reduce((sum, line) => sum + (line.side === "CREDIT" ? 1 : -1) * (line.grossCents ?? line.amountCents), 0),
    /** What is collected on the charge, its merge successors included. */
    collected: async (chargeId: string) => (await database().memberMoneyApplication.findMany({
      where: { obligation: { obligationKey: { startsWith: memberMoneyEventKeys.subscriptionCharge(chargeId) } } }, select: { amountCents: true, reversesApplicationId: true } }))
      .reduce((sum, application) => sum + (application.reversesApplicationId ? -application.amountCents : application.amountCents), 0),
    /** The charge's R18: its kind, and whether it is reversed. */
    r18: async (chargeId: string) => {
      const event = await database().memberMoneyEvent.findUnique({ where: { eventKey: memberMoneyEventKeys.subscriptionCharge(chargeId) },
        select: { kind: true, journal: { select: { reversedBy: { select: { id: true } } } } } });
      return event && { kind: event.kind, reversed: event.journal?.reversedBy != null };
    },
    /** Every journal fault the database itself can name on these members' batches. */
    faults: async () => database().$queryRaw<{ problem: string }[]>`
      SELECT unnest(member_money_batch_errors(j.id)) AS problem FROM "MemberMoneyJournal" j
      WHERE EXISTS (SELECT 1 FROM "MemberMoneySourceLink" s WHERE s."journalId" = j.id AND s."sourceId" LIKE ${`${prefix}%`})`,
  };
}
