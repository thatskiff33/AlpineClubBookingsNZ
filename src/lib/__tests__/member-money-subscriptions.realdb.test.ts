import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  closeSubscriptionCharge,
  lockSubscriptionCharges,
  postJoiningFee,
  postMemberMergeTransfer,
  postSubscriptionCharge,
  postSubscriptionManualReceipt,
  postSubscriptionXeroReceipt,
  reverseSubscriptionManualReceipt,
  reverseSubscriptionXeroReceipt,
  waiveSubscriptionCharge,
} from "@/lib/member-money/doors";
import { memberMoneyEventKeys, readSubscriptionHeldCents } from "@/lib/member-money";
import { requireCalendarDate } from "@/lib/club-time";
import { memberMoneyTestContext } from "./support/member-money-fixtures";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { subscriptionJournalFixture } from "./support/subscription-journal-fixture";

/**
 * #4519 (Ledger M7): the subscription doors against the fully migrated race
 * database, whose own deferred checks refuse a batch at commit. The static
 * imports load `@/lib/prisma`, whose client takes DATABASE_URL when it is built,
 * so it is pointed at the race database first; `beforeAll` still refuses an
 * unsafe URL before any query is made.
 */
vi.hoisted(() => {
  if (process.env.RUN_CONCURRENCY_RACE_TESTS === "1" && process.env.CONCURRENCY_RACE_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.CONCURRENCY_RACE_DATABASE_URL;
  }
});

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
// The `x`: eight random digits after a hyphen read as a phone number, and the redactor then blanks the whole message.
const PREFIX = `race-m7-x${randomUUID().slice(0, 8)}-`;
const context = memberMoneyTestContext();
const PAID_AT = new Date("2026-06-21T02:00:00Z");
let db: PrismaClient;
const fixture = subscriptionJournalFixture(PREFIX, () => db);
const { member, charge, balance, live, collected, r18, faults } = fixture;
type Charge = Awaited<ReturnType<typeof charge>>;

/** Run a door as its caller does: `lock(1)` first when it takes revenue back, then the charge row. */
const door = <T>(chargeId: string, run: (tx: Prisma.TransactionClient) => Promise<T>, global = false) => db.$transaction(async (tx) => {
  if (global) await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
  await lockSubscriptionCharges(tx, [chargeId]);
  return run(tx);
});
const confirm = ({ facts, row }: Charge, voidedChargeIds: string[] = [], global = false) =>
  door(facts.chargeId, (tx) => postSubscriptionCharge(tx, context, { facts, createdAt: row.createdAt, voidedChargeIds }), global);
const markPaid = (chargeId: string) => door(chargeId, (tx) => postSubscriptionManualReceipt(tx, context, { chargeId, paidAt: PAID_AT }));
const markUnpaid = (chargeId: string) => door(chargeId, (tx) => reverseSubscriptionManualReceipt(tx, context, { chargeId }));
const close = (chargeId: string) => door(chargeId, (tx) => closeSubscriptionCharge(tx, context, { chargeId }), true);
const waive = (chargeId: string, participantId: string, cents: number | "unpaid", global = true) =>
  door(chargeId, (tx) => waiveSubscriptionCharge(tx, context, { chargeId, waiver: { kind: "cancellation", participantId: `${PREFIX}${participantId}` }, cents }), global);
const xeroPaid = (chargeId: string, paymentId: string, amountCents: number, currency = "NZD") => door(chargeId, (tx) => postSubscriptionXeroReceipt(tx, context,
  { chargeId, tenantId: "tenant", paymentId: `${PREFIX}${paymentId}`, invoiceId: "invoice", amountCents, currency, paidOn: requireCalendarDate("2026-06-20") }));
const held = async (chargeId: string) => (await readSubscriptionHeldCents(db, [chargeId])).get(chargeId) ?? 0;
async function billed(components: number[]) {
  const memberId = await member();
  const billedCharge = await charge(memberId, components);
  await confirm(billedCharge);
  return { memberId, chargeId: billedCharge.facts.chargeId };
}
async function merge(from: string, to: string) {
  await db.$transaction(async (tx) => {
    await tx.membershipSubscriptionCharge.updateMany({ where: { recipientMemberId: from }, data: { recipientMemberId: to } });
    await postMemberMergeTransfer(tx, context, { fromMemberId: from, toMemberId: to, actorMemberId: to });
  });
}

