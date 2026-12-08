/**
 * Real-PostgreSQL proof of the Stripe fee and payout postings (#4520, Ledger M8
 * PR 2): R16 and R17 from evidence the real sweep stored, with the app's own
 * Stripe client served by `StripeFake` through the test transport. No live
 * Stripe call is made.
 *
 *  1. A fee posts once, two runs or not, and only once its capture's R06 is in
 *     the journal; a refund's returned fee posts the other way. Stripe's tax
 *     component stays a fee leg unless the club has chosen input GST.
 *  2. A payout posts its R17 only once Stripe says PAID (a manual one too), and
 *     its return only after that R17.
 *  3. A dispute, a payment the app did not create, another currency and an
 *     inactive journal post nothing; one fact the journal refuses does not stop
 *     the others.
 *  4. After the postings the clearing report balances the range's own items.
 *
 * The R06 and R12 here are synthetic batches under the real event keys, which is
 * all R16 reads of them; the real capture and refund doors are proven in their own
 * suites. Ordinary Vitest runs skip the file. Sekreton's `kept-change-realdb` check
 * runs it against a disposable loopback PostgreSQL; it cleans its own
 * `race-4520-` rows.
 */
import type { MemberMoneyAccount, MemberMoneySide, PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { StripeFake } from "@/test/providers/stripe-fake";
import { stripeTransport } from "@/test/providers/stripe-transport";
import { memberMoneyEventKeys, postMemberMoneyEvent } from "@/lib/member-money";
import { enableStripeProviderPostings } from "@/lib/stripe-provider-posting-settings";
import { releaseMemberMoneyEventsForTeardown } from "./support/booking-financial-history-teardown";
import { memberMoneyTestContext } from "./support/member-money-fixtures";
import { assertSafeRaceDbUrl } from "./support/race-db-url";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const P = "race-4520-post-";
const NOW = new Date("2026-07-01T00:00:00.000Z");
const context = memberMoneyTestContext();

let prisma: PrismaClient;
let sweep: typeof import("@/lib/stripe-balance-evidence-sync");
let postings: typeof import("@/lib/stripe-provider-postings");
let report: typeof import("@/lib/stripe-clearing-report");
let override: typeof import("@/lib/stripe-test-client-override");

const ours = { id: { startsWith: P } };

async function clean(): Promise<void> {
  await releaseMemberMoneyEventsForTeardown(prisma, P);
  await prisma.stripeBalanceTransactionEvidence.deleteMany({ where: ours });
  await prisma.stripePayout.deleteMany({ where: ours });
  await prisma.unrecognisedStripePayment.deleteMany({ where: { stripePaymentIntentId: { startsWith: P } } });
  await prisma.clubFormatSettings.deleteMany({ where: { currencyCode: "JPY" } });
  await prisma.stripeProviderPostingSettings.deleteMany({ where: { id: "default" } });
}

/** A member item's journal entry under its real key: clearing moved by `cents`, against the external control. */
async function postMemberItem(eventKey: ReturnType<typeof memberMoneyEventKeys.capture>, cents: number): Promise<void> {
  const clearing: MemberMoneySide = cents > 0 ? "DEBIT" : "CREDIT";
  await prisma.$transaction((tx) => postMemberMoneyEvent(tx, context, {
    kind: cents > 0 ? "RECEIPT" : "REFUND", eventKey, origin: "STRIPE", reason: "Synthetic member item",
    source: { kind: "PROVIDER_FACT", id: eventKey, version: "test" },
    legs: [
      { type: "amount", account: "STRIPE_CLEARING", side: clearing, amountCents: Math.abs(cents), evidence: {} },
      { type: "amount", account: "EXTERNAL_CONTROL", side: clearing === "DEBIT" ? "CREDIT" : "DEBIT", amountCents: Math.abs(cents), evidence: {} },
    ],
  }));
}

/** The legs one event posted, as [account, side, cents], sorted; null when the event is not in the journal. */
async function legsOf(eventKey: string): Promise<Array<[MemberMoneyAccount, MemberMoneySide, number]> | null> {
  const event = await prisma.memberMoneyEvent.findUnique({ where: { eventKey }, select: { journal: { select: { lines: { select: { account: true, side: true, amountCents: true } } } } } });
  if (!event?.journal) return null;
  return event.journal.lines.map((line): [MemberMoneyAccount, MemberMoneySide, number] => [line.account, line.side, line.amountCents]).sort();
}
const eventsOfOurs = () => prisma.memberMoneyEvent.count({ where: { eventKey: { contains: P }, kind: { in: ["FEE", "TRANSFER"] } } });

/** A capture before `NOW`, outside the report window this file reads, so enabling at `NOW` is allowed. */
async function postEarliestCapture(): Promise<void> {
  await prisma.$transaction((tx) => postMemberMoneyEvent(tx, memberMoneyTestContext({ effectiveAt: "2026-06-01T00:00:00.000Z" }), {
    kind: "RECEIPT", eventKey: memberMoneyEventKeys.capture(`${P}bound`), origin: "STRIPE", reason: "Earliest capture for the payout start",
    source: { kind: "PROVIDER_FACT", id: `${P}bound`, version: "test" },
    legs: [
      { type: "amount", account: "STRIPE_CLEARING", side: "DEBIT", amountCents: 1, evidence: {} },
      { type: "amount", account: "EXTERNAL_CONTROL", side: "CREDIT", amountCents: 1, evidence: {} },
    ],
  }));
}

function stripe(fake: StripeFake) {
  override.setStripeClientForTests(stripeTransport(fake).client);
}

(RUN ? describe : describe.skip)("the Stripe fee and payout postings, against PostgreSQL (#4520)", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Stripe fee and payout postings");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = (await import("@/lib/prisma")) as unknown as { prisma: PrismaClient });
    sweep = await import("@/lib/stripe-balance-evidence-sync");
    postings = await import("@/lib/stripe-provider-postings");
    report = await import("@/lib/stripe-clearing-report");
    override = await import("@/lib/stripe-test-client-override");
    await clean();
  }, 60_000);
  beforeEach(async () => {
    await clean();
    await postEarliestCapture();
    await enableStripeProviderPostings(prisma, NOW);
  });
  afterEach(() => override.resetStripeClientForTests());
  afterAll(async () => {
    if (!prisma) return;
    await clean();
  });

  it("posts a capture's fee once, after its R06, with Stripe's tax component as a fee leg; two runs post it once", async () => {
    const fake = new StripeFake(P);
    const intent = fake.createIntent("intent", "member-a", 20_000);
    fake.capture("capture", intent.id, 20_000);
    stripe(fake);
    await sweep.syncStripeBalanceEvidence({ now: NOW });
    const txn = await prisma.stripeBalanceTransactionEvidence.findFirstOrThrow({ where: { ...ours, type: "charge" } });
    // The fake's fee: 570 for Stripe, and an 86 tax component on it.
    expect(txn).toMatchObject({ feeCents: 656 });
    const feeKey = memberMoneyEventKeys.stripeFee(txn.id);

    // The fee arrives before the capture's R06: it waits, and is not even a candidate.
    expect(await postings.postStripeProviderFacts()).toMatchObject({ outcome: "posted" });
    expect(await legsOf(feeKey)).toBeNull();

    await postMemberItem(memberMoneyEventKeys.capture(intent.id), 20_000);
    const first = await postings.postStripeProviderFacts();
    expect(first).toMatchObject({ outcome: "posted", refused: [] });
    expect(await legsOf(feeKey)).toEqual([["STRIPE_CLEARING", "CREDIT", 656], ["STRIPE_FEES", "DEBIT", 570], ["STRIPE_FEES", "DEBIT", 86]].sort());
    const event = await prisma.memberMoneyEvent.findUniqueOrThrow({ where: { eventKey: feeKey } });
    expect(event).toMatchObject({ kind: "FEE", origin: "STRIPE", sourceKind: "PROVIDER_FACT", sourceIdentity: txn.id, effectiveAt: txn.stripeCreatedAt });
    // No member GST, and the default treatment does not open an input-GST leg.
    expect((await legsOf(feeKey))!.some(([account]) => account === "GST_PAYABLE" || account === "INPUT_GST")).toBe(false);

    await postings.postStripeProviderFacts();
    expect(await eventsOfOurs()).toBe(1);
  });

  it("posts Stripe's tax component to input GST when the club has chosen that", async () => {
    await prisma.stripeProviderPostingSettings.update({
      where: { id: "default" },
      data: { feeTaxTreatment: "INPUT_GST" },
    });
    const fake = new StripeFake(P);
    const intent = fake.createIntent("intent", "member-a", 20_000);
    fake.capture("capture", intent.id, 20_000);
    stripe(fake);
    await sweep.syncStripeBalanceEvidence({ now: NOW });
    const txn = await prisma.stripeBalanceTransactionEvidence.findFirstOrThrow({ where: { ...ours, type: "charge" } });
    await postMemberItem(memberMoneyEventKeys.capture(intent.id), 20_000);
    expect(await postings.postStripeProviderFacts()).toMatchObject({ outcome: "posted", refused: [] });
    expect(await legsOf(memberMoneyEventKeys.stripeFee(txn.id))).toEqual([
      ["INPUT_GST", "DEBIT", 86],
      ["STRIPE_CLEARING", "CREDIT", 656],
      ["STRIPE_FEES", "DEBIT", 570],
    ]);
    expect((await legsOf(memberMoneyEventKeys.stripeFee(txn.id)))!.some(([account]) => account === "GST_PAYABLE")).toBe(false);
  });

  it("posts a refund's returned fee the other way, against its R12", async () => {
    const fake = new StripeFake(P);
    const intent = fake.createIntent("intent", "member-a", 10_000);
    fake.capture("capture", intent.id, 10_000);
    const refund = fake.refundReturningFee("refund", intent.id, 4_000, 120);
    stripe(fake);
    await sweep.syncStripeBalanceEvidence({ now: NOW });
    await postMemberItem(memberMoneyEventKeys.capture(intent.id), 10_000);
    await postMemberItem(memberMoneyEventKeys.refund(refund.id), -4_000);
    expect(await postings.postStripeProviderFacts()).toMatchObject({ refused: [] });
    const txn = await prisma.stripeBalanceTransactionEvidence.findFirstOrThrow({ where: { ...ours, type: "refund" } });
    expect(txn.feeCents).toBe(-120);
    expect(await legsOf(memberMoneyEventKeys.stripeFee(txn.id))).toEqual([["STRIPE_CLEARING", "DEBIT", 120], ["STRIPE_FEES", "CREDIT", 120]].sort());
  });

  it("posts a payout only once Stripe says PAID, its return only after its R17, and a manual payout too", async () => {
    const fake = new StripeFake(P);
    // A day before the frozen payout start. A later back-fill must not start posting it.
    fake.advance(-86_400);
    const old = fake.payout("old", { automatic: false, amount: 700 });
    fake.advance(86_400);
    const intent = fake.createIntent("intent", "member-a", 5_000);
    fake.capture("capture", intent.id, 5_000);
    const automatic = fake.payout("payout", { automatic: true });
    const manual = fake.payout("manual", { automatic: false, amount: 1_000 });
    const early = fake.payout("early", { automatic: false, amount: 500 });
    stripe(fake);
    await sweep.syncStripeBalanceEvidence({ now: NOW, since: new Date(NOW.getTime() - 2 * 86_400_000) });
    await postMemberItem(memberMoneyEventKeys.capture(intent.id), 5_000);
    const own = async (payoutId: string, type = "payout") =>
      (await prisma.stripeBalanceTransactionEvidence.findFirstOrThrow({ where: { payoutId, type } })).id;

    // Pending: nothing.
    await postings.postStripeProviderFacts();
    expect(await legsOf(memberMoneyEventKeys.stripePayout(await own(automatic.id)))).toBeNull();

    // A payout the bank returns before it is ever paid posts neither side.
    fake.failPayout(early.id);
    fake.settlePayout(automatic.id, "paid");
    fake.settlePayout(manual.id, "paid");
    fake.settlePayout(old.id, "paid");
    await sweep.syncStripeBalanceEvidence({ now: NOW });
    expect(await postings.postStripeProviderFacts()).toMatchObject({ posted: { payouts: 2, payoutReturns: 0 }, refused: [] });
    expect(await legsOf(memberMoneyEventKeys.stripePayout(await own(automatic.id)))).toEqual([["BANK", "DEBIT", automatic.amount], ["STRIPE_CLEARING", "CREDIT", automatic.amount]]);
    expect(await legsOf(memberMoneyEventKeys.stripePayout(await own(manual.id)))).toEqual([["BANK", "DEBIT", 1_000], ["STRIPE_CLEARING", "CREDIT", 1_000]]);
    expect(await legsOf(memberMoneyEventKeys.stripePayout(await own(early.id)))).toBeNull();
    expect(await legsOf(memberMoneyEventKeys.stripePayout(await own(old.id)))).toBeNull();
    expect(await legsOf(memberMoneyEventKeys.stripePayoutReturn(await own(early.id, "payout_failure")))).toBeNull();

    // Paid, then returned by the bank: the return posts the opposite, once.
    fake.failPayout(manual.id);
    await sweep.syncStripeBalanceEvidence({ now: NOW });
    expect(await postings.postStripeProviderFacts()).toMatchObject({ posted: { payoutReturns: 1 } });
    await postings.postStripeProviderFacts();
    expect(await legsOf(memberMoneyEventKeys.stripePayoutReturn(await own(manual.id, "payout_failure"))))
      .toEqual([["BANK", "CREDIT", 1_000], ["STRIPE_CLEARING", "DEBIT", 1_000]]);
    // Two R17s, one return, and the capture's own R16.
    expect(await eventsOfOurs()).toBe(4);
  });

  it("posts nothing for a dispute, a payment the app did not create, or another currency, and a refused fact stops no other", async () => {
    const fake = new StripeFake(P);
    const member = fake.createIntent("member", "member-a", 6_000);
    fake.capture("member-capture", member.id, 6_000);
    const stranger = fake.createIntent("stranger", "nobody", 3_000);
    fake.capture("stranger-capture", stranger.id, 3_000);
    fake.dispute(member.id, 6_000);
    stripe(fake);
    await sweep.syncStripeBalanceEvidence({ now: NOW });
    await postMemberItem(memberMoneyEventKeys.capture(member.id), 6_000);
    await prisma.unrecognisedStripePayment.create({ data: { stripePaymentIntentId: stranger.id, amountCents: 3_000, currency: "nzd", stripeCreatedAt: NOW, stripeEventId: `${P}event` } });
    // An AUD capture under an R06 the journal holds, and a fee whose stored components disagree with it.
    await prisma.stripeBalanceTransactionEvidence.createMany({ data: [
      { id: `${P}txn-aud`, type: "charge", reportingCategory: "charge", amountCents: 1_000, feeCents: 40, netCents: 960, currency: "aud", paymentIntentId: member.id,
        feeDetails: [{ type: "stripe_fee", amount: 40, currency: "aud", description: "Stripe processing fees", application: null }], stripeCreatedAt: NOW },
      { id: `${P}txn-bad`, type: "charge", reportingCategory: "charge", amountCents: 1_000, feeCents: 40, netCents: 960, currency: "nzd", paymentIntentId: member.id,
        feeDetails: [{ type: "stripe_fee", amount: 30, currency: "nzd", description: "Stripe processing fees", application: null }], stripeCreatedAt: NOW },
    ] });

    const result = await postings.postStripeProviderFacts();
    expect(result).toMatchObject({ outcome: "posted", refused: [{ id: `${P}txn-bad`, problem: expect.stringContaining("do not sum to its fee") }] });
    // The member capture's fee posted despite the refused one beside it.
    const memberTxn = await prisma.stripeBalanceTransactionEvidence.findFirstOrThrow({ where: { ...ours, type: "charge", paymentIntentId: member.id, currency: "nzd", id: { not: `${P}txn-bad` } } });
    expect(await legsOf(memberMoneyEventKeys.stripeFee(memberTxn.id))).not.toBeNull();
    const dispute = await prisma.stripeBalanceTransactionEvidence.findFirstOrThrow({ where: { ...ours, reportingCategory: "dispute" } });
    const strangerTxn = await prisma.stripeBalanceTransactionEvidence.findFirstOrThrow({ where: { ...ours, paymentIntentId: stranger.id } });
    for (const id of [dispute.id, strangerTxn.id, `${P}txn-aud`]) expect(await legsOf(memberMoneyEventKeys.stripeFee(id))).toBeNull();
    expect(await eventsOfOurs()).toBe(1);
  });

  it("counts one insert when two runs post the same fee together", async () => {
    const fake = new StripeFake(P);
    const intent = fake.createIntent("intent", "member-a", 8_000);
    fake.capture("capture", intent.id, 8_000);
    stripe(fake);
    await sweep.syncStripeBalanceEvidence({ now: NOW });
    await postMemberItem(memberMoneyEventKeys.capture(intent.id), 8_000);
    const [first, second] = await Promise.all([postings.postStripeProviderFacts(), postings.postStripeProviderFacts()]);
    expect(first.outcome).toBe("posted");
    expect(second.outcome).toBe("posted");
    if (first.outcome === "posted" && second.outcome === "posted") expect(first.posted.fees + second.posted.fees).toBe(1);
    expect(await eventsOfOurs()).toBe(1);
  });

  it("posts nothing while the switch is off", async () => {
    await prisma.stripeProviderPostingSettings.deleteMany({ where: { id: "default" } });
    const fake = new StripeFake(P);
    const intent = fake.createIntent("intent", "member-a", 5_000);
    fake.capture("capture", intent.id, 5_000);
    stripe(fake);
    await sweep.syncStripeBalanceEvidence({ now: NOW });
    await postMemberItem(memberMoneyEventKeys.capture(intent.id), 5_000);
    expect(await postings.postStripeProviderFacts()).toEqual({ outcome: "disabled" });
    expect(await eventsOfOurs()).toBe(0);
  });

  it("posts nothing while the journal is inactive", async () => {
    const fake = new StripeFake(P);
    const intent = fake.createIntent("intent", "member-a", 5_000);
    fake.capture("capture", intent.id, 5_000);
    stripe(fake);
    await sweep.syncStripeBalanceEvidence({ now: NOW });
    await postMemberItem(memberMoneyEventKeys.capture(intent.id), 5_000);
    await prisma.clubFormatSettings.create({ data: { id: "default", currencyCode: "JPY", locale: "ja-JP" } });
    try {
      expect(await postings.postStripeProviderFacts()).toMatchObject({ outcome: "journal-inactive" });
      expect(await eventsOfOurs()).toBe(0);
    } finally {
      await prisma.clubFormatSettings.deleteMany({ where: { currencyCode: "JPY" } });
    }
  });

  it("leaves the clearing report nothing to list for the range's own items once they are posted", async () => {
    const fake = new StripeFake(P);
    const intent = fake.createIntent("intent", "member-a", 20_000);
    fake.capture("capture", intent.id, 20_000);
    const payout = fake.payout("payout", { automatic: true });
    fake.settlePayout(payout.id, "paid");
    stripe(fake);
    await sweep.syncStripeBalanceEvidence({ now: NOW });
    await postMemberItem(memberMoneyEventKeys.capture(intent.id), 20_000);
    await postings.postStripeProviderFacts();
    override.resetStripeClientForTests();

    const result = await report.readStripeClearingReport({ from: new Date(NOW.getTime() - 3_600_000), to: new Date(NOW.getTime() + 3_600_000) });
    const nzd = result.currencies.find((entry) => entry.currency === "NZD")!;
    expect(nzd.listed.filter((item) => item.transactionId.startsWith(P))).toEqual([]);
    expect(nzd.proof.disagreements.filter((d) => d.transactionIds.some((id) => id.startsWith(P)))).toEqual([]);
    expect(nzd.journalOnlyLegs.filter((leg) => leg.eventKey.includes(P))).toEqual([]);
    expect(result.coding.STRIPE_FEES.mappingKey).toBe("stripeFees");
    expect(result.coding.INPUT_GST).toMatchObject({
      mappingKey: "stripeFeeInputGst",
      note: expect.stringMatching(/from now on/),
    });
    expect(result.coding.INPUT_GST.note).toMatch(/already posted/);
  });
});
