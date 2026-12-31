import { randomUUID } from "node:crypto";
import { Invoice, Payment } from "xero-node";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { memberMoneyEventKeys, readSubscriptionCensus, readSubscriptionHeldCents } from "@/lib/member-money";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { subscriptionJournalFixture } from "./support/subscription-journal-fixture";

/**
 * #4519 (Ledger M7): the app's own subscription writers on PostgreSQL, and what
 * each leaves in the money journal: billing with Xero on and off, a payment
 * marked by hand, a close, a void and the bill after it, a payment and a
 * deletion Xero reports, a cancellation, an age-up credit and a joining fee.
 * Nothing here reaches Xero. The census then reads every charge the suite made.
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
const PREFIX = `race-m7w-${randomUUID().slice(0, 8)}-`;
const SEASON = 2026;
const DECISION = new Date("2026-07-01T00:00:00.000Z");
const TYPE = `${PREFIX}type`;
const FEE = `${PREFIX}fee`;
let db: PrismaClient;
let billing: typeof import("@/lib/membership-subscription-billing");
let manual: typeof import("@/lib/manual-subscription-payment");
let close: typeof import("@/lib/membership-subscription-charge-close");
let sync: typeof import("@/lib/xero-membership-sync");
let receipts: typeof import("@/lib/subscription-xero-receipts");
let cancellation: typeof import("@/lib/membership-cancellation-journal");
let ageUp: typeof import("@/lib/subscription-age-up-credit");
let joining: typeof import("@/lib/joining-fee-charge");
let doors: typeof import("@/lib/member-money/doors");
let priorModule: { xeroIntegration: boolean } | null = null;
let officer: string;
const fixture = subscriptionJournalFixture(PREFIX, () => db);
const { balance, live, collected, r18 } = fixture;

const setXero = (xeroIntegration: boolean) => db.clubModuleSettings.upsert({ where: { id: "default" }, create: { id: "default", xeroIntegration }, update: { xeroIntegration }, select: { id: true } });
const setFee = async (amountCents: number) => {
  await db.membershipAnnualFee.update({ where: { id: FEE }, data: { amountCents } });
  await db.membershipAnnualFeeComponent.updateMany({ where: { membershipAnnualFeeId: FEE }, data: { amountCents } });
};
async function payingMember() {
  const id = await fixture.member();
  await db.seasonalMembershipAssignment.create({ data: { memberId: id, seasonYear: SEASON, membershipTypeId: TYPE } });
  return id;
}
async function bill(memberIds: string[], xeroInvoicingOff = false) {
  const preview = await billing.buildSubscriptionBillingPreview({ seasonYear: SEASON, decisionDate: DECISION, memberIds, yearEndMonth: 3, xeroInvoicingOff });
  return () => billing.confirmSubscriptionBillingPreview({ preview, expectedConfirmationToken: preview.confirmationToken, source: "ANNUAL_BATCH", confirmedByMemberId: officer });
}
/** The charge that bills this member now. */
const chargeOf = async (memberId: string) => (await db.membershipSubscriptionChargeCoverage.findFirstOrThrow({
  where: { releasedAt: null, subscription: { memberId, seasonYear: SEASON } }, select: { chargeId: true, subscriptionId: true, charge: { select: { appOnly: true } } } }));
const mark = (subscriptionId: string, direction: "paid" | "unpaid") => manual.applyManualSubscriptionPayment(direction === "paid"
  ? { subscriptionId, direction, actingMemberId: officer, notifyMember: false } : { subscriptionId, direction, actingMemberId: officer });
/** An invoice raised for the charge, as the outbox worker records one. */
async function invoice(chargeId: string) {
  const xeroInvoiceId = randomUUID();
  await db.membershipSubscriptionCharge.update({ where: { id: chargeId }, data: { xeroInvoiceId, status: "EMAILED" } });
  await db.memberSubscription.updateMany({ where: { chargeCoverage: { some: { chargeId, releasedAt: null } } }, data: { xeroInvoiceId, status: "UNPAID" } });
  return xeroInvoiceId;
}
const xeroWork = (chargeId: string) => db.xeroSyncOperation.count({ where: { localId: chargeId } });
const recordPayments = (invoiceID: string, payments: Payment[], over: Partial<Invoice> = {}) =>
  receipts.recordSubscriptionInvoicePayments({ tenantId: "tenant", invoice: { invoiceID, payments, currencyCode: "NZD", ...over } as Invoice });