(RUN ? describe : describe.skip)("M7 subscription and joining-fee doors on PostgreSQL", () => {
  beforeAll(async () => {
    const url = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
    assertSafeRaceDbUrl(url, "M7 subscriptions");
    process.env.DATABASE_URL = url;
    ({ prisma: db } = await import("@/lib/prisma"));
  }, 60_000);
  afterAll(async () => {
    if (!db) return;
    expect(await faults()).toEqual([]);
    await fixture.cleanUp();
  });

  it("R18 posts one debt for the recipient, once, however many members it covers", async () => {
    const [parent, partner, child] = [await member(), await member(), await member()];
    const family = await charge(parent, [30_000, 4_500], {}, [parent, partner, child]);
    expect(await confirm(family)).toBe("posted");
    expect(await confirm(family)).toBe("already-posted");
    expect([await balance(parent), await balance(partner), await balance(child)]).toEqual([34_500, 0, 0]);
  });

  it("two billing runs racing on one charge post one R18", async () => {
    const memberId = await member();
    const raced = await charge(memberId, [11_500]);
    await Promise.allSettled([confirm(raced), confirm(raced)]);
    expect(await balance(memberId)).toBe(11_500);
  });

  it("a re-bill takes the voided, unpaid charge out under lock(1), so the season is owed once", async () => {
    const { memberId, chargeId: old } = await billed([11_500]);
    const rebill = await charge(memberId, [9_200]);
    await expect(confirm(rebill, [old])).rejects.toThrow(/global advisory key 1/);
    expect(await balance(memberId)).toBe(11_500);
    expect(await confirm(rebill, [old], true)).toBe("posted");
    expect(await r18(old)).toEqual({ kind: "CHARGE", reversed: true });
    expect(await balance(memberId)).toBe(9_200);
  });

  it("a re-bill of a voided charge that holds a payment changes nothing", async () => {
    const { memberId, chargeId: old } = await billed([11_500]);
    await markPaid(old);
    const rebill = await charge(memberId, [11_500]);
    expect(await confirm(rebill, [old], true)).toBe("voided-charge-paid");
    expect(await r18(rebill.facts.chargeId)).toBeNull();
    expect(await r18(old)).toEqual({ kind: "CHARGE", reversed: false });
    expect(await balance(memberId)).toBe(0);
  });

  it("a re-bill takes out what is left of a voided charge already partly let off", async () => {
    const { memberId, chargeId: old } = await billed([10_000, 5_000]);
    expect(await waive(old, "part-then-void", 6_000)).toBe(6_000);
    await confirm(await charge(memberId, [9_200]), [old], true);
    expect([await live(old), await balance(memberId)]).toEqual([0, 9_200]);
  });

  it("R08 pays the charge; unmarking reverses it; marking again is a new receipt", async () => {
    const { memberId, chargeId } = await billed([11_500]);
    expect([await markPaid(chargeId), await markPaid(chargeId)]).toEqual([true, false]);
    expect([await balance(memberId), await collected(chargeId)]).toEqual([0, 11_500]);
    expect([await markUnpaid(chargeId), await markUnpaid(chargeId)]).toEqual([true, false]);
    expect([await balance(memberId), await collected(chargeId)]).toEqual([11_500, 0]);
    expect(await markPaid(chargeId)).toBe(true);
    expect([await balance(memberId), await collected(chargeId)]).toEqual([0, 11_500]);
    expect(await markUnpaid(chargeId)).toBe(true);
    expect(await balance(memberId)).toBe(11_500);
  });

  it("no receipt, credit or close invents a charge the journal never held", async () => {
    const { facts } = await charge(await member(), [11_500]);
    expect(await markPaid(facts.chargeId)).toBe(false);
    expect(await xeroPaid(facts.chargeId, "pre-m7", 11_500)).toBe(false);
    expect(await waive(facts.chargeId, "pre-m7", "unpaid")).toBe(0);
    expect(await close(facts.chargeId)).toEqual({ heldCents: 0 });
    expect(await db.memberMoneySourceLink.count({ where: { sourceId: facts.chargeId } })).toBe(0);
  });

  it("R07 posts each Xero payment once and reverses only the one Xero deleted", async () => {
    const { memberId, chargeId } = await billed([11_500]);
    expect([await xeroPaid(chargeId, "p1", 5_000), await xeroPaid(chargeId, "p1", 5_000), await xeroPaid(chargeId, "p2", 6_500)]).toEqual([true, false, true]);
    expect([await balance(memberId), await collected(chargeId)]).toEqual([0, 11_500]);
    const remove = () => door(chargeId, (tx) => reverseSubscriptionXeroReceipt(tx, context, { chargeId, tenantId: "tenant", paymentId: `${PREFIX}p1` }));
    expect([await remove(), await remove()]).toEqual([true, false]);
    expect([await balance(memberId), await collected(chargeId)]).toEqual([5_000, 6_500]);
    const bank = await db.memberMoneyLine.findFirstOrThrow({ where: { account: "BANK", journal: { event: { eventKey: memberMoneyEventKeys.subscriptionXeroReceipt("tenant", `${PREFIX}p2`) } } },
      select: { side: true, amountCents: true, journal: { select: { event: { select: { effectiveDate: true } } } } } });
    expect(bank).toEqual({ side: "DEBIT", amountCents: 6_500, journal: { event: { effectiveDate: new Date("2026-06-20") } } });
  });

  it("an overpayment is recorded whole and only what is owed is collected; another currency is not posted", async () => {
    const { memberId, chargeId } = await billed([11_500]);
    expect(await xeroPaid(chargeId, "aud", 11_500, "AUD")).toBe(false);
    await xeroPaid(chargeId, "over", 12_000);
    expect([await collected(chargeId), await held(chargeId), await balance(memberId)]).toEqual([11_500, 500, -500]);
  });

  it("a close reverses the charge exactly and holds the cash until the payment is unmarked", async () => {
    const { memberId, chargeId } = await billed([10_000, 1_500]);
    await markPaid(chargeId);
    expect(await close(chargeId)).toEqual({ heldCents: 11_500 });
    expect(await close(chargeId)).toEqual({ heldCents: 0 });
    expect([await r18(chargeId), await live(chargeId), await collected(chargeId)]).toEqual([{ kind: "CHARGE", reversed: true }, 0, 0]);
    expect([await held(chargeId), await balance(memberId)]).toEqual([11_500, -11_500]);
    // A later bill never takes the held cash by itself.
    const later = await charge(memberId, [9_200]);
    await confirm(later);
    expect([await collected(later.facts.chargeId), await held(chargeId), await balance(memberId)]).toEqual([0, 11_500, -2_300]);
    expect(await markUnpaid(chargeId)).toBe(true);
    expect([await held(chargeId), await balance(memberId)]).toEqual([0, 9_200]);
  });

  it("closing with no payment recorded reverses the charge and holds nothing", async () => {
    const { memberId, chargeId } = await billed([11_500]);
    expect(await close(chargeId)).toEqual({ heldCents: 0 });
    expect(await balance(memberId)).toBe(0);
  });

  it("R20 lets off only what is unpaid, in proportion, once per cancellation", async () => {
    const { memberId, chargeId } = await billed([10_000, 5_000]);
    await xeroPaid(chargeId, "part", 6_000);
    await expect(waive(chargeId, "partly-paid", 9_000, false)).rejects.toThrow(/global advisory key 1/);
    // More than is unpaid: the paid $60 is kept.
    expect(await waive(chargeId, "partly-paid", 15_000)).toBe(9_000);
    expect(await waive(chargeId, "partly-paid", 15_000)).toBe(0);
    expect([await live(chargeId), await collected(chargeId), await balance(memberId)]).toEqual([6_000, 6_000, 0]);
    const left = await db.memberMoneyLine.findMany({ where: { account: "SUBSCRIPTION_REVENUE", side: "CREDIT", chargeIdentity: { startsWith: `subscription:${chargeId}:` },
      journal: { event: { eventKey: memberMoneyEventKeys.subscriptionCancellation(`${PREFIX}partly-paid`) } } }, orderBy: { chargeIdentity: "asc" }, select: { grossCents: true, taxCents: true, taxCode: true } });
    expect(left).toEqual([{ grossCents: 4_000, taxCents: 522, taxCode: "GST_INCLUSIVE_1500BP" }, { grossCents: 2_000, taxCents: 261, taxCode: "GST_INCLUSIVE_1500BP" }]);
  });

  it("R19 posts once at the first fee; an exempt member is one ZERO", async () => {
    const [joiner, exempt] = [await member(), await member()];
    const post = (memberId: string, feeAmountCents: number | null) => db.$transaction((tx) => postJoiningFee(tx, context, { memberId, feeAmountCents, chargedAt: context.effectiveAt }));
    expect([await post(joiner, 2_300), await post(joiner, 9_900)]).toEqual([true, false]);
    expect([await post(exempt, null), await post(exempt, 2_300)]).toEqual([true, false]);
    expect([await balance(joiner), await balance(exempt)]).toEqual([2_300, 0]);
  });

  it("a payment, unmark, credit and close after a member merge all land on the surviving member", async () => {
    const { memberId: from, chargeId } = await billed([10_000, 5_000]);
    const to = await member();
    await merge(from, to);
    expect([await balance(from), await balance(to)]).toEqual([0, 15_000]);
    await xeroPaid(chargeId, "merged", 6_000);
    expect(await waive(chargeId, "merged", 3_000)).toBe(3_000);
    await markPaid(chargeId);
    expect([await balance(from), await balance(to), await collected(chargeId)]).toEqual([0, 0, 12_000]);
    await markUnpaid(chargeId);
    expect([await balance(from), await balance(to)]).toEqual([0, 6_000]);
    await close(chargeId);
    expect([await balance(from), await balance(to), await held(chargeId)]).toEqual([0, -6_000, 6_000]);
  });

  it("a payment from before a merge, deleted in Xero and paid again after it, leaves the survivor owing nothing", async () => {
    const { memberId: from, chargeId } = await billed([10_000]);
    await xeroPaid(chargeId, "before-merge", 4_000);
    const to = await member();
    await merge(from, to);
    // The rest is collected on a successor obligation, whose face is only the 6,000 still owed at the merge.
    await xeroPaid(chargeId, "after-merge", 6_000);
    await door(chargeId, (tx) => reverseSubscriptionXeroReceipt(tx, context, { chargeId, tenantId: "tenant", paymentId: `${PREFIX}before-merge` }));
    expect([await balance(from), await balance(to), await collected(chargeId)]).toEqual([0, 4_000, 6_000]);
    await xeroPaid(chargeId, "paid-again", 4_000);
    expect([await balance(from), await balance(to), await collected(chargeId)]).toEqual([0, 0, 10_000]);
  });

  const xeroRemoved = (chargeId: string, paymentId: string) => door(chargeId, (tx) => reverseSubscriptionXeroReceipt(tx, context, { chargeId, tenantId: "tenant", paymentId: `${PREFIX}${paymentId}` }));

  it("a payment entered again before its deletion is read pays the charge once the first is reversed", async () => {
    const { memberId, chargeId } = await billed([11_500]);
    await xeroPaid(chargeId, "first", 11_500);
    await xeroPaid(chargeId, "again", 11_500);
    expect([await collected(chargeId), await held(chargeId), await balance(memberId)]).toEqual([11_500, 11_500, -11_500]);
    expect(await xeroRemoved(chargeId, "first")).toBe(true);
    expect([await collected(chargeId), await held(chargeId), await balance(memberId)]).toEqual([11_500, 0, 0]);
  });

  it("a payment that paid part of a charge pays more of it when another is deleted, and a close lets all of it go", async () => {
    const { memberId, chargeId } = await billed([11_500]);
    await xeroPaid(chargeId, "most", 10_000);
    await xeroPaid(chargeId, "rest", 6_000);
    await xeroPaid(chargeId, "spare", 2_000);
    expect([await collected(chargeId), await held(chargeId)]).toEqual([11_500, 6_500]);
    await xeroRemoved(chargeId, "most");
    expect([await collected(chargeId), await held(chargeId), await balance(memberId)]).toEqual([8_000, 0, 3_500]);
    expect(await close(chargeId)).toEqual({ heldCents: 8_000 });
    expect([await collected(chargeId), await held(chargeId), await balance(memberId)]).toEqual([0, 8_000, -8_000]);
  });

  it("a payment deleted after a close applies nothing: the closed charge's cash stays held", async () => {
    const { memberId, chargeId } = await billed([11_500]);
    await xeroPaid(chargeId, "closed-a", 5_000);
    await xeroPaid(chargeId, "closed-b", 6_500);
    await close(chargeId);
    await xeroRemoved(chargeId, "closed-a");
    expect([await collected(chargeId), await held(chargeId), await balance(memberId)]).toEqual([0, 6_500, -6_500]);
  });

  it("one charge's held cash never pays another charge of the same member", async () => {
    const { memberId, chargeId } = await billed([11_500]);
    await xeroPaid(chargeId, "over-one", 16_500);
    const other = await charge(memberId, [9_200]);
    await confirm(other);
    await xeroPaid(other.facts.chargeId, "other-one", 9_200);
    await xeroRemoved(other.facts.chargeId, "other-one");
    expect([await collected(other.facts.chargeId), await held(chargeId), await balance(memberId)]).toEqual([0, 5_000, 4_200]);
  });

  it("cash held from before a member merge still pays the charge when the payment before it is deleted", async () => {
    const { memberId: from, chargeId } = await billed([11_500]);
    await xeroPaid(chargeId, "merged-first", 11_500);
    await xeroPaid(chargeId, "merged-again", 11_500);
    const to = await member();
    await merge(from, to);
    await xeroRemoved(chargeId, "merged-first");
    expect([await collected(chargeId), await held(chargeId), await balance(from), await balance(to)]).toEqual([11_500, 0, 0, 0]);
  });

  it("cash held by a member who never owed the charge themselves, merged away since, still pays it", async () => {
    const { memberId: first, chargeId } = await billed([11_500]);
    await xeroPaid(chargeId, "chain-first", 11_500);
    const second = await member();
    await merge(first, second);
    await xeroPaid(chargeId, "chain-again", 11_500);
    const third = await member();
    await merge(second, third);
    await xeroRemoved(chargeId, "chain-first");
    expect([await collected(chargeId), await held(chargeId)]).toEqual([11_500, 0]);
    expect([await balance(first), await balance(second), await balance(third)]).toEqual([0, 0, 0]);
    // And what the charge does next lands on the survivor.
    await xeroRemoved(chargeId, "chain-again");
    await xeroPaid(chargeId, "chain-last", 11_500);
    expect([await collected(chargeId), await balance(first), await balance(second), await balance(third)]).toEqual([11_500, 0, 0, 0]);
  });

  it("an untaxed charge, part let off, is left untaxed: no GST appears", async () => {
    const untaxed = memberMoneyTestContext({ taxSettings: { gstRegistered: false } });
    const memberId = await member();
    const { facts, row } = await charge(memberId, [10_000]);
    const { chargeId } = facts;
    await door(chargeId, (tx) => postSubscriptionCharge(tx, untaxed, { facts, createdAt: row.createdAt }));
    await waive(chargeId, "untaxed", 4_000);
    expect(await live(chargeId)).toBe(6_000);
    expect(await db.memberMoneyLine.count({ where: { account: "GST_PAYABLE", journal: { sources: { some: { sourceId: chargeId } } } } })).toBe(0);
  });

  it("a charge paid before a merge and closed after it holds the cash for the survivor", async () => {
    const { memberId: from, chargeId } = await billed([11_500]);
    await markPaid(chargeId);
    const to = await member();
    await merge(from, to);
    expect(await close(chargeId)).toEqual({ heldCents: 11_500 });
    expect([await balance(from), await balance(to)]).toEqual([0, -11_500]);
    await markUnpaid(chargeId);
    expect([await balance(from), await balance(to)]).toEqual([0, 0]);
  });
});
