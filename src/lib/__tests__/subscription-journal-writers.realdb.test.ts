import { randomUUID } from "node:crypto";
import { Invoice, Payment } from "xero-node";
import type { MembershipLockoutSettings, PrismaClient } from "@prisma/client";
import { strToU8 } from "fflate";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { XeroFake } from "@/test/providers/xero-fake";
import { requireCalendarDate } from "@/lib/club-time";
import { memberMoneyEventKeys, readSubscriptionCensus, readSubscriptionHeldCents } from "@/lib/member-money";
import { isTransactionContention } from "@/lib/prisma-errors";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { subscriptionJournalFixture } from "./support/subscription-journal-fixture";
import { backendPid, untilBlockedBy } from "./support/race-lock-waits";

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
// The `x`: eight random digits after a hyphen read as a phone number, and the redactor then blanks the whole message.
const PREFIX = `race-m7w-x${randomUUID().slice(0, 8)}-`;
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
let assignments: typeof import("@/lib/seasonal-membership-assignments");
let settingsWrite: typeof import("@/lib/subscription-liability-settings-write");
let priorSettings: MembershipLockoutSettings | null = null;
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
    assignments = await import("@/lib/seasonal-membership-assignments");
    settingsWrite = await import("@/lib/subscription-liability-settings-write");
    priorSettings = await db.membershipLockoutSettings.findUnique({ where: { id: "default" } });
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
    await db.membershipLockoutSettings.deleteMany({ where: { id: "default" } });
    if (priorSettings) await db.membershipLockoutSettings.create({ data: priorSettings });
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

  /** The invoice Xero voided, as the sync releases it. */
  const voidInvoice = (charge: { subscriptionId: string }, memberId: string, voidedInvoiceId: string) =>
    sync.releaseVoidedSubscriptionInvoice({ subscriptionId: charge.subscriptionId, memberId, seasonYear: SEASON, voidedInvoiceId });
  /** A charge the fixture made, posted to the journal as its confirm would. */
  async function posted(made: Awaited<ReturnType<typeof fixture.charge>>) {
    await db.$transaction(async (tx) => doors.postSubscriptionCharge(tx, await doors.resolveSubscriptionMoneyPostingContext(), { facts: made.facts, createdAt: made.row.createdAt }));
    return made.facts.chargeId;
  }
  /** Approve a cancellation's let-off as the approval transaction does. */
  const leave = async (memberId: string) => {
    const journal = await doors.resolveSubscriptionMoneyPostingContext();
    expect(await cancellation.cancellationMayLetOffAppOnlyCharge(memberId, SEASON)).toBe(true);
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await tx.member.update({ where: { id: memberId }, data: { cancelledAt: new Date(), active: false } });
      await cancellation.letOffAppOnlyChargesOnCancellation(tx, journal, { memberId, seasonYear: SEASON, participantId: `${PREFIX}l-${memberId}`, actorMemberId: officer });
    });
  };
  const clean = { faults: [], information: [] };
  const id = (name: string) => `${PREFIX}${name}`;

  it("a payment deleted and entered again in Xero settles, whichever read comes first", async () => {
    const sam = await payingMember();
    await (await bill([sam]))();
    const { chargeId } = await chargeOf(sam);
    const invoiceId = await invoice(chargeId);
    await recordPayments(invoiceId, [payment(id("entered"), 115)]);
    // The membership refresh reads the new payment alone; the invoice read then confirms the old one deleted.
    await recordPayments(invoiceId, [payment(id("re-entered"), 115)]);
    await recordPayments(invoiceId, [payment(id("re-entered"), 115), payment(id("entered"), 115, Payment.StatusEnum.DELETED)]);
    await db.memberSubscription.updateMany({ where: { memberId: sam }, data: { status: "PAID" } });
    expect([await collected(chargeId), await balance(sam)]).toEqual([11_500, 0]);
    expect(await censusOf([chargeId])).toEqual(clean);
  });

  it("cash marked while a deleted payment still stood is topped up to the whole bill once it is read, and an unmark takes all of it back", async () => {
    const sam = await payingMember();
    await (await bill([sam]))();
    const charge = await chargeOf(sam);
    const { chargeId } = charge;
    const invoiceId = await invoice(chargeId);
    await recordPayments(invoiceId, [payment(id("unnoticed"), 50)]);
    await voidInvoice(charge, sam, invoiceId);
    await mark(charge.subscriptionId, "paid");
    expect(await collected(chargeId)).toBe(11_500);
    await recordPayments(invoiceId, [payment(id("unnoticed"), 50, Payment.StatusEnum.DELETED)]);
    expect([await collected(chargeId), await balance(sam)]).toEqual([11_500, 0]);
    expect(await censusOf([chargeId])).toEqual(clean);
    await mark(charge.subscriptionId, "unpaid");
    expect([await collected(chargeId), await balance(sam)]).toEqual([0, 11_500]);
    await mark(charge.subscriptionId, "paid");
    expect([await collected(chargeId), await balance(sam)]).toEqual([11_500, 0]);
  });

  it("billing with Xero off makes an exempt-looking season row payable, and a cancellation can let it off", async () => {
    const [sam, ella] = [await payingMember(), await payingMember()];
    await db.memberSubscription.createMany({ data: [sam, ella].map((memberId) => ({ memberId, seasonYear: SEASON, status: "NOT_REQUIRED" as const })) });
    await setXero(false);
    try { await (await bill([sam, ella], true))(); } finally { await setXero(true); }
    const [hers, his] = [await chargeOf(ella), await chargeOf(sam)];
    await mark(his.subscriptionId, "paid");
    expect([await collected(his.chargeId), await balance(sam)]).toEqual([11_500, 0]);
    await leave(ella);
    expect([await live(hers.chargeId), await balance(ella)]).toEqual([0, 0]);
  });

  it("the last of an app-only family to leave lets the bill off even when they became exempt after it", async () => {
    const [parent, partner] = [await fixture.member(), await fixture.member()];
    const family = await fixture.charge(parent, [30_000], { appOnly: true }, [parent, partner]);
    const chargeId = await posted(family);
    await leave(parent);
    await db.memberSubscription.update({ where: { id: family.subscriptionIds[1] }, data: { status: "NOT_REQUIRED" } });
    await leave(partner);
    expect([await live(chargeId), await balance(parent)]).toEqual([0, 0]);
  });

  it("a void proves its invoice's payments deleted, so the bill after it is posted", async () => {
    const sam = await payingMember();
    await (await bill([sam]))();
    const old = await chargeOf(sam);
    const invoiceId = await invoice(old.chargeId);
    await recordPayments(invoiceId, [payment(id("then-voided"), 50)]);
    // The refresh's read of the voided invoice: Xero lists no payment and says nothing of a deletion.
    await recordPayments(invoiceId, [], { status: Invoice.StatusEnum.VOIDED });
    await voidInvoice(old, sam, invoiceId);
    await setFee(9_200);
    try { await (await bill([sam]))(); } finally { await setFee(11_500); }
    const rebill = await chargeOf(sam);
    expect([await balance(sam), await live(old.chargeId), await live(rebill.chargeId)]).toEqual([9_200, 0, 9_200]);
    expect(await censusOf([old.chargeId, rebill.chargeId])).toEqual(clean);
  });

  /** A family of two, the first marked paid by hand, and what the app then learns of the second. */
  async function partPaidFamily(overrides = {}) {
    const [a, b] = [await payingMember(), await payingMember()];
    const family = await fixture.charge(a, [30_000], overrides, [a, b]);
    const chargeId = await posted(family);
    const [aRow, bRow] = family.subscriptionIds as [string, string];
    await mark(aRow, "paid");
    expect(await collected(chargeId)).toBe(0);
    return { a, b, aRow, bRow, chargeId };
  }
  const settleRest = async (chargeId: string, subscriptionId: string) => {
    const journal = await doors.resolveSubscriptionMoneyPostingContext();
    const postings = await import("@/lib/subscription-journal-postings");
    await db.$transaction(async (tx) => postings.postManualSubscriptionReceiptWhenSettled(tx, journal, { subscriptionId, heldChargeIds: await postings.lockChargesCovering(tx, subscriptionId), marking: false }));
    return collected(chargeId);
  };

  it("a family's marked cash posts when the rest become exempt or pay on their own invoice, never on this bill's own invoice or with nobody marked", async () => {
    const exempt = await partPaidFamily({ appOnly: true });
    await db.memberSubscription.update({ where: { id: exempt.bRow }, data: { status: "NOT_REQUIRED" } });
    expect(await settleRest(exempt.chargeId, exempt.bRow)).toBe(30_000);
    expect([await balance(exempt.a), await censusOf([exempt.chargeId])]).toEqual([0, clean]);

    const elsewhere = await partPaidFamily({ appOnly: true });
    await db.memberSubscription.update({ where: { id: elsewhere.bRow }, data: { status: "PAID", xeroInvoiceId: randomUUID() } });
    expect(await settleRest(elsewhere.chargeId, elsewhere.bRow)).toBe(30_000);
    expect(await censusOf([elsewhere.chargeId])).toEqual(clean);
    await mark(elsewhere.aRow, "unpaid");
    expect(await collected(elsewhere.chargeId)).toBe(0);
    // All settled but nobody marked by hand: no cash was taken for this bill, whatever B paid.
    await db.memberSubscription.update({ where: { id: elsewhere.aRow }, data: { status: "NOT_REQUIRED" } });
    expect(await settleRest(elsewhere.chargeId, elsewhere.bRow)).toBe(0);
    await db.memberSubscription.update({ where: { id: elsewhere.bRow }, data: { xeroInvoiceId: null } });
    expect(await settleRest(elsewhere.chargeId, elsewhere.bRow)).toBe(0);

    const xeroInvoiceId = randomUUID();
    const onThisBill = await partPaidFamily({ xeroInvoiceId });
    await db.memberSubscription.update({ where: { id: onThisBill.bRow }, data: { status: "PAID", xeroInvoiceId } });
    expect(await settleRest(onThisBill.chargeId, onThisBill.bRow)).toBe(0);
  });

  /** How often the hand payment of this bill was recorded or taken back. */
  const handEvents = async (chargeId: string) => {
    const receipt = { event: { eventKey: { startsWith: memberMoneyEventKeys.subscriptionManualReceipt(chargeId) } } };
    return [await db.memberMoneyJournal.count({ where: receipt }), await db.memberMoneyJournal.count({ where: { reverses: receipt } })];
  };

  it("a second read of the other member's paid invoice changes nothing: the family's cash is not taken back and put in again", async () => {
    const { b, bRow, chargeId } = await partPaidFamily({ appOnly: true });
    const [{ xeroTransport }, override, { declareEnvironmentRoleForSuite }] = await Promise.all([
      import("@/test/providers/xero-transport"), import("@/lib/xero-test-client-override"), import("./helpers/environment-role")]);
    const role = declareEnvironmentRoleForSuite("non-production");
    const fake = new XeroFake(PREFIX);
    const transport = xeroTransport(fake);
    override.setXeroClientForTests(transport);
    try {
      const { contactID } = fake.createContact("ella", b);
      await db.member.update({ where: { id: b }, data: { xeroContactId: contactID } });
      const { body } = await transport.xero.accountingApi.createInvoices(transport.tenantId, { invoices: [{
        type: "ACCREC", status: "AUTHORISED", contact: { contactID }, date: "2026-06-20", dueDate: "2026-07-20", reference: "Membership subscription", lineAmountTypes: "NoTax",
        lineItems: [{ quantity: 1, unitAmount: 115, accountCode: "203", description: "Membership subscription" }],
      }] } as never, undefined, undefined, id("own"));
      const invoiceID = body.invoices![0]!.invoiceID!;
      fake.payInvoice(id("own-paid"), invoiceID, 11_500);
      const read = () => sync.checkMembershipStatus(b, SEASON, { yearEndMonth: 3 });
      expect((await read()).status).toBe("PAID");
      expect(await db.memberSubscription.findUniqueOrThrow({ where: { id: bRow }, select: { status: true, xeroInvoiceId: true } })).toEqual({ status: "PAID", xeroInvoiceId: invoiceID });
      expect([await collected(chargeId), await handEvents(chargeId)]).toEqual([30_000, [1, 0]]);
      await read();
      expect([await collected(chargeId), await handEvents(chargeId)]).toEqual([30_000, [1, 0]]);
    } finally {
      override.resetXeroClientForTests();
      role.restore();
    }
  });

  it("a membership change that makes the exempt member owe takes the family's cash back out", async () => {
    const { a, b, bRow, chargeId } = await partPaidFamily();
    await db.membershipSubscriptionChargeCoverage.updateMany({ where: { chargeId }, data: { releasedAt: DECISION } });
    await db.membershipSubscriptionCharge.update({ where: { id: chargeId }, data: { status: "VOIDED" } });
    await db.memberSubscription.update({ where: { id: bRow }, data: { status: "NOT_REQUIRED" } });
    expect([await settleRest(chargeId, bRow), await balance(a)]).toEqual([30_000, 0]);
    const save = async (applyFrom: string) => {
      const change = { memberId: b, seasonYear: SEASON, membershipTypeId: TYPE, applyFrom };
      const { body } = await assignments.getSeasonalMembershipChangePreview({ ...change, yearEndMonth: 3, now: DECISION, clubCurrentSeasonYear: SEASON });
      const { previewToken } = (body as { preview: { previewToken: string } }).preview;
      expect((await assignments.saveSeasonalMembershipAssignment({ ...change, adminMemberId: officer, reason: "now a full member", previewToken, skipXeroContactGroupSync: true })).body).toMatchObject({ changed: true });
    };
    await save("2026-05-01");
    expect((await db.memberSubscription.findUniqueOrThrow({ where: { id: bRow } })).status).toBe("NOT_INVOICED");
    expect([await collected(chargeId), await balance(a), await handEvents(chargeId)]).toEqual([0, 30_000, [1, 1]]);
    // Saved again, there is nothing left to take back.
    await save("2026-05-02");
    expect(await handEvents(chargeId)).toEqual([1, 1]);
  });

  /** A voided family bill whose marked cash stands only because the other member is exempt. */
  async function voidedFamilyWithExempt() {
    const family = await partPaidFamily();
    await db.membershipSubscriptionChargeCoverage.updateMany({ where: { chargeId: family.chargeId }, data: { releasedAt: DECISION } });
    await db.membershipSubscriptionCharge.update({ where: { id: family.chargeId }, data: { status: "VOIDED" } });
    await db.memberSubscription.update({ where: { id: family.bRow }, data: { status: "NOT_REQUIRED" } });
    expect([await settleRest(family.chargeId, family.bRow), await balance(family.a)]).toEqual([30_000, 0]);
    return family;
  }
  const RULE = { requiredTypeAgeRule: "ALWAYS_OWES", liabilityAgeSource: "SEASON_START" } as const;
  /** The clear-up scans the whole season, so refuse rather than move another suite's row. */
  const noForeignExemptRows = async () => {
    await db.membershipLockoutSettings.deleteMany({ where: { id: "default" } });
    expect(await db.memberSubscription.count({ where: { seasonYear: SEASON, status: "NOT_REQUIRED", NOT: { memberId: { startsWith: PREFIX } } } })).toBe(0);
  };
  const saveRule = () => settingsWrite.saveLockoutSettings(db, {
    data: { ...RULE, updatedByMemberId: officer }, liabilityAfterSave: RULE, seasonYear: SEASON, yearEndMonth: 3, today: requireCalendarDate("2026-07-01"),
  });
  /** A real import of the lockout settings; `mode` differs so that each run changes them, and so clears up. */
  async function importRule(mode: "HARD_BLOCK" | "NO_BLOCK") {
    const [{ applyConfigImport }, { buildBundle }, { buildImportPlan }, { getClubFormat }] = await Promise.all([
      import("@/lib/config-transfer/apply"), import("@/lib/config-transfer/bundle"), import("@/lib/config-transfer/import"), import("@/lib/club-format-settings")]);
    const settings = { mode, financialYearEndMonthOverride: null, textFallbackEnabled: true, useFeeScheduleItemCodes: false, ...RULE };
    const bundleBytes = buildBundle({ entries: [{ path: "club-settings/membership-lockout-settings.json", category: "club-settings", rowCount: 1, bytes: strToU8(JSON.stringify(settings)) }],
      appVersion: "0.14.0", prismaMigration: null, includedCategories: ["club-settings"], doorCodesIncluded: false, generatedAt: "2026-07-01T00:00:00.000Z" });
    const format = await getClubFormat();
    const plan = await buildImportPlan(db as never, bundleBytes, { format, mode: "merge" });
    expect(plan.errors).toEqual([]);
    const result = await applyConfigImport({ format, prisma: db, bundleBytes, actorMemberId: officer, expectedFingerprint: plan.fingerprint, mode: "merge", resolutions: [] });
    expect(result).toMatchObject({ backup: { skipped: true }, liabilityClearUp: "done" });
  }

  it.each([
    ["a settings save", async () => { await saveRule(); }, async () => { expect((await saveRule()).clearedStaleRows).toEqual({ clearedCount: 0, clearedMemberIds: [] }); }],
    ["a configuration import", () => importRule("HARD_BLOCK"), () => importRule("NO_BLOCK")],
  ])("the club choosing a rule that makes the exempt member owe takes the family's cash back out, once: %s", async (_name, choose, chooseAgain) => {
    await noForeignExemptRows();
    const { a, bRow, chargeId } = await voidedFamilyWithExempt();
    await choose();
    expect((await db.memberSubscription.findUniqueOrThrow({ where: { id: bRow } })).status).toBe("NOT_INVOICED");
    expect([await collected(chargeId), await balance(a), await handEvents(chargeId)]).toEqual([0, 30_000, [1, 1]]);
    await chooseAgain();
    expect([await collected(chargeId), await balance(a), await handEvents(chargeId)]).toEqual([0, 30_000, [1, 1]]);
  });

  it("the clear-up waits for a bill holding neither the rule key nor a season row, so a membership change or a mark finishes first", async () => {
    await noForeignExemptRows();
    const { aRow, bRow, chargeId } = await voidedFamilyWithExempt();
    const { lockSubscriptionLiabilityRuleShared } = await import("@/lib/subscription-liability-rule-lock");
    let saved: ReturnType<typeof saveRule> | undefined;
    await db.$transaction(async (tx) => {
      await doors.lockSubscriptionCharges(tx, [chargeId]);
      saved = saveRule();
      saved.catch(() => {});
      await untilBlockedBy(db, [await backendPid(tx)]);
      // What the membership change takes next, and the rows a mark writes: refused at once if the clear-up had them.
      await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
      await lockSubscriptionLiabilityRuleShared(tx);
      await tx.$executeRaw`SELECT 1 FROM "MemberSubscription" WHERE "id" IN (${aRow}, ${bRow}) FOR UPDATE NOWAIT`;
    }, { timeout: 20_000 });
    expect((await saved)?.clearedStaleRows?.clearedMemberIds).toHaveLength(1);
    expect([await collected(chargeId), await handEvents(chargeId)]).toEqual([0, [1, 1]]);
  });

  it.each(["void", "exclude"])("a family receipt comes back when the other payment goes away: %s", async (action) => {
    const { b, bRow, chargeId } = await partPaidFamily({ appOnly: true });
    const invoiceId = randomUUID();
    await db.memberSubscription.update({ where: { id: bRow }, data: { status: "PAID", xeroInvoiceId: invoiceId } });
    expect(await settleRest(chargeId, bRow)).toBe(30_000);
    if (action === "void") {
      await sync.releaseVoidedSubscriptionInvoice({ memberId: b, subscriptionId: bRow, seasonYear: SEASON, voidedInvoiceId: invoiceId });
    } else {
      const { excludeOtherSubscriptionInvoice } = await import("@/lib/subscription-other-live-invoice");
      const { OTHER_SUBSCRIPTION_INVOICE_ROLE } = await import("@/lib/subscription-cover-facts");
      const link = await db.xeroObjectLink.create({ data: { localId: bRow, localModel: "MemberSubscription", xeroObjectType: "SUBSCRIPTION", xeroObjectId: invoiceId, role: OTHER_SUBSCRIPTION_INVOICE_ROLE } });
      try {
        expect(await excludeOtherSubscriptionInvoice({ memberId: b, seasonYear: SEASON, invoiceId }, officer)).toBe(true);
      } finally {
        await db.xeroObjectLink.delete({ where: { id: link.id } });
      }
    }
    expect(await collected(chargeId)).toBe(0);
    expect(await censusOf([chargeId])).toEqual({ faults: [], information: [["PART_MARKED_FAMILY", 30_000]] });
    // The journal says who took it back, and why: an officer's exclusion is theirs, a void is Xero's.
    const reversal = await db.memberMoneyEvent.findFirstOrThrow({ where: { journal: { reverses: { event: { eventKey: memberMoneyEventKeys.subscriptionManualReceipt(chargeId) } } } } });
    expect([reversal.origin, reversal.actorMemberId]).toEqual(action === "exclude" ? ["OFFICER", officer] : ["XERO", null]);
  });

  it("cash held on a closed family bill stays held when one of them later reads unpaid", async () => {
    const { b, bRow, chargeId } = await partPaidFamily({ appOnly: true });
    const invoiceId = randomUUID();
    await db.memberSubscription.update({ where: { id: bRow }, data: { status: "PAID", xeroInvoiceId: invoiceId } });
    expect(await settleRest(chargeId, bRow)).toBe(30_000);
    const journal = await doors.resolveSubscriptionMoneyPostingContext();
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await doors.lockSubscriptionCharges(tx, [chargeId]);
      await doors.closeSubscriptionCharge(tx, journal, { chargeId });
    });
    await db.membershipSubscriptionCharge.update({ where: { id: chargeId }, data: { status: "NOT_REQUIRED" } });
    await db.membershipSubscriptionChargeCoverage.updateMany({ where: { chargeId }, data: { releasedAt: new Date() } });
    await sync.releaseVoidedSubscriptionInvoice({ memberId: b, subscriptionId: bRow, seasonYear: SEASON, voidedInvoiceId: invoiceId });
    expect(await censusOf([chargeId])).toEqual({ faults: [], information: [["CASH_HELD", 30_000]] });
  });

  it("names a stranded family mark when only the other member is billed again", async () => {
    const { b, chargeId } = await partPaidFamily();
    await db.membershipSubscriptionChargeCoverage.updateMany({ where: { chargeId }, data: { releasedAt: new Date() } });
    await db.membershipSubscriptionCharge.update({ where: { id: chargeId }, data: { status: "VOIDED" } });
    await (await bill([b]))();
    expect(await live(chargeId)).toBe(0);
    expect(await censusOf([chargeId])).toEqual({ faults: [["MARK_WITHOUT_RECEIPT_AFTER_REBILL", 30_000]], information: [] });
  });

  it("names the stranded mark too when part of the family bill was let off before it was voided", async () => {
    const { b, chargeId } = await partPaidFamily();
    const journal = await doors.resolveSubscriptionMoneyPostingContext();
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await doors.lockSubscriptionCharges(tx, [chargeId]);
      await doors.waiveSubscriptionCharge(tx, journal, { chargeId, waiver: { kind: "cancellation", participantId: id("part") }, cents: 5_000 });
    });
    expect(await live(chargeId)).toBe(25_000);
    await db.membershipSubscriptionChargeCoverage.updateMany({ where: { chargeId }, data: { releasedAt: new Date() } });
    await db.membershipSubscriptionCharge.update({ where: { id: chargeId }, data: { status: "VOIDED" } });
    await (await bill([b]))();
    // Withdrawn, not reversed: the let-off already moved part of it.
    expect([await live(chargeId), (await r18(chargeId))?.reversed]).toEqual([0, false]);
    expect(await censusOf([chargeId])).toEqual({ faults: [["MARK_WITHOUT_RECEIPT_AFTER_REBILL", 30_000]], information: [] });
  });

  it("a mark recorded on a later bill is not called lost on the voided one that bill replaced", async () => {
    const sam = await payingMember();
    await (await bill([sam]))();
    const old = await chargeOf(sam);
    await voidInvoice(old, sam, await invoice(old.chargeId));
    await (await bill([sam]))();
    const { chargeId, subscriptionId } = await chargeOf(sam);
    await mark(subscriptionId, "paid");
    await db.xeroSyncOperation.updateMany({ where: { localId: chargeId }, data: { status: "SUCCEEDED" } });
    await db.membershipSubscriptionCharge.update({ where: { id: chargeId }, data: { status: "CONFLICT", lastErrorCode: "SUBSCRIPTION_ALREADY_PAID" } });
    await close.closeAlreadyPaidSubscriptionCharge({ chargeId, reason: "cash", actorMemberId: officer });
    expect(await censusOf([old.chargeId, chargeId])).toEqual({ faults: [], information: [["CASH_HELD", 11_500]] });
  });

  it("a member marked paid again after a close has the cash recorded as held", async () => {
    const sam = await payingMember();
    await (await bill([sam]))();
    const { chargeId, subscriptionId } = await chargeOf(sam);
    await mark(subscriptionId, "paid");
    await db.xeroSyncOperation.updateMany({ where: { localId: chargeId }, data: { status: "SUCCEEDED" } });
    await db.membershipSubscriptionCharge.update({ where: { id: chargeId }, data: { status: "CONFLICT", lastErrorCode: "SUBSCRIPTION_ALREADY_PAID" } });
    await close.closeAlreadyPaidSubscriptionCharge({ chargeId, reason: "cash", actorMemberId: officer });
    await mark(subscriptionId, "unpaid");
    expect(await balance(sam)).toBe(0);
    await db.memberSubscription.update({ where: { id: subscriptionId }, data: { status: "PAID", manuallyMarkedPaidAt: DECISION } });
    await settleRest(chargeId, subscriptionId);
    expect(await balance(sam)).toBe(0);
    await db.memberSubscription.update({ where: { id: subscriptionId }, data: { status: "NOT_INVOICED", manuallyMarkedPaidAt: null } });
    await mark(subscriptionId, "paid");
    expect([await live(chargeId), await collected(chargeId), await balance(sam)]).toEqual([0, 0, -11_500]);
    expect(await censusOf([chargeId])).toEqual({ faults: [], information: [["CASH_HELD", 11_500]] });
    await mark(subscriptionId, "unpaid");
    expect([await balance(sam), await censusOf([chargeId])]).toEqual([0, clean]);
    // Billed again, the new bill is what the next mark pays.
    await (await bill([sam]))();
    await mark(subscriptionId, "paid");
    expect([await balance(sam), await collected((await chargeOf(sam)).chargeId)]).toEqual([0, 11_500]);
  });

  it("a confirm waits for a cancellation that is committing, whoever the bill is addressed to, and then refuses", async () => {
    const sam = await payingMember();
    await db.memberSubscription.create({ data: { memberId: sam, seasonYear: SEASON, status: "NOT_INVOICED" } });
    const confirm = await bill([sam]);
    let confirmed: Promise<unknown> | undefined;
    await db.$transaction(async (tx) => {
      // All an approval holds between its second look at the bill and its hosting check: too weak to stop a charge that names Sam.
      await tx.member.update({ where: { id: sam }, data: { cancelledAt: DECISION } });
      confirmed = confirm().catch((error: unknown) => error);
      await untilBlockedBy(db, [await backendPid(tx)]);
    });
    expect(String(await confirmed)).toContain("Billing preview changed");
    expect(await balance(sam)).toBe(0);
  });

  it("a confirm that deadlocks with a cancellation loses, saves nothing, and is told to try again", async () => {
    const [child, parent] = [await payingMember(), await payingMember()].sort() as [string, string];
    await db.memberSubscription.createMany({ data: [child, parent].map((memberId) => ({ memberId, seasonYear: SEASON, status: "NOT_INVOICED" as const })) });
    const confirm = await bill([child, parent]);
    let confirmed: Promise<unknown> | undefined;
    await db.$transaction(async (tx) => {
      // The approval holds the parent. The confirm holds the child, waits for the parent, and the approval then wants the child.
      await tx.member.update({ where: { id: parent }, data: { cancelledAt: DECISION } });
      confirmed = confirm().catch((error: unknown) => error);
      await untilBlockedBy(db, [await backendPid(tx)]);
      await tx.member.update({ where: { id: child }, data: { inheritEmailFromId: null } });
    }, { timeout: 20_000 });
    expect(isTransactionContention(await confirmed)).toBe(true);
    expect((await db.member.findUniqueOrThrow({ where: { id: parent } })).cancelledAt).toEqual(DECISION);
    expect(await db.membershipSubscriptionCharge.count({ where: { recipientMemberId: { in: [child, parent] } } })).toBe(0);
    expect([await balance(child), await balance(parent)]).toEqual([0, 0]);
  });

  it("a confirm refuses when a member was marked paid while it ran", async () => {
    const sam = await payingMember();
    await db.memberSubscription.create({ data: { memberId: sam, seasonYear: SEASON, status: "NOT_INVOICED" } });
    const confirm = await bill([sam]);
    let confirmed: Promise<unknown> | undefined;
    await db.$transaction(async (tx) => {
      // The confirm has read Sam's row and waits here to insert his charge, which names him.
      await tx.$executeRaw`SELECT 1 FROM "Member" WHERE "id" = ${sam} FOR UPDATE`;
      confirmed = confirm().catch((error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      await db.memberSubscription.updateMany({ where: { memberId: sam }, data: { status: "PAID", manuallyMarkedPaidAt: new Date(), manuallyMarkedPaidByMemberId: officer } });
    });
    expect(String(await confirmed)).toContain("Billing preview changed");
    expect(await balance(sam)).toBe(0);
  });

  it("a mark that waited behind a confirm is refused, so the bill it missed is paid by the next one", async () => {
    const sam = await payingMember();
    const { id: subscriptionId } = await db.memberSubscription.create({ data: { memberId: sam, seasonYear: SEASON, status: "NOT_INVOICED" } });
    const made = await fixture.charge(sam, [11_500]);
    await db.membershipSubscriptionChargeCoverage.deleteMany({ where: { chargeId: made.facts.chargeId } });
    const journal = await doors.resolveSubscriptionMoneyPostingContext();
    let marked: Promise<unknown> | undefined;
    await db.$transaction(async (tx) => {
      await tx.memberSubscription.update({ where: { id: subscriptionId }, data: { status: "NOT_INVOICED" } });
      await tx.membershipSubscriptionChargeCoverage.create({ data: { chargeId: made.facts.chargeId, subscriptionId, memberId: sam, memberName: "Sam" } });
      await doors.postSubscriptionCharge(tx, journal, { facts: made.facts, createdAt: made.row.createdAt });
      marked = mark(subscriptionId, "paid").catch((error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    expect(String(await marked)).toContain("changed while you were marking it paid");
    await mark(subscriptionId, "paid");
    expect([await balance(sam), await collected(made.facts.chargeId)]).toEqual([0, 11_500]);
  });

  it("a re-bill takes the voided charges before anything a merge waits for, so the two never deadlock", async () => {
    const sam = await payingMember();
    await (await bill([sam]))();
    const old = await chargeOf(sam);
    await voidInvoice(old, sam, await invoice(old.chargeId));
    const confirm = await bill([sam]);
    let confirmed: Promise<unknown> | undefined;
    await db.$transaction(async (tx) => {
      // A merge: the charges first, then the member's own rows.
      await doors.lockSubscriptionChargesOfMembers(tx, [sam]);
      confirmed = confirm();
      confirmed.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      await tx.$executeRaw`SELECT 1 FROM "Member" WHERE "id" = ${sam} FOR UPDATE NOWAIT`;
      await tx.$executeRaw`SELECT 1 FROM "MemberSubscription" WHERE "id" = ${old.subscriptionId} FOR UPDATE NOWAIT`;
    });
    await confirmed;
    expect([await balance(sam), await live(old.chargeId)]).toEqual([11_500, 0]);
  });

  it("a former member is kept while an app-only bill is owed or cash is held for them, and only then", async () => {
    const { formerMemberRetentionBlockers } = await import("@/lib/privacy-retention-selection");
    const sam = await payingMember();
    const made = await fixture.charge(sam, [11_500], { appOnly: true });
    const chargeId = await posted(made);
    const [subscriptionId] = made.subscriptionIds as [string];
    expect(await formerMemberRetentionBlockers(db, sam)).toEqual(["open money"]);
    await mark(subscriptionId, "paid");
    // A charge billed in the app only stays QUEUED for good, so its status alone must not keep him.
    expect(await formerMemberRetentionBlockers(db, sam)).toEqual([]);
    const journal = await doors.resolveSubscriptionMoneyPostingContext();
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await doors.lockSubscriptionCharges(tx, [chargeId]);
      await doors.closeSubscriptionCharge(tx, journal, { chargeId });
    });
    await db.membershipSubscriptionCharge.update({ where: { id: chargeId }, data: { status: "NOT_REQUIRED" } });
    expect(await formerMemberRetentionBlockers(db, sam)).toEqual(["open money"]);
    await mark(subscriptionId, "unpaid");
    expect(await formerMemberRetentionBlockers(db, sam)).toEqual([]);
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
      await joining.postJoiningFeeCharge(tx, journal, { memberId, fee: resolved, actorMemberId: officer, source: "APPROVAL", seasonYear: SEASON, asOf });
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