const payment = (paymentID: string, amount: number, status = Payment.StatusEnum.AUTHORISED): Payment => ({ paymentID, amount, status, date: "2026-07-01" });
const censusOf = async (chargeIds: string[]) => {
  const census = await db.$transaction((tx) => readSubscriptionCensus(tx, { since: new Date("2000-01-01T00:00:00Z") }), { timeout: 60_000 });
  const mine = <T extends { chargeId: string; kind: string; cents: number }>(rows: T[]) => rows.filter((row) => chargeIds.includes(row.chargeId)).map((row) => [row.kind, row.cents]);
  return { faults: mine(census.faults), information: mine(census.information) };
};

(RUN ? describe : describe.skip)("the subscription writers and the money journal on PostgreSQL (#4519)", () => {
  beforeAll(async () => {
    const url = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
    assertSafeRaceDbUrl(url, "M7 subscription writers");
    process.env.DATABASE_URL = url;
    ({ prisma: db } = await import("@/lib/prisma"));
    billing = await import("@/lib/membership-subscription-billing");
    manual = await import("@/lib/manual-subscription-payment");
    close = await import("@/lib/membership-subscription-charge-close");
    sync = await import("@/lib/xero-membership-sync");
    receipts = await import("@/lib/subscription-xero-receipts");
    cancellation = await import("@/lib/membership-cancellation-journal");
    ageUp = await import("@/lib/subscription-age-up-credit");
    joining = await import("@/lib/joining-fee-charge");
    doors = await import("@/lib/member-money/doors");
    priorModule = await db.clubModuleSettings.findUnique({ where: { id: "default" }, select: { xeroIntegration: true } });
    await setXero(true);
    await db.xeroAccountMapping.upsert({ where: { key: "subscriptionIncome" }, create: { key: "subscriptionIncome", code: "203" }, update: {} });
    officer = await fixture.member({ role: "ADMIN" });
    await db.membershipType.create({ data: { id: TYPE, key: TYPE, name: "M7 Required", subscriptionBehavior: "REQUIRED" } });
    await db.membershipAnnualFee.create({ data: { id: FEE, membershipTypeId: TYPE, ageTier: null, amountCents: 11_500, billingBasis: "PER_MEMBER", prorationRule: "NONE",
      effectiveFrom: new Date("2026-04-01T00:00:00.000Z"), components: { create: [{ label: "Subscription", amountCents: 11_500, prorate: false }] } } });
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    expect(await fixture.faults()).toEqual([]);
    await fixture.cleanUp();
    if (priorModule) await setXero(priorModule.xeroIntegration);
    else await db.clubModuleSettings.deleteMany({ where: { id: "default" } });
  });

  it("billed with Xero off, a charge is owed and paid in the app, and Xero switched on later finds nothing to do", async () => {
    const sam = await payingMember();
    await setXero(false);
    await (await bill([sam], true))();
    const { chargeId, subscriptionId, charge } = await chargeOf(sam);
    expect([charge.appOnly, await balance(sam), await xeroWork(chargeId)]).toEqual([true, 11_500, 0]);
    await setXero(true);
    const { enqueueMembershipSubscriptionChargeOperation } = await import("@/lib/xero-subscription-invoices");
    const { processQueuedXeroOutboxOperations } = await import("@/lib/xero-operation-outbox");
    await expect(enqueueMembershipSubscriptionChargeOperation(chargeId)).resolves.toMatchObject({ queueOperationId: null });
    await processQueuedXeroOutboxOperations({ limit: 5 });
    expect((await (await bill([sam]))()).chargeIds).toEqual([]);
    expect(await xeroWork(chargeId)).toBe(0);
    await expect(db.membershipSubscriptionCharge.update({ where: { id: chargeId }, data: { xeroInvoiceId: randomUUID() } })).rejects.toThrow(/app_only_has_no_invoice/);
    await mark(subscriptionId, "paid");
    expect([await balance(sam), await collected(chargeId)]).toEqual([0, 11_500]);
    expect(await censusOf([chargeId])).toEqual({ faults: [], information: [] });
  });

  it("two confirms of one season at once post one charge", async () => {
    const sam = await payingMember();
    const [first, second] = [await bill([sam]), await bill([sam])];
    await Promise.allSettled([first(), second()]);
    expect(await balance(sam)).toBe(11_500);
  });

  it("a void leaves the debt standing; billing again replaces it, so the season is owed once", async () => {
    const sam = await payingMember();
    await (await bill([sam]))();
    const old = await chargeOf(sam);
    const voidedInvoiceId = await invoice(old.chargeId);
    await sync.releaseVoidedSubscriptionInvoice({ subscriptionId: old.subscriptionId, memberId: sam, seasonYear: SEASON, voidedInvoiceId });
    expect([await balance(sam), (await r18(old.chargeId))?.reversed]).toEqual([11_500, false]);
    expect(await censusOf([old.chargeId])).toEqual({ faults: [], information: [["VOIDED_DEBT_STANDS", 11_500]] });
    await setFee(9_200);
    try { await (await bill([sam]))(); } finally { await setFee(11_500); }
    const rebill = await chargeOf(sam);
    expect([await balance(sam), await live(old.chargeId), await live(rebill.chargeId)]).toEqual([9_200, 0, 9_200]);
    expect(await censusOf([old.chargeId, rebill.chargeId])).toEqual({ faults: [], information: [] });
  });

  it("cash marked after a void pays the voided bill, so nobody is told a paid season is still owed (#4519)", async () => {
    const sam = await payingMember();
    await (await bill([sam]))();
    const { chargeId, subscriptionId } = await chargeOf(sam);
    const voidedInvoiceId = await invoice(chargeId);
    await sync.releaseVoidedSubscriptionInvoice({ subscriptionId, memberId: sam, seasonYear: SEASON, voidedInvoiceId });
    await db.memberSubscription.update({ where: { id: subscriptionId }, data: { status: "PAID" } });
    expect((await censusOf([chargeId])).faults).toEqual([["PAID_WITHOUT_PROOF", 11_500]]);
    await db.memberSubscription.update({ where: { id: subscriptionId }, data: { status: "NOT_INVOICED" } });
    await mark(subscriptionId, "paid");
    expect([await collected(chargeId), await balance(sam)]).toEqual([11_500, 0]);
    expect(await censusOf([chargeId])).toEqual({ faults: [], information: [] });
    await mark(subscriptionId, "unpaid");
    expect([await collected(chargeId), await balance(sam)]).toEqual([0, 11_500]);
  });

  it("a mark waits for a merge that holds the member's charges, before it writes the subscription or the member (#4519)", async () => {
    const sam = await payingMember();
    await (await bill([sam]))();
    const { chargeId, subscriptionId } = await chargeOf(sam);
    let marked: Promise<unknown> | undefined;
    await db.$transaction(async (tx) => {
      await doors.lockSubscriptionChargesOfMembers(tx, [sam]);
      let done = false;
      marked = mark(subscriptionId, "paid").then(() => { done = true; });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(done).toBe(false);
      // The merge can still take both rows: the mark holds neither.
      await tx.$executeRaw`SELECT 1 FROM "MemberSubscription" WHERE "id" = ${subscriptionId} FOR UPDATE NOWAIT`;
      await tx.$executeRaw`SELECT 1 FROM "Member" WHERE "id" = ${sam} FOR UPDATE NOWAIT`;
      // And nothing that only names the charge waits for it, such as a top-up a billing confirm adds.
      await db.$executeRaw`SELECT 1 FROM "MembershipSubscriptionCharge" WHERE "id" = ${chargeId} FOR KEY SHARE NOWAIT`;
    });
    await marked;
    expect(await collected(chargeId)).toBe(11_500);
  });

  it("a family's cash posts whole on the last mark, once when two officers mark at the same moment, and comes back on any unmark", async () => {
    const [parent, partner] = [await fixture.member(), await fixture.member()];
    const family = await fixture.charge(parent, [34_500], {}, [parent, partner]);
    const { chargeId } = family.facts;
    await db.$transaction(async (tx) => doors.postSubscriptionCharge(tx, await doors.resolveSubscriptionMoneyPostingContext(), { facts: family.facts, createdAt: family.row.createdAt }));
    const [parentRow, partnerRow] = family.subscriptionIds as [string, string];
    await mark(parentRow, "paid");
    expect(await collected(chargeId)).toBe(0);
    expect(await censusOf([chargeId])).toEqual({ faults: [], information: [["PART_MARKED_FAMILY", 34_500]] });
    await mark(parentRow, "unpaid");
    await Promise.all([mark(parentRow, "paid"), mark(partnerRow, "paid")]);
    expect([await collected(chargeId), await balance(parent)]).toEqual([34_500, 0]);
    await mark(partnerRow, "unpaid");
    expect([await collected(chargeId), await balance(parent)]).toEqual([0, 34_500]);
  });

  it("closing a hand-paid charge reverses it and holds the cash; a second close changes nothing; unmarking takes the cash back", async () => {
    const sam = await payingMember();
    await (await bill([sam]))();
    const { chargeId, subscriptionId } = await chargeOf(sam);
    await mark(subscriptionId, "paid");
    await db.xeroSyncOperation.updateMany({ where: { localId: chargeId }, data: { status: "SUCCEEDED" } });
    await db.membershipSubscriptionCharge.update({ where: { id: chargeId }, data: { status: "CONFLICT", lastErrorCode: "SUBSCRIPTION_ALREADY_PAID" } });
    const run = () => close.closeAlreadyPaidSubscriptionCharge({ chargeId, reason: "cash", actorMemberId: officer });
    const results = await Promise.all([run(), run()]);
    expect(results.map((result) => result.closed).sort()).toEqual([false, true]);
    expect(results.find((result) => result.closed)?.message).toContain("$115.00 recorded on it is now held");
    const held = async () => (await readSubscriptionHeldCents(db, [chargeId])).get(chargeId) ?? 0;
    expect([await live(chargeId), await held(), await balance(sam)]).toEqual([0, 11_500, -11_500]);
    expect(await censusOf([chargeId])).toEqual({ faults: [], information: [["CASH_HELD", 11_500]] });
    await mark(subscriptionId, "unpaid");
    expect([await held(), await balance(sam)]).toEqual([0, 0]);
  });

  it("R07 comes from payment objects alone: never from PAID, a zero balance, a credit note or a fraction of a cent", async () => {
    const sam = await payingMember();
    await (await bill([sam]))();
    const { chargeId } = await chargeOf(sam);
    const invoiceId = await invoice(chargeId);
    const id = (name: string) => `${PREFIX}${name}`;
    await recordPayments(invoiceId, [], { status: Invoice.StatusEnum.PAID, amountDue: 0, amountPaid: 115, creditNotes: [{ creditNoteID: "cn", appliedAmount: 115 }] });
    await recordPayments(invoiceId, [payment(id("fraction"), 10.005), { amount: 50 }, payment(id("never"), 40, Payment.StatusEnum.DELETED)]);
    expect(await collected(chargeId)).toBe(0);
    await db.memberSubscription.updateMany({ where: { memberId: sam }, data: { status: "PAID" } });
    expect((await censusOf([chargeId])).faults).toEqual([["PAID_WITHOUT_PROOF", 11_500]]);
    await Promise.all([recordPayments(invoiceId, [payment(id("a"), 50), payment(id("b"), 65)]), recordPayments(invoiceId, [payment(id("a"), 50), payment(id("b"), 65)])]);
    expect([await collected(chargeId), await balance(sam)]).toEqual([11_500, 0]);
    expect(await censusOf([chargeId])).toEqual({ faults: [], information: [] });
    // Absent from a read is not deleted; a link this app has retired is.
    await recordPayments(invoiceId, [payment(id("a"), 50)]);
    expect(await collected(chargeId)).toBe(11_500);
    await db.xeroObjectLink.create({ data: { localModel: "MembershipSubscriptionCharge", localId: chargeId, xeroObjectType: "PAYMENT", xeroObjectId: id("b"), role: "SUBSCRIPTION_PAYMENT", active: false } });
    expect((await censusOf([chargeId])).faults).toEqual([["DELETED_PAYMENT_STANDS", 6_500]]);
    await recordPayments(invoiceId, [payment(id("a"), 50)]);
    await recordPayments(invoiceId, [payment(id("a"), 50)]);
    expect([await collected(chargeId), await balance(sam)]).toEqual([5_000, 6_500]);
  });

  it("an app-only family bill is let off by the last member to leave, once, even when both leave at once", async () => {
    const [parent, partner, child] = [await fixture.member(), await fixture.member(), await fixture.member()];
    const family = await fixture.charge(parent, [30_000, 4_500], { appOnly: true }, [parent, partner, child]);
    const { chargeId } = family.facts;
    const journal = await doors.resolveSubscriptionMoneyPostingContext();
    await db.$transaction((tx) => doors.postSubscriptionCharge(tx, journal, { facts: family.facts, createdAt: family.row.createdAt }));
    const leave = async (memberId: string) => {
      expect(await cancellation.cancellationMayLetOffAppOnlyCharge(memberId, SEASON)).toBe(true);
      await db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        await tx.member.update({ where: { id: memberId }, data: { cancelledAt: new Date(), active: false } });
        await cancellation.letOffAppOnlyChargesOnCancellation(tx, journal, { memberId, seasonYear: SEASON, participantId: `${PREFIX}p-${memberId}`, actorMemberId: officer });
      });
    };
    // Two are staying, so the family still owes the whole bill.
    await leave(child);
    expect([await live(chargeId), await balance(parent)]).toEqual([34_500, 34_500]);
    await Promise.all([leave(parent), leave(partner)]);
    expect([await live(chargeId), await balance(parent)]).toEqual([0, 0]);
    expect(await db.memberMoneyEvent.count({ where: { eventKey: { startsWith: `subscription-cancellation:${PREFIX}p-` } } })).toBe(1);
    // Done with: it no longer reads as owed, and a member who rejoins this season can be billed again.
    const done = await db.membershipSubscriptionCharge.findUniqueOrThrow({ where: { id: chargeId }, select: { status: true, coverage: { select: { releasedAt: true, subscription: { select: { voidGeneration: true } } } } } });
    expect([done.status, done.coverage.every((row) => row.releasedAt !== null && row.subscription.voidGeneration === 1)]).toEqual(["VOIDED", true]);
    expect(await censusOf([chargeId])).toEqual({ faults: [], information: [] });
  });

  it("an app-only family bill already part marked paid is not let off, and stays listed until the rest are marked", async () => {
    const [parent, partner] = [await fixture.member(), await fixture.member()];
    const family = await fixture.charge(parent, [34_500], { appOnly: true }, [parent, partner]);
    const { chargeId } = family.facts;
    const journal = await doors.resolveSubscriptionMoneyPostingContext();
    await db.$transaction((tx) => doors.postSubscriptionCharge(tx, journal, { facts: family.facts, createdAt: family.row.createdAt }));
    await mark(family.subscriptionIds[0]!, "paid");
    for (const memberId of [parent, partner]) {
      await db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        await tx.member.update({ where: { id: memberId }, data: { cancelledAt: new Date(), active: false } });
        await cancellation.letOffAppOnlyChargesOnCancellation(tx, journal, { memberId, seasonYear: SEASON, participantId: `${PREFIX}q-${memberId}`, actorMemberId: officer });
      });
    }
    expect(await live(chargeId)).toBe(34_500);
    expect(await censusOf([chargeId])).toEqual({ faults: [], information: [["PART_MARKED_FAMILY", 34_500], ["NOBODY_LEFT_TO_PAY", 34_500]] });
    await mark(family.subscriptionIds[1]!, "paid");
    expect([await collected(chargeId), await balance(parent)]).toEqual([34_500, 0]);
  });

  it("a credit note's waiver posts once and never touches a bill from before M7", async () => {
    const sam = await payingMember();
    await (await bill([sam]))();
    const { chargeId } = await chargeOf(sam);
    const invoiceId = await invoice(chargeId);
    const credit = () => cancellation.postCancellationCreditNoteWaiver({ invoiceId, participantId: `${PREFIX}note`, creditedCents: 11_500 });
    await Promise.all([credit(), credit()]);
    expect([await live(chargeId), await balance(sam)]).toEqual([0, 0]);
    const old = await fixture.charge(await fixture.member(), [11_500], { xeroInvoiceId: randomUUID() });
    await cancellation.postCancellationCreditNoteWaiver({ invoiceId: old.row.xeroInvoiceId!, participantId: `${PREFIX}old`, creditedCents: 11_500 });
    expect(await r18(old.facts.chargeId)).toBeNull();
  });

  it("an age-up credit comes off the bill for what the invoice took and becomes credit for the rest, never both", async () => {
    const sam = await payingMember();
    await (await bill([sam]))();
    const { chargeId, subscriptionId } = await chargeOf(sam);
    const adjustment = await db.memberSubscriptionAgeUpAdjustment.create({ data: { memberSubscriptionId: subscriptionId, memberId: sam, seasonYear: SEASON, ageUpDate: DECISION, kind: "CREDIT",
      fromAgeTier: "ADULT", toAgeTier: "NOT_APPLICABLE", coveredMonths: 6, fromAnnualCents: 11_500, toAnnualCents: 5_500, amountCents: 3_000, description: "Age group change",
      seasonChargeId: chargeId, creditInvoiceId: randomUUID(), creditInvoiceAmountCents: 2_000 } });
    const settle = () => ageUp.settleAgeUpCreditOnInvoice(adjustment.id, `${PREFIX}note`);
    expect((await Promise.all([settle(), settle()])).sort()).toEqual([false, true]);
    expect([await live(chargeId), await balance(sam)]).toEqual([9_500, 9_500]);
    const lots = await db.memberCredit.findMany({ where: { memberId: sam }, select: { amountCents: true } });
    expect(lots).toEqual([{ amountCents: 1_000 }]);
    await db.memberSubscriptionAgeUpAdjustment.delete({ where: { id: adjustment.id } });
  });

  it("an approved member's joining fee is owed once at the approval's price; an exempt one records nothing owed", async () => {
    const asOf = DECISION;
    const fee = await db.joiningFee.create({ data: { membershipTypeId: TYPE, ageTier: null, amountCents: 2_300, effectiveFrom: new Date("2026-04-01T00:00:00Z") } });
    const [joiner, school] = [await payingMember(), await fixture.member({ ageTier: "NOT_APPLICABLE" })];
    const journal = await doors.resolveSubscriptionMoneyPostingContext();
    const approve = (memberId: string, amountCents: number | null = null) => db.$transaction(async (tx) => {
      const resolved = await joining.resolveJoiningFeeCharge(memberId, { store: tx, amountCents, seasonYear: SEASON, asOf });
      await joining.postJoiningFeeCharge(tx, journal, { memberId, fee: resolved, actorMemberId: officer });
      return resolved.kind;
    });
    expect([await approve(joiner), await balance(joiner)]).toEqual(["owed", 2_300]);
    await db.joiningFee.update({ where: { id: fee.id }, data: { amountCents: 9_900 } });
    await approve(joiner);
    await approve(joiner, 5_000);
    expect(await balance(joiner)).toBe(2_300);
    // An officer's amount never bills an exempt organisation.
    expect([await approve(school, 5_000), await balance(school)]).toEqual(["exempt", 0]);
    expect((await db.memberMoneyEvent.findUniqueOrThrow({ where: { eventKey: memberMoneyEventKeys.joiningFee(school) } })).kind).toBe("ZERO");
  });

  it("the census names a charge the journal missed, a paid charge billed again, and an app-only charge that reached Xero", async () => {
    const missed = await fixture.charge(await fixture.member(), [11_500]);
    expect((await censusOf([missed.facts.chargeId])).faults).toEqual([["CHARGE_WITHOUT_EVENT", 11_500]]);

    const sam = await payingMember();
    await (await bill([sam]))();
    const old = await chargeOf(sam);
    const invoiceId = await invoice(old.chargeId);
    await recordPayments(invoiceId, [payment(`${PREFIX}kept`, 115)]);
    await sync.releaseVoidedSubscriptionInvoice({ subscriptionId: old.subscriptionId, memberId: sam, seasonYear: SEASON, voidedInvoiceId: invoiceId });
    await (await bill([sam]))();
    const rebill = await chargeOf(sam);
    expect([await balance(sam), await r18(rebill.chargeId)]).toEqual([0, null]);
    expect((await censusOf([old.chargeId, rebill.chargeId])).faults).toEqual([["PAID_CHARGE_BILLED_AGAIN", 11_500]]);

    const stray = await fixture.charge(await fixture.member(), [11_500], { appOnly: true });
    await db.xeroSyncOperation.create({ data: { direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "MembershipSubscriptionCharge", localId: stray.facts.chargeId, status: "SUCCEEDED" } });
    expect((await censusOf([stray.facts.chargeId])).faults.map(([kind]) => kind)).toEqual(["APP_ONLY_CHARGE_IN_XERO", "CHARGE_WITHOUT_EVENT"]);
  });
});
