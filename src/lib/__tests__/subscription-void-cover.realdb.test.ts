/**
 * Real-PostgreSQL proof that a voided duplicate subscription bill stops being owed
 * once another invoice covers everyone on it, and is owed again, once, when that
 * cover goes (ALP-1396, `INV-MONEY-062`; owner decision, 31 Dec 2026).
 *
 * THE FAULT. Sam is on the family's $300 invoice and the app raises a $115 one for
 * him too. An officer voids the $115 in Xero. The $300 stops a new bill, and only a
 * new bill took a voided charge out of the journal, so Sam owed $115 for good.
 *
 * WHAT IS REAL. Billing, the outbox worker, the membership check, the webhook, the
 * daily refresh, the officer's exclusion and hand mark, the merge, the money
 * journal and the database. Xero is the stateful fake.
 *
 * Ordinary Vitest runs skip the whole file. It needs the guarded, disposable
 * loopback PostgreSQL the race harness uses (#1881), owns its `race-1396-` rows and
 * restores the club singletons it changes. Journal rows are append-only and stay.
 *
 *   RUN_CONCURRENCY_RACE_TESTS=1 \
 *   CONCURRENCY_RACE_DATABASE_URL=postgresql://user:pass@127.0.0.1:55442/concurrency_race_1881 \
 *   pnpm exec vitest run src/lib/__tests__/subscription-void-cover.realdb.test.ts
 */
import { randomUUID } from "node:crypto";
import type { MembershipLockoutSettings, PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readSubscriptionCensus } from "@/lib/member-money";
import { paidSeasonRowWhere } from "@/lib/subscription-lockout-facts";
import { XeroFake } from "@/test/providers/xero-fake";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, untilBlockedBy } from "./support/race-lock-waits";
import { subscriptionJournalFixture } from "./support/subscription-journal-fixture";
import { billingExceptionsFor } from "./support/whole-club-billing-exceptions";

vi.hoisted(() => {
  if (process.env.RUN_CONCURRENCY_RACE_TESTS === "1" && process.env.CONCURRENCY_RACE_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.CONCURRENCY_RACE_DATABASE_URL;
  }
});
/** The sync's own waits, passed on a clock of the suite's: a pause is what keeps it under Xero's calls a minute. */
const paused = vi.hoisted(() => ({ ms: 0 }));
vi.mock("@/lib/xero-sync-cursors", async (importOriginal) => ({ ...(await importOriginal<object>()), throttle: async (ms: number) => { paused.ms += ms; } }));
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
// The `x`: eight random digits after a hyphen read as a phone number, and the redactor then blanks the whole message.
const PREFIX = `race-1396-x${randomUUID().slice(0, 8)}-`;
const SEASON = 2026;
const DECISION = new Date("2026-07-01T00:00:00.000Z");
const [TYPE, FEE] = [`${PREFIX}type`, `${PREFIX}fee`];
/** One $300 fee for the whole family. */
const [FAMILY_TYPE, FAMILY_FEE] = [`${PREFIX}family-type`, `${PREFIX}family-fee`];
const CURSOR = { resourceType: "MEMBERSHIP_INVOICE_SYNC", scope: `season:${SEASON}` };

let db: PrismaClient;
let billing: typeof import("@/lib/membership-subscription-billing");
let outbox: typeof import("@/lib/xero-operation-outbox");
let sync: typeof import("@/lib/xero-membership-sync");
let inbound: typeof import("@/lib/xero-inbound/invoice");
let other: typeof import("@/lib/subscription-other-live-invoice");
let manual: typeof import("@/lib/manual-subscription-payment");
let settle: typeof import("@/lib/subscription-void-cover-settle");
let doors: typeof import("@/lib/member-money/doors");
let xeroOverride: typeof import("@/lib/xero-test-client-override");
let xeroTransport: (typeof import("@/test/providers/xero-transport"))["xeroTransport"];
let resetRateLimits: () => void;
let role: SuiteEnvironmentRoleDeclaration | undefined;
let priorSettings: MembershipLockoutSettings | null = null;
let priorModule: { xeroIntegration: boolean } | null = null;
let officer: string;
const fixture = subscriptionJournalFixture(PREFIX, () => db);
const { balance, live, collected } = fixture;

(RUN ? describe : describe.skip)("a voided subscription bill another invoice covers — real PostgreSQL (ALP-1396)", { timeout: 30_000 }, () => {
  let fake: XeroFake;
  let transport: ReturnType<typeof xeroTransport>;

  async function payingMember(membershipTypeId = TYPE) {
    const id = await fixture.member();
    await db.seasonalMembershipAssignment.create({ data: { memberId: id, seasonYear: SEASON, membershipTypeId } });
    const { contactID } = fake.createContact(id, id);
    await db.member.update({ where: { id }, data: { xeroContactId: contactID } });
    return { id, contact: contactID };
  }
  type Member = Awaited<ReturnType<typeof payingMember>>;

  /** An invoice an officer raises by hand in Xero, on one contact. */
  async function byHand(contact: string, dollars: number, over: { reference?: string; accountCode?: string; itemCode?: string } = {}) {
    const { body } = await transport.xero.accountingApi.createInvoices(transport.tenantId, { invoices: [{
      type: "ACCREC", status: "AUTHORISED", contact: { contactID: contact }, date: "2026-06-20", dueDate: "2026-07-20", lineAmountTypes: "NoTax",
      reference: over.reference ?? "Family subscription",
      lineItems: [{ quantity: 1, unitAmount: dollars, accountCode: over.accountCode ?? "203", itemCode: over.itemCode, description: over.reference ?? "Family membership subscription" }],
    }] } as never, undefined, undefined, randomUUID());
    return body.invoices![0]!.invoiceID!;
  }
  /** The first of them gets the family's bills. */
  async function family(...members: Member[]) {
    const { id } = await db.familyGroup.create({ data: { name: `${PREFIX}family` } });
    for (const { id: memberId } of members) await db.familyGroupMember.create({ data: { familyGroupId: id, memberId } });
    const billing = await db.familyGroupMember.findFirstOrThrow({ where: { familyGroupId: id, memberId: members[0]!.id } });
    await db.familyGroup.update({ where: { id }, data: { billingMembershipId: billing.id } });
  }
  const creditInFull = (member: Member, invoiceId: string, cents = 30_000) => {
    const note = fake.createCreditNote(`credit:${invoiceId}`, member.contact, cents);
    fake.allocate(`allocate:${invoiceId}`, note.creditNoteID, invoiceId, cents);
  };
  const webhook = (invoiceId: string) => inbound.reconcileXeroInvoice(invoiceId, CLUB_FORMAT_TEST, { yearEndMonth: 3 });
  const check = (member: Member) => sync.checkMembershipStatus(member.id, SEASON, { yearEndMonth: 3 });
  const refresh = () => sync.refreshAllMembershipStatuses(SEASON, { includeBackfillCandidates: false, yearEndMonth: 3 });
  const seasonLook = () => settle.settleVoidedChargesOfSeason(SEASON, { pause: async () => undefined });
  const clearCursor = () => db.xeroSyncCursor.deleteMany({ where: CURSOR });
  const runWorker = () => outbox.processQueuedXeroOutboxOperations({ limit: 50 });
  async function bill(members: Member[]) {
    const preview = await billing.buildSubscriptionBillingPreview({ seasonYear: SEASON, decisionDate: DECISION, memberIds: members.map(({ id }) => id), yearEndMonth: 3, xeroInvoicingOff: false });
    return billing.confirmSubscriptionBillingPreview({ preview, expectedConfirmationToken: preview.confirmationToken, source: "ANNUAL_BATCH", confirmedByMemberId: officer });
  }
  const rowOf = (member: Member) => db.memberSubscription.findUniqueOrThrow({ where: { memberId_seasonYear: { memberId: member.id, seasonYear: SEASON } }, select: { id: true, status: true, xeroInvoiceId: true } });
  const newestCharge = async (member: Member) => (await db.membershipSubscriptionCharge.findFirstOrThrow({ where: { recipientMemberId: member.id }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { id: true } })).id;
  const censusOf = async (chargeIds: string[]) => {
    const census = await db.$transaction((tx) => readSubscriptionCensus(tx, { since: new Date("2000-01-01T00:00:00Z") }), { timeout: 60_000 });
    const mine = <T extends { chargeId: string; kind: string; cents: number }>(rows: T[]) => rows.filter((row) => chargeIds.includes(row.chargeId)).map((row) => [row.kind, row.cents]);
    return { faults: mine(census.faults), information: mine(census.information) };
  };
  const QUIET = { faults: [], information: [] };
  const stands = (cents: number) => ({ faults: [], information: [["VOIDED_DEBT_STANDS", cents]] });
  const tasks = (chargeId: string) => db.xeroSyncOperation.findMany({ where: { localId: chargeId, entityType: "REVIEW" }, select: { status: true, replayable: true, lastErrorCode: true, lastErrorMessage: true, manuallyResolvedAt: true, manuallyResolvedById: true, manuallyResolvedReason: true } });
  const openTasks = async (chargeId: string) => (await tasks(chargeId)).filter((task) => task.manuallyResolvedAt === null);
  const mark = (rowId: string, direction: "paid" | "unpaid") => manual.applyManualSubscriptionPayment(direction === "paid"
    ? { subscriptionId: rowId, direction, actingMemberId: officer, notifyMember: false } : { subscriptionId: rowId, direction, actingMemberId: officer });

  /** Billed $115 by the app, and that invoice raised. */
  async function billedSam() {
    const sam = await payingMember();
    await bill([sam]);
    return { sam, raise: async () => { await runWorker(); const chargeId = await newestCharge(sam);
      return { chargeId, own: (await db.membershipSubscriptionCharge.findUniqueOrThrow({ where: { id: chargeId } })).xeroInvoiceId! }; } };
  }
  /** The family's $300 is linked to Sam before the app's $115 is raised: Sam holds both. */
  async function twoLiveInvoices() {
    const { sam, raise } = await billedSam();
    const family = await byHand(sam.contact, 300);
    await check(sam);
    expect((await rowOf(sam)).xeroInvoiceId).toBe(family);
    return { sam, family, ...await raise() };
  }
  async function voidIt(invoiceId: string) { fake.voidInvoice(invoiceId); await webhook(invoiceId); }
  /** Both live, then the $115 voided: cleared. */
  async function clearedSam() {
    const sams = await twoLiveInvoices();
    await voidIt(sams.own);
    expect([await balance(sams.sam.id), await censusOf([sams.chargeId])]).toEqual([0, QUIET]);
    return sams;
  }
  /** A bill for several members, voided and released, its R18 posted. */
  async function voidedFamilyBill(members: Member[], cents = 30_000) {
    const { facts, row, subscriptionIds } = await fixture.charge(members[0]!.id, [cents], { xeroInvoiceId: randomUUID(), xeroInvoiceNumber: "INV-0900" }, members.map(({ id }) => id));
    await db.$transaction(async (tx) => doors.postSubscriptionCharge(tx, await doors.resolveSubscriptionMoneyPostingContext(), { facts, createdAt: row.createdAt }));
    await db.membershipSubscriptionChargeCoverage.updateMany({ where: { chargeId: facts.chargeId }, data: { releasedAt: new Date() } });
    await db.membershipSubscriptionCharge.update({ where: { id: facts.chargeId }, data: { status: "VOIDED" } });
    return { chargeId: facts.chargeId, rowIds: subscriptionIds };
  }

  beforeAll(async () => {
    const url = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
    assertSafeRaceDbUrl(url, "voided bill cover");
    process.env.DATABASE_URL = url;
    ({ prisma: db } = await import("@/lib/prisma"));
    billing = await import("@/lib/membership-subscription-billing");
    outbox = await import("@/lib/xero-operation-outbox");
    sync = await import("@/lib/xero-membership-sync");
    inbound = await import("@/lib/xero-inbound/invoice");
    other = await import("@/lib/subscription-other-live-invoice");
    manual = await import("@/lib/manual-subscription-payment");
    settle = await import("@/lib/subscription-void-cover-settle");
    doors = await import("@/lib/member-money/doors");
    xeroOverride = await import("@/lib/xero-test-client-override");
    ({ xeroTransport } = await import("@/test/providers/xero-transport"));
    ({ resetXeroRateLimitStateForTests: resetRateLimits } = await import("@/lib/xero-api-client"));
    role = (await import("./helpers/environment-role")).declareEnvironmentRoleForSuite("non-production");
    (await import("@/lib/financial-year")).__setFinancialYearEndMonthForTesting(3);
    priorSettings = await db.membershipLockoutSettings.findUnique({ where: { id: "default" } });
    priorModule = await db.clubModuleSettings.findUnique({ where: { id: "default" }, select: { xeroIntegration: true } });
    await db.membershipLockoutSettings.upsert({ where: { id: "default" }, create: { id: "default", useFeeScheduleItemCodes: false }, update: { useFeeScheduleItemCodes: false } });
    await db.clubModuleSettings.upsert({ where: { id: "default" }, create: { id: "default", xeroIntegration: true }, update: { xeroIntegration: true }, select: { id: true } });
    await db.xeroAccountMapping.upsert({ where: { key: "subscriptionIncome" }, create: { key: "subscriptionIncome", code: "203" }, update: {} });
    officer = await fixture.member({ role: "ADMIN" });
    await db.membershipType.create({ data: { id: TYPE, key: TYPE, name: "ALP-1396 Required", subscriptionBehavior: "REQUIRED" } });
    await db.membershipAnnualFee.create({ data: { id: FEE, membershipTypeId: TYPE, ageTier: null, amountCents: 11_500, billingBasis: "PER_MEMBER", prorationRule: "NONE",
      effectiveFrom: new Date("2026-04-01T00:00:00.000Z"), components: { create: [{ label: "Subscription", amountCents: 11_500, prorate: false }] } } });
    await db.membershipType.create({ data: { id: FAMILY_TYPE, key: FAMILY_TYPE, name: "ALP-1396 Family", subscriptionBehavior: "REQUIRED" } });
    await db.membershipAnnualFee.create({ data: { id: FAMILY_FEE, membershipTypeId: FAMILY_TYPE, ageTier: null, amountCents: 30_000, billingBasis: "PER_FAMILY", prorationRule: "NONE",
      effectiveFrom: new Date("2026-04-01T00:00:00.000Z"), components: { create: [{ label: "Family subscription", amountCents: 30_000, prorate: false }] } } });
  }, 60_000);

  beforeEach(() => {
    fake = new XeroFake(`${PREFIX}${randomUUID().slice(0, 6)}-`);
    transport = xeroTransport(fake);
    xeroOverride.setXeroClientForTests(transport);
    resetRateLimits();
  });
  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    xeroOverride?.resetXeroClientForTests();
    role?.restore();
    if (!db) return;
    expect(await fixture.faults()).toEqual([]);
    const rows = (await db.memberSubscription.findMany({ where: { memberId: { startsWith: PREFIX } }, select: { id: true } })).map((row) => row.id);
    await db.xeroObjectLink.deleteMany({ where: { OR: [{ localId: { in: rows } }, { localId: { startsWith: PREFIX } }] } });
    await db.xeroSandboxContactContainment.deleteMany({ where: { xeroContactId: { startsWith: PREFIX } } });
    await db.xeroSyncOperation.deleteMany({ where: { OR: [{ localId: { in: rows } }, { localId: { startsWith: PREFIX } }] } });
    await db.membershipBillingException.deleteMany({ where: { memberId: { startsWith: PREFIX } } });
    await db.familyGroup.deleteMany({ where: { name: { startsWith: PREFIX } } });
    await fixture.cleanUp();
    await clearCursor();
    await db.membershipLockoutSettings.deleteMany({ where: { id: "default" } });
    if (priorSettings) await db.membershipLockoutSettings.create({ data: priorSettings });
    if (priorModule) await db.clubModuleSettings.update({ where: { id: "default" }, data: priorModule, select: { id: true } });
    else await db.clubModuleSettings.deleteMany({ where: { id: "default" } });
  });

  it("Sam's $115 stops being owed when it is voided beside the family's $300, and stays cleared once that is paid", async () => {
    const { sam, family, own, chargeId } = await twoLiveInvoices();
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([11_500, QUIET]);
    await voidIt(own);
    expect([await balance(sam.id), await live(chargeId), await censusOf([chargeId])]).toEqual([0, 0, QUIET]);
    // Nothing else moved: the void's own effects are as they were, and he is not billed again.
    await check(sam);
    expect(await rowOf(sam)).toMatchObject({ status: "UNPAID", xeroInvoiceId: family });
    expect((await bill([sam])).chargeIds).toEqual([]);
    fake.payInvoice("pays", family, 30_000);
    await webhook(family);
    expect((await rowOf(sam)).status).toBe("PAID");
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([0, QUIET]);
  });

  it("clears it as well when the $115 is voided first and the $300 raised by hand later", async () => {
    const { sam, raise } = await billedSam();
    const { chargeId, own } = await raise();
    await voidIt(own);
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([11_500, stands(11_500)]);
    const family = await byHand(sam.contact, 300);
    await webhook(family);
    // The voided invoice is still on his contact, and no longer hides the live one.
    expect(await rowOf(sam)).toMatchObject({ status: "UNPAID", xeroInvoiceId: family });
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([0, QUIET]);
    expect((await bill([sam])).chargeIds).toEqual([]);
  });

  it("brings the debt back once when the $300 is voided too, and a new bill then replaces it", async () => {
    const { sam, family, chargeId } = await clearedSam();
    await voidIt(family);
    await Promise.all([check(sam), seasonLook()]);
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([11_500, stands(11_500)]);
    await db.membershipAnnualFee.update({ where: { id: FEE }, data: { amountCents: 9_200 } });
    await db.membershipAnnualFeeComponent.updateMany({ where: { membershipAnnualFeeId: FEE }, data: { amountCents: 9_200 } });
    try { await bill([sam]); } finally {
      await db.membershipAnnualFee.update({ where: { id: FEE }, data: { amountCents: 11_500 } });
      await db.membershipAnnualFeeComponent.updateMany({ where: { membershipAnnualFeeId: FEE }, data: { amountCents: 11_500 } });
    }
    const rebill = await newestCharge(sam);
    expect(rebill).not.toBe(chargeId);
    expect([await balance(sam.id), await live(chargeId), await live(rebill), await censusOf([chargeId, rebill])]).toEqual([9_200, 0, 9_200, QUIET]);
    // Replaced: no later invoice of anyone's touches it again.
    await webhook(await byHand(sam.contact, 300));
    expect([await live(chargeId), await live(rebill)]).toEqual([0, 9_200]);
  });

  it("brings it back when an officer marks the $300 as not a subscription for the season", async () => {
    const { sam, family, chargeId } = await clearedSam();
    expect(await other.excludeOtherSubscriptionInvoice({ memberId: sam.id, seasonYear: SEASON, invoiceId: family }, officer)).toBe(true);
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([11_500, stands(11_500)]);
    await check(sam);
    expect(await balance(sam.id)).toBe(11_500);
  });

  it("the daily refresh brings it back when the $300 is credited in full and no webhook came, once a club day", async () => {
    const { sam, family, chargeId } = await clearedSam();
    const invoice = fake.snapshot().invoices.find(({ invoiceID }) => invoiceID === family)!;
    const note = fake.createCreditNote("credits", invoice.contactID, 30_000);
    await clearCursor();
    // Nothing on it yet: a look finds the cover still there.
    await refresh();
    expect(await balance(sam.id)).toBe(0);
    fake.allocate("allocates", note.creditNoteID, family, 30_000);
    await seasonLook();
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([11_500, stands(11_500)]);

    const looked = vi.spyOn(db.membershipSubscriptionCharge, "findMany");
    const wholeSeason = () => looked.mock.calls.filter(([args]) => JSON.stringify(args).includes('{"AND":[{"seasonYear":')).length;
    await refresh();
    expect(wholeSeason()).toBe(0);
    await db.xeroSyncCursor.update({ where: { resourceType_scope: CURSOR }, data: { metadata: { voidedBillsSettledOn: "2026-06-30" } } });
    await refresh();
    expect(wholeSeason()).toBe(1);
  });

  it("does not clear on an invoice Xero will not show, and keeps a cleared debt cleared when it stops answering", async () => {
    const { sam, own, chargeId } = await twoLiveInvoices();
    fake.voidInvoice(own);
    const real = transport.xero.accountingApi.getInvoice;
    const down = vi.fn(async (...args: Parameters<typeof real>) => { if (args[1] !== own) throw new Error("Xero is down"); return real(...args); });
    transport.xero.accountingApi.getInvoice = down as unknown as typeof real;
    await webhook(own);
    expect(await balance(sam.id)).toBe(11_500);
    transport.xero.accountingApi.getInvoice = real;
    await seasonLook();
    expect(await balance(sam.id)).toBe(0);
    transport.xero.accountingApi.getInvoice = down as unknown as typeof real;
    await seasonLook();
    transport.xero.accountingApi.getInvoice = real;
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([0, QUIET]);
  });

  it("an app bill for the family that covers Sam replaces his debt once, and is never judged as cover", async () => {
    const { sam, raise } = await billedSam();
    const { chargeId, own } = await raise();
    await voidIt(own);
    const ann = await payingMember();
    const { facts, row } = await fixture.charge(ann.id, [30_000], {}, [ann.id, sam.id]);
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await doors.postSubscriptionCharge(tx, await doors.resolveSubscriptionMoneyPostingContext(), { facts, createdAt: row.createdAt, voidedChargeIds: [chargeId] });
    });
    await seasonLook();
    expect([await balance(sam.id), await balance(ann.id), await censusOf([chargeId, facts.chargeId])]).toEqual([0, 30_000, QUIET]);
    // One active claim on a season row: the voided bill's can never be made active beside it.
    await expect(db.membershipSubscriptionChargeCoverage.updateMany({ where: { chargeId }, data: { releasedAt: null } })).rejects.toThrow(/unique|Unique/);
  });

  it("a merge of two members who both have a season row is refused while the duplicate's is on a bill", async () => {
    const { sam } = await clearedSam();
    const ann = await payingMember();
    await db.memberSubscription.create({ data: { memberId: ann.id, seasonYear: SEASON, status: "NOT_INVOICED" } });
    const { buildMemberMergePreview } = await import("@/lib/member-merge");
    const preview = await buildMemberMergePreview({ masterId: ann.id, loserId: sam.id, actorMemberId: officer });
    expect(JSON.stringify(preview)).toContain('"code":"subscription_collision"');
    expect(await balance(sam.id)).toBe(0);
  });

  it("Ann's app bill sent to Sam's contact neither clears his debt nor stops him being billed again", async () => {
    const { sam, raise } = await billedSam();
    const { chargeId, own } = await raise();
    await voidIt(own);
    const ann = await payingMember();
    const annsInvoice = await byHand(sam.contact, 300);
    const { facts, row } = await fixture.charge(sam.id, [30_000], { xeroInvoiceId: annsInvoice, status: "EMAILED" }, [ann.id]);
    await db.$transaction(async (tx) => doors.postSubscriptionCharge(tx, await doors.resolveSubscriptionMoneyPostingContext(), { facts, createdAt: row.createdAt }));
    await db.memberSubscription.updateMany({ where: { memberId: ann.id }, data: { xeroInvoiceId: annsInvoice, status: "UNPAID" } });
    await webhook(annsInvoice);
    await seasonLook();
    expect([await live(chargeId), await censusOf([chargeId])]).toEqual([11_500, stands(11_500)]);
    expect((await rowOf(sam)).xeroInvoiceId).toBeNull();
    await bill([sam]);
    const rebill = await db.membershipSubscriptionChargeCoverage.findFirstOrThrow({ where: { releasedAt: null, subscription: { memberId: sam.id } }, select: { chargeId: true } });
    expect(rebill.chargeId).not.toBe(chargeId);
    expect([await live(chargeId), await live(rebill.chargeId)]).toEqual([0, 11_500]);
  });

  it("a joining fee, or an invoice credited in full, is not cover", async () => {
    const { sam, family, own, chargeId } = await twoLiveInvoices();
    const link = await db.xeroObjectLink.create({ data: { localId: sam.id, localModel: "Member", xeroObjectId: family, xeroObjectType: "INVOICE", role: "ENTRANCE_FEE_INVOICE" } });
    await voidIt(own);
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([11_500, stands(11_500)]);
    await db.xeroObjectLink.delete({ where: { id: link.id } });
    const note = fake.createCreditNote("note", sam.contact, 30_000);
    fake.allocate("all", note.creditNoteID, family, 30_000);
    await seasonLook();
    expect(await balance(sam.id)).toBe(11_500);
  });

  it("a family bill stays owed in full while one of them has no other invoice, an officer is told once, and it clears when the last one has", async () => {
    const [sam, ann] = [await payingMember(), await payingMember()];
    const { chargeId, rowIds } = await voidedFamilyBill([sam, ann]);
    expect(await censusOf([chargeId])).toEqual(stands(30_000));
    await webhook(await byHand(sam.contact, 300));
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([30_000, stands(30_000)]);
    await Promise.all([settle.settleVoidedChargesOfRow({ id: rowIds[0]! }), seasonLook()]);
    const told = await tasks(chargeId);
    expect(told).toEqual([expect.objectContaining({ status: "FAILED", replayable: false, lastErrorCode: "VOIDED_FAMILY_BILL_PART_COVERED" })]);
    expect(told[0]!.lastErrorMessage).toContain("found none for 1 member who is still with the club");
    const anns = await byHand(ann.contact, 115);
    await webhook(anns);
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([0, QUIET]);
    // One of them loses it: the whole bill is owed again.
    await voidIt(anns);
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([30_000, stands(30_000)]);
    expect(await tasks(chargeId)).toHaveLength(1);
  });

  it("a bill partly let off clears for what was left, comes back, and clears again", async () => {
    const { sam, family, own, chargeId } = await twoLiveInvoices();
    const journal = await doors.resolveSubscriptionMoneyPostingContext();
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await doors.waiveSubscriptionCharge(tx, journal, { chargeId, waiver: { kind: "cancellation", participantId: `${PREFIX}part` }, cents: 2_500 });
    });
    await voidIt(own);
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([0, QUIET]);
    const links = { where: { xeroObjectId: family, localModel: "MemberSubscription", role: "OTHER_SUBSCRIPTION_INVOICE" } };
    await db.xeroObjectLink.updateMany({ ...links, data: { active: false } });
    await seasonLook();
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([9_000, stands(9_000)]);
    await db.xeroObjectLink.updateMany({ ...links, data: { active: true } });
    await seasonLook();
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([0, QUIET]);
  });

  it("two looks at once clear it once, and two at once bring it back once", async () => {
    const { sam, family, own, chargeId } = await twoLiveInvoices();
    fake.voidInvoice(own);
    const { id } = await rowOf(sam);
    await sync.releaseVoidedSubscriptionInvoice({ subscriptionId: id, memberId: sam.id, seasonYear: SEASON, voidedInvoiceId: own });
    await Promise.all([1, 2, 3].map(() => settle.settleVoidedChargesOfRow({ id })));
    expect([await balance(sam.id), await live(chargeId)]).toEqual([0, 0]);
    fake.voidInvoice(family);
    await Promise.all([1, 2, 3].map(() => settle.settleVoidedChargesOfRow({ id })));
    expect([await balance(sam.id), await live(chargeId)]).toEqual([11_500, 11_500]);
  });

  it("a credit that lands between the first look and the clear's commit brings the debt straight back", async () => {
    const { sam, family, own, chargeId } = await twoLiveInvoices();
    fake.voidInvoice(own);
    const { id } = await rowOf(sam);
    await sync.releaseVoidedSubscriptionInvoice({ subscriptionId: id, memberId: sam.id, seasonYear: SEASON, voidedInvoiceId: own });
    const note = fake.createCreditNote("late", sam.contact, 30_000);
    let settling: Promise<void> | undefined;
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      settling = settle.settleVoidedChargesOfRow({ id });
      await untilBlockedBy(db, [await backendPid(tx)]);
      fake.allocate("late-allocation", note.creditNoteID, family, 30_000);
    }, { timeout: 20_000 });
    await settling;
    expect(await db.memberMoneyEvent.count({ where: { kind: "REVERSAL", sourceIdentity: chargeId } })).toBe(2);
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([11_500, stands(11_500)]);
  });

  it("a look that waited behind a new bill finds the debt replaced, and leaves it", async () => {
    const { sam, raise } = await billedSam();
    const { chargeId, own } = await raise();
    await voidIt(own);
    const row = await rowOf(sam);
    // Cover appears without its webhook, so only this look knows of it.
    const family = await byHand(sam.contact, 300);
    await db.xeroObjectLink.create({ data: { localId: row.id, localModel: "MemberSubscription", xeroObjectId: family, xeroObjectType: "SUBSCRIPTION", role: "OTHER_SUBSCRIPTION_INVOICE" } });
    let settling: Promise<void> | undefined;
    const { facts, row: created } = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      settling = settle.settleVoidedChargesOfRow(row);
      await untilBlockedBy(db, [await backendPid(tx)]);
      const rebill = await fixture.charge(sam.id, [9_200]);
      await doors.postSubscriptionCharge(tx, await doors.resolveSubscriptionMoneyPostingContext(), { facts: rebill.facts, createdAt: rebill.row.createdAt, voidedChargeIds: [chargeId] });
      return rebill;
    }, { timeout: 20_000 });
    await settling;
    await settle.settleVoidedChargesOfRow(row);
    expect(created.id).toBe(facts.chargeId);
    expect([await balance(sam.id), await live(chargeId), await live(facts.chargeId)]).toEqual([9_200, 0, 9_200]);
  });

  it("a member marked paid by hand after the clear gets the debt back and the cash recorded on it, and an unmark clears it again", async () => {
    const { sam, own, chargeId } = await twoLiveInvoices();
    const { id } = await rowOf(sam);
    // The check stopped once the void was released, before it put his row on the $300: only then can he be marked.
    fake.voidInvoice(own);
    await sync.releaseVoidedSubscriptionInvoice({ subscriptionId: id, memberId: sam.id, seasonYear: SEASON, voidedInvoiceId: own });
    await settle.settleVoidedChargesOfRow({ id });
    expect([(await rowOf(sam)).xeroInvoiceId, await balance(sam.id)]).toEqual([null, 0]);
    await mark(id, "paid");
    expect([await collected(chargeId), await balance(sam.id), await censusOf([chargeId])]).toEqual([11_500, 0, QUIET]);
    // Marked, or holding a payment, it is never cleared, whatever covers him.
    await seasonLook();
    expect(await live(chargeId)).toBe(11_500);
    await mark(id, "unpaid");
    expect([await collected(chargeId), await live(chargeId), await balance(sam.id), await censusOf([chargeId])]).toEqual([0, 0, 0, QUIET]);
  });

  it("a member who becomes exempt keeps the debt cleared while the $300 stands, though his row no longer names it", async () => {
    const { sam, raise } = await billedSam();
    const { chargeId, own } = await raise();
    await voidIt(own);
    const family = await byHand(sam.contact, 300);
    await webhook(family);
    const exempt = await db.membershipType.create({ data: { id: `${PREFIX}exempt`, key: `${PREFIX}exempt`, name: "ALP-1396 Exempt", subscriptionBehavior: "NOT_REQUIRED" } });
    await db.seasonalMembershipAssignment.updateMany({ where: { memberId: sam.id }, data: { membershipTypeId: exempt.id } });
    await check(sam);
    expect(await rowOf(sam)).toMatchObject({ status: "NOT_REQUIRED", xeroInvoiceId: null });
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([0, QUIET]);
    await voidIt(family);
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([11_500, stands(11_500)]);
  });

  it("a member who has left does not get the debt back when the app credits the invoice that covered him", async () => {
    const { sam, family, chargeId } = await clearedSam();
    await db.member.update({ where: { id: sam.id }, data: { cancelledAt: new Date() } });
    const note = fake.createCreditNote("leaves", sam.contact, 30_000);
    fake.allocate("leaves-allocation", note.creditNoteID, family, 30_000);
    await webhook(family);
    await seasonLook();
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([0, QUIET]);
  });

  it("a look that waited while he was marked paid by hand leaves the debt, and the cash on it", async () => {
    const { sam, own, chargeId } = await twoLiveInvoices();
    fake.voidInvoice(own);
    const { id } = await rowOf(sam);
    await sync.releaseVoidedSubscriptionInvoice({ subscriptionId: id, memberId: sam.id, seasonYear: SEASON, voidedInvoiceId: own });
    let settling: Promise<void> | undefined;
    let marked: Promise<unknown> | undefined;
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      settling = settle.settleVoidedChargesOfRow({ id });
      await untilBlockedBy(db, [await backendPid(tx)]);
      // The mark takes only the charge's row, so it commits while the look still waits.
      marked = mark(id, "paid");
      await vi.waitFor(async () => expect(await collected(chargeId)).toBe(11_500), { timeout: 10_000 });
    }, { timeout: 20_000 });
    await Promise.all([settling, marked]);
    expect([await live(chargeId), await collected(chargeId), await balance(sam.id), await censusOf([chargeId])]).toEqual([11_500, 11_500, 0, QUIET]);
  });

  it("the census names a cleared bill whose cover the app has lost, until the next look", async () => {
    const { sam, family, chargeId } = await clearedSam();
    await db.xeroObjectLink.updateMany({ where: { xeroObjectId: family, localModel: "MemberSubscription" }, data: { active: false } });
    await db.memberSubscription.updateMany({ where: { memberId: sam.id }, data: { xeroInvoiceId: null } });
    expect(await censusOf([chargeId])).toEqual({ faults: [["CLEARED_WITHOUT_COVER", 11_500]], information: [] });
    await seasonLook();
    expect(await censusOf([chargeId])).toEqual(stands(11_500));
  });

  // The review of PR #6245, by its own numbers.
  it("1: a member is not paid by a hand-made invoice since credited in full: the $115 is owed again and he can be billed", async () => {
    const { sam, raise } = await billedSam();
    const { chargeId, own } = await raise();
    await voidIt(own);
    const hand = await byHand(sam.contact, 300);
    await webhook(hand);
    expect([(await rowOf(sam)).xeroInvoiceId, await balance(sam.id)]).toEqual([hand, 0]);
    creditInFull(sam, hand);
    // Xero shows an invoice credited in full as PAID.
    expect(fake.snapshot().invoices.find(({ invoiceID }) => invoiceID === hand)!.status).toBe("PAID");
    await webhook(hand);
    expect(await check(sam)).toMatchObject({ status: "NOT_INVOICED" });
    expect(await rowOf(sam)).toMatchObject({ status: "NOT_INVOICED", xeroInvoiceId: null });
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([11_500, stands(11_500)]);
    expect((await bill([sam])).chargeIds).toHaveLength(1);
    expect([await balance(sam.id), await live(chargeId)]).toEqual([11_500, 0]);
  });

  it("1: with no voided invoice beside it, one credited in full still reads as it always did", async () => {
    const sam = await payingMember();
    const hand = await byHand(sam.contact, 300);
    creditInFull(sam, hand);
    await webhook(hand);
    expect(await rowOf(sam)).toMatchObject({ status: "PAID", xeroInvoiceId: hand });
  });

  describe("the app's $115 is dated outside the season, so Xero never lists its void (ALP-1445)", () => {
    /** Billed $115, and that invoice raised: before the season began, unless given another date. */
    async function billedEarly(date = "2026-03-20") {
      const { createInvoices } = transport.xero.accountingApi;
      transport.xero.accountingApi.createInvoices = ((tenantId, body, ...rest) =>
        createInvoices(tenantId, { ...body, invoices: body.invoices!.map((invoice) => ({ ...invoice, date })) }, ...rest)) as typeof createInvoices;
      const { sam, raise } = await billedSam();
      const raised = await raise();
      transport.xero.accountingApi.createInvoices = createInvoices;
      return { sam, ...raised };
    }

    it.each<[string, (made: Awaited<ReturnType<typeof billedEarly>>) => Promise<void>]>([
      ["before the void", async ({ sam, own }) => {
        creditInFull(sam, await byHand(sam.contact, 300));
        await voidIt(own);
      }],
      ["after the void, with his row on it", async ({ sam, own }) => {
        await voidIt(own);
        const hand = await byHand(sam.contact, 300);
        await webhook(hand);
        expect([await rowOf(sam), await balance(sam.id)]).toEqual([expect.objectContaining({ status: "UNPAID", xeroInvoiceId: hand }), 0]);
        creditInFull(sam, hand);
        await webhook(hand);
      }],
    ])("a hand-made invoice credited in full %s never makes him read as paid: he still owes his own bill and can be billed again", async (_name, happens) => {
      const made = await billedEarly();
      const { sam, chargeId } = made;
      await happens(made);
      for (const _again of [1, 2]) {
        expect(await check(sam)).toEqual({ status: "NOT_INVOICED" });
        expect(await rowOf(sam)).toMatchObject({ status: "NOT_INVOICED", xeroInvoiceId: null });
        // What the booking lockout looks his season up by.
        expect(await db.memberSubscription.count({ where: paidSeasonRowWhere(sam.id, SEASON) })).toBe(0);
        expect([await balance(sam.id), await live(chargeId), await censusOf([chargeId])]).toEqual([11_500, 11_500, stands(11_500)]);
      }
      const { chargeIds } = await bill([sam]);
      expect(chargeIds).toHaveLength(1);
      expect([await balance(sam.id), await live(chargeId), await live(chargeIds[0]!)]).toEqual([11_500, 0, 11_500]);
    });

    it("one credited in full still reads as it always did when the only voided bill is another member's, or was billed in the app only", async () => {
      const [sam, ann] = [await payingMember(), await payingMember()];
      await voidedFamilyBill([ann]);
      const { chargeId } = await voidedFamilyBill([sam]);
      const hand = await byHand(sam.contact, 300);
      creditInFull(sam, hand);
      await db.membershipSubscriptionCharge.update({ where: { id: chargeId }, data: { appOnly: true, xeroInvoiceId: null, xeroInvoiceNumber: null } });
      expect(await check(sam)).toMatchObject({ status: "PAID", xeroInvoiceId: hand });
      await db.membershipSubscriptionCharge.update({ where: { id: chargeId }, data: { appOnly: false } });
      expect(await check(sam)).toEqual({ status: "NOT_INVOICED" });
    });

    it("a $300 raised by hand and paid in cash still makes him read as paid, and clears the $115", async () => {
      const { sam, own, chargeId } = await billedEarly();
      await voidIt(own);
      const hand = await byHand(sam.contact, 300);
      fake.payInvoice("pays", hand, 30_000);
      await webhook(hand);
      expect(await check(sam)).toMatchObject({ status: "PAID", xeroInvoiceId: hand });
      expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([0, QUIET]);
    });

    describe("where the club's fee has its own code and account, which nothing else calls a subscription", () => {
      const OWN_CODES = { xeroAccountCode: "205", xeroItemCode: "FULL" };
      /** As an officer raises it again by hand, with the fee's own code. */
      const byCode = (sam: Member) => byHand(sam.contact, 115, { reference: "Adult 2026", accountCode: "205", itemCode: "FULL" });
      const feeCodes = (codes: { xeroAccountCode: string | null; xeroItemCode: string | null }) => db.membershipAnnualFeeComponent.updateMany({ where: { membershipAnnualFeeId: FEE }, data: codes });
      beforeEach(async () => {
        await db.membershipLockoutSettings.update({ where: { id: "default" }, data: { useFeeScheduleItemCodes: true } });
        await feeCodes(OWN_CODES);
      });
      afterEach(async () => {
        await db.membershipLockoutSettings.update({ where: { id: "default" }, data: { useFeeScheduleItemCodes: false } });
        await feeCodes({ xeroAccountCode: null, xeroItemCode: null });
      });
      /** Xero lists the contact's invoices the other way round. */
      function listNewestFirst() {
        const { getInvoices } = transport.xero.accountingApi;
        transport.xero.accountingApi.getInvoices = (async (...args: Parameters<typeof getInvoices>) => {
          const listed = await getInvoices(...args);
          return { ...listed, body: { ...listed.body, invoices: [...listed.body.invoices ?? []].reverse() } };
        }) as typeof getInvoices;
      }

      const DATES = [["before", "2026-03-20"], ["in", "2026-06-20"], ["after", "2027-04-10"]] as const;
      it.each(DATES.flatMap(([when, date]) => (["PAID", "UNPAID"] as const).flatMap((status) => (["oldest", "newest"] as const).map((first) => ({ when, date, status, first })))))(
        "his bill voided and dated $when the season, and one for the same sum on the usual account credited in full: the one raised again with the fee's code is his: $status, $first listed first", async ({ date, status, first }) => {
          const { sam, own, chargeId } = await billedEarly(date);
          if (first === "newest") listNewestFirst();
          await voidIt(own);
          const wrong = await byHand(sam.contact, 115);
          await webhook(wrong);
          creditInFull(sam, wrong, 11_500);
          await webhook(wrong);
          const again = await byCode(sam);
          if (status === "PAID") fake.payInvoice("pays", again, 11_500);
          await webhook(again);
          for (const _again of [1, 2]) {
            expect(await check(sam)).toMatchObject({ status, xeroInvoiceId: again });
            expect(await rowOf(sam)).toMatchObject({ status, xeroInvoiceId: again });
            expect(await db.memberSubscription.count({ where: paidSeasonRowWhere(sam.id, SEASON) })).toBe(status === "PAID" ? 1 : 0);
          }
          // A stated limit: an invoice known only by a fee code marks him paid, and is not proof enough to clear the voided $115, which the census reports.
          expect([await balance(sam.id), await live(chargeId), await censusOf([chargeId])]).toEqual([11_500, 11_500,
            status === "PAID" ? { faults: [["PAID_WITHOUT_PROOF", 11_500]], information: [] } : stands(11_500)]);
          // Nothing else is raised for him.
          expect((await bill([sam])).chargeIds).toEqual([]);
        });

      it.each(DATES)("beside a voided bill on the usual account, dated %s the season, a paid hut fee that shares the code is still not his, from the check that finds the void on", async (_when, date) => {
        await feeCodes({ xeroAccountCode: "203", xeroItemCode: "FULL" });
        const { sam, own, chargeId } = await billedEarly(date);
        creditInFull(sam, await byHand(sam.contact, 300));
        fake.payInvoice("pays", await byHand(sam.contact, 50, { reference: "Hut fee", accountCode: "210", itemCode: "FULL" }), 5_000);
        fake.voidInvoice(own);
        for (const _again of [1, 2, 3]) {
          expect(await check(sam)).toEqual({ status: "NOT_INVOICED" });
          expect([await rowOf(sam), await balance(sam.id), await live(chargeId)]).toEqual([expect.objectContaining({ status: "NOT_INVOICED", xeroInvoiceId: null }), 11_500, 11_500]);
        }
      });
    });
  });

  // ALP-1462 (`INV-MONEY-064`): found by the money review of ALP-1445, on PostgreSQL.
  describe("an invoice the app did not count, where the fee has its own code and Item code matching is left off", () => {
    const feeCodes = (codes: { xeroAccountCode: string | null; xeroItemCode: string | null }) => db.membershipAnnualFeeComponent.updateMany({ where: { membershipAnnualFeeId: FEE }, data: codes });
    beforeEach(() => feeCodes({ xeroAccountCode: "205", xeroItemCode: "FULL" }));
    afterEach(() => feeCodes({ xeroAccountCode: null, xeroItemCode: null }));

    const previewOf = (...members: Member[]) => billing.buildSubscriptionBillingPreview({ seasonYear: SEASON, decisionDate: DECISION, memberIds: members.map(({ id }) => id), yearEndMonth: 3, xeroInvoicingOff: false });
    const warningsFor = (sam: Member, preview: Awaited<ReturnType<typeof previewOf>>) => billingExceptionsFor(preview, (id) => id === sam.id);
    const listOf = async (sam: Member) => (await db.memberSubscription.findUniqueOrThrow({ where: { memberId_seasonYear: { memberId: sam.id, seasonYear: SEASON } }, select: { uncountedXeroInvoices: true } })).uncountedXeroInvoices;
    /** Raised by hand with only the fee's own account and code, and paid. */
    async function paidThird(sam: Member) {
      const id = await byHand(sam.contact, 115, { reference: "Adult 2026", accountCode: "205", itemCode: "FULL" });
      fake.payInvoice(`pays:${id}`, id, 11_500);
      // The fake numbers an invoice by its id.
      return { id, stored: [{ id, number: id, totalCents: 11_500, partCredited: false, paid: true }] };
    }
    /** His $115 from the app voided, a $115 on the usual account credited in full, and a third one paid, all found by one check. */
    async function paidTwice() {
      const { sam, raise } = await billedSam();
      const { own } = await raise();
      creditInFull(sam, await byHand(sam.contact, 115), 11_500);
      const third = await paidThird(sam);
      fake.voidInvoice(own);
      expect(await check(sam)).toEqual({ status: "NOT_INVOICED" });
      return { sam, third };
    }
    async function pointsItOutAndStillBills(sam: Member, third: Awaited<ReturnType<typeof paidThird>>) {
      expect(await listOf(sam)).toEqual(third.stored);
      const asked = (["getInvoices", "getInvoice"] as const).map((method) => vi.spyOn(transport.xero.accountingApi, method));
      const preview = await previewOf(sam);
      expect(asked.map((spy) => spy.mock.calls.length)).toEqual([0, 0]);
      expect(preview.entries.map((entry) => entry.chargedAmountCents)).toEqual([11_500]);
      const warnings = warningsFor(sam, preview);
      expect(warnings.map(({ code }) => code)).toEqual(["UNCOUNTED_XERO_INVOICE"]);
      expect(warnings[0]!.message).toContain(`did not count as a subscription: ${third.id} for $115.00, paid. Look at it in Xero before you confirm.`);
      expect(preview.uncheckedForOtherInvoices).toBe(0);
      const { chargeIds } = await bill([sam]);
      expect(chargeIds).toHaveLength(1);
      expect(await live(chargeIds[0]!)).toBe(11_500);
      expect(await db.membershipBillingException.count({ where: { memberId: sam.id } })).toBe(0);
    }

    it("a third $115 paid on the fee's own code is pointed out, and confirming still bills", async () => {
      const { sam, third } = await paidTwice();
      await pointsItOutAndStillBills(sam, third);
    });

    it("so is one with no voided or credited invoice beside it, for a member with no season row", async () => {
      const sam = await payingMember();
      const third = await paidThird(sam);
      expect((await previewOf(sam)).uncheckedForOtherInvoices).toBe(1);
      await check(sam);
      await pointsItOutAndStillBills(sam, third);
    });

    it("billed on an old not-required row, he is named as one who could not be checked, and the repair count stays at nothing", async () => {
      const sam = await payingMember();
      await paidThird(sam);
      await db.memberSubscription.create({ data: { memberId: sam.id, seasonYear: SEASON, status: "NOT_REQUIRED" } });
      const preview = await previewOf(sam);
      expect(preview.entries.map((entry) => entry.chargedAmountCents)).toEqual([11_500]);
      expect([preview.uncheckedForOtherInvoices, preview.couldNotCheckForOtherInvoices.map(({ memberId }) => memberId)]).toEqual([0, [sam.id]]);
    });

    /** A $115 bill raised by hand, and the third one paid: no season row, and nobody has checked him. */
    async function handBilled() {
      const sam = await payingMember();
      return { sam, billed: await byHand(sam.contact, 115), third: await paidThird(sam) };
    }
    const repair = async () => { await clearCursor(); await sync.refreshAllMembershipStatuses(SEASON, { includeBackfillCandidates: true, yearEndMonth: 3 }); };
    const lookedAt = async (sam: Member) => {
      const preview = await previewOf(sam);
      expect(preview.entries.map((entry) => entry.chargedAmountCents)).toEqual([11_500]);
      return [preview.uncheckedForOtherInvoices, preview.couldNotCheckForOtherInvoices.map(({ memberId }) => memberId)];
    };
    const rows = (sam: Member) => db.memberSubscription.count({ where: { memberId: sam.id } });

    it("with a voided bill and no season row, he is counted until Repair has run, then named and not counted, and still has no row", async () => {
      const { sam, billed } = await handBilled();
      fake.voidInvoice(billed);
      expect(await lookedAt(sam)).toEqual([1, []]);
      for (let run = 1; run <= 2; run += 1) {
        await repair();
        expect([await lookedAt(sam), await rows(sam)]).toEqual([[0, [sam.id]], 0]);
      }
      // On another Xero contact since, nobody has checked that one yet.
      const moved = fake.createContact(`${sam.id}-moved`, `${sam.id}-moved`).contactID;
      await db.member.update({ where: { id: sam.id }, data: { xeroContactId: moved } });
      expect(await lookedAt(sam)).toEqual([1, []]);
    });

    it("named so, the paid invoice moved to the usual account is found by Incremental Sync, and he is not billed again", async () => {
      const { sam, billed, third } = await handBilled();
      fake.voidInvoice(billed);
      await check(sam);
      expect(await lookedAt(sam)).toEqual([0, [sam.id]]);
      // Moved in Xero: every later list shows its line on the usual account.
      const { getInvoices } = transport.xero.accountingApi;
      transport.xero.accountingApi.getInvoices = (async (...args: Parameters<typeof getInvoices>) => {
        const listed = await getInvoices(...args);
        for (const invoice of listed.body.invoices ?? []) if (invoice.invoiceID === third.id) invoice.lineItems![0]!.accountCode = "203";
        return listed;
      }) as typeof getInvoices;
      await clearCursor();
      await refresh();
      expect(await rowOf(sam)).toMatchObject({ status: "PAID", xeroInvoiceId: third.id });
      const preview = await previewOf(sam);
      expect([preview.entries, preview.uncheckedForOtherInvoices, preview.couldNotCheckForOtherInvoices]).toEqual([[], 0, []]);
    });

    it("marked paid, he is not offered, and an unmark brings the warning back", async () => {
      const { sam } = await paidTwice();
      const { id } = await rowOf(sam);
      await mark(id, "paid");
      const paid = await previewOf(sam);
      expect([paid.entries, warningsFor(sam, paid), paid.uncheckedForOtherInvoices]).toEqual([[], [], 0]);
      await mark(id, "unpaid");
      expect(warningsFor(sam, await previewOf(sam)).map(({ code }) => code)).toEqual(["UNCOUNTED_XERO_INVOICE"]);
    });

    it("voided in Xero, the next check clears it", async () => {
      const { sam, third } = await paidTwice();
      (fake as unknown as { invoices: Map<string, { status: string }> }).invoices.get(third.id)!.status = "VOIDED";
      await check(sam);
      expect([await listOf(sam), warningsFor(sam, await previewOf(sam))]).toEqual([[], []]);
    });

    it("counted, the column empties", async () => {
      const { sam } = await paidTwice();
      const counted = await byHand(sam.contact, 115);
      await check(sam);
      expect([(await rowOf(sam)).xeroInvoiceId, await listOf(sam)]).toEqual([counted, null]);
    });

    it("a mark landing mid-check is kept", async () => {
      const { sam, third } = await paidTwice();
      const { id } = await rowOf(sam);
      const { getInvoices } = transport.xero.accountingApi;
      transport.xero.accountingApi.getInvoices = (async (...args: Parameters<typeof getInvoices>) => {
        const listed = await getInvoices(...args);
        await mark(id, "paid");
        return { ...listed, body: { ...listed.body, invoices: [] } };
      }) as typeof getInvoices;
      expect(await check(sam)).toMatchObject({ status: "PAID" });
      expect([(await rowOf(sam)).status, await listOf(sam)]).toEqual(["PAID", third.stored]);
    });
  });

  it("2: Ann's app invoice on Sam's contact, its id lost with Xero's reply, neither clears his $115 nor is taken for his own", async () => {
    const { sam, raise } = await billedSam();
    const { chargeId, own } = await raise();
    await voidIt(own);
    const ann = await payingMember(FAMILY_TYPE);
    await family(sam, ann);
    const { chargeIds: [annsCharge] } = await bill([ann]);
    transport.failAfterApply("createInvoices", { transportError: "ECONNRESET" });
    await runWorker();
    expect(await db.membershipSubscriptionCharge.findUniqueOrThrow({ where: { id: annsCharge! } })).toMatchObject({ recipientMemberId: sam.id, xeroInvoiceId: null });
    const anns = fake.snapshot().invoices.find(({ contactID, invoiceID }) => contactID === sam.contact && invoiceID !== own)!.invoiceID;
    await webhook(anns);
    expect([await live(chargeId), await censusOf([chargeId]), (await rowOf(sam)).xeroInvoiceId]).toEqual([11_500, stands(11_500), null]);
    // A link holds no reference, so one saved for him before is found out from the invoice Xero shows.
    await db.xeroObjectLink.create({ data: { localId: (await rowOf(sam)).id, localModel: "MemberSubscription", xeroObjectId: anns, xeroObjectType: "SUBSCRIPTION", role: "OTHER_SUBSCRIPTION_INVOICE" } });
    await seasonLook();
    expect([await live(chargeId), await censusOf([chargeId])]).toEqual([11_500, stands(11_500)]);
  });

  it("3: with a per-family fee, the task's own step clears the debt: Ann's invoice raised by hand on her contact", async () => {
    const [sam, ann] = [await payingMember(FAMILY_TYPE), await payingMember(FAMILY_TYPE)];
    await family(sam, ann);
    const { chargeIds } = await bill([sam, ann]);
    expect(chargeIds).toHaveLength(1);
    await runWorker();
    const { xeroInvoiceId } = await db.membershipSubscriptionCharge.findUniqueOrThrow({ where: { id: chargeIds[0]! } });
    await voidIt(xeroInvoiceId!);
    await webhook(await byHand(sam.contact, 150));
    await seasonLook();
    const [task] = await openTasks(chargeIds[0]!);
    // Subscription billing has nothing to offer: Sam's live invoice holds the whole family.
    expect((await bill([sam, ann])).chargeIds).toEqual([]);
    expect(task!.lastErrorMessage).toContain("raise an invoice in Xero on that member's own Xero contact");
    await webhook(await byHand(ann.contact, 150));
    expect([await balance(sam.id), await censusOf(chargeIds)]).toEqual([0, QUIET]);
    expect(await openTasks(chargeIds[0]!)).toEqual([]);
  });

  it("3: with a per-member fee, billing the one left out in Subscription billing replaces the whole debt and closes the task", async () => {
    const [sam, ann] = [await payingMember(), await payingMember()];
    const { chargeId } = await voidedFamilyBill([sam, ann]);
    await webhook(await byHand(sam.contact, 300));
    await seasonLook();
    expect((await openTasks(chargeId))[0]!.lastErrorMessage).toContain("bill them in Subscription billing");
    const { chargeIds } = await bill([sam, ann]);
    expect(chargeIds).toHaveLength(1);
    expect([await live(chargeId), await balance(sam.id), await balance(ann.id), await censusOf([chargeId, ...chargeIds])]).toEqual([0, 0, 11_500, QUIET]);
    expect(await openTasks(chargeId)).toEqual([]);
  });

  it("4: one refresh that links both $150 invoices clears the family's $300 and leaves no task", async () => {
    const [sam, ann] = [await payingMember(), await payingMember()];
    const { chargeId } = await voidedFamilyBill([sam, ann]);
    for (const { contact } of [sam, ann]) await byHand(contact, 150);
    await clearCursor();
    await refresh();
    expect([await balance(sam.id), await censusOf([chargeId]), await openTasks(chargeId)]).toEqual([0, QUIET, []]);
  });

  it("4: the app closes its task when the debt clears and opens it again if it returns, but never touches one an officer resolved", async () => {
    const [sam, ann] = [await payingMember(), await payingMember()];
    const { chargeId } = await voidedFamilyBill([sam, ann]);
    await webhook(await byHand(sam.contact, 150));
    // Told by the season's look, not by the event.
    expect(await tasks(chargeId)).toEqual([]);
    await seasonLook();
    expect(await openTasks(chargeId)).toHaveLength(1);
    const anns = await byHand(ann.contact, 150);
    await webhook(anns);
    expect(await tasks(chargeId)).toEqual([expect.objectContaining({ manuallyResolvedAt: expect.any(Date), manuallyResolvedById: null })]);
    await voidIt(anns);
    await seasonLook();
    expect([(await tasks(chargeId)).length, (await openTasks(chargeId)).length]).toEqual([1, 1]);
    const answered = { manuallyResolvedAt: new Date("2026-07-01T00:00:00.000Z"), manuallyResolvedById: officer, manuallyResolvedReason: "Left as it is" };
    await db.xeroSyncOperation.updateMany({ where: { localId: chargeId, entityType: "REVIEW" }, data: answered });
    await webhook(await byHand(ann.contact, 150));
    await seasonLook();
    expect([await balance(sam.id), await tasks(chargeId)]).toEqual([0, [expect.objectContaining(answered)]]);
  });

  it("5: the refresh that releases the void finds the $300 raised before it, with no webhook", async () => {
    const { sam, raise } = await billedSam();
    const { chargeId, own } = await raise();
    const hand = await byHand(sam.contact, 300);
    await clearCursor();
    await refresh();
    expect((await rowOf(sam)).xeroInvoiceId).toBe(own);
    fake.voidInvoice(own);
    await refresh();
    expect(await rowOf(sam)).toMatchObject({ status: "UNPAID", xeroInvoiceId: hand });
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([0, QUIET]);
    expect((await bill([sam])).chargeIds).toEqual([]);
  });

  // Its second review, by its own numbers.
  it("second review 1: while Xero will not list his invoices the void is not released, so no second bill is raised beside the live $300", async () => {
    const { sam, raise } = await billedSam();
    const { chargeId, own } = await raise();
    await check(sam);
    // Raised by hand and never seen by the app.
    const hand = await byHand(sam.contact, 300);
    fake.voidInvoice(own);
    const listing = vi.spyOn(transport.xero.accountingApi, "getInvoices").mockRejectedValueOnce(new Error("Xero is down"));
    await expect(webhook(own)).rejects.toThrow("Xero is down");
    listing.mockRestore();
    expect((await rowOf(sam)).xeroInvoiceId).toBe(own);
    expect((await bill([sam])).chargeIds).toEqual([]);
    // The retry sees both, and settles all of it.
    await webhook(own);
    expect(await rowOf(sam)).toMatchObject({ status: "UNPAID", xeroInvoiceId: hand });
    expect((await bill([sam])).chargeIds).toEqual([]);
    expect([await balance(sam.id), await censusOf([chargeId])]).toEqual([0, QUIET]);
  });

  /** Ann's own $300, raised by the app and sent to Sam's contact as the family's billing member. */
  async function annsAppInvoiceOnSams() {
    const [sam, ann] = [await payingMember(), await payingMember(FAMILY_TYPE)];
    await family(sam, ann);
    const { chargeIds: [annsCharge] } = await bill([ann]);
    await runWorker();
    return { sam, anns: (await db.membershipSubscriptionCharge.findUniqueOrThrow({ where: { id: annsCharge! } })).xeroInvoiceId! };
  }

  it("second review 2: with no void, a hand-made invoice credited in full does not make Sam read as paid beside Ann's live one on his contact", async () => {
    const { sam, anns } = await annsAppInvoiceOnSams();
    creditInFull(sam, await byHand(sam.contact, 300));
    expect(await check(sam)).toMatchObject({ status: "UNPAID", xeroInvoiceId: anns });
    expect(await rowOf(sam)).toMatchObject({ status: "UNPAID", xeroInvoiceId: anns });
  });

  it("second review 3: a row on Ann's app invoice moves to Sam's own once one is raised by hand", async () => {
    const { sam, anns } = await annsAppInvoiceOnSams();
    await check(sam);
    expect((await rowOf(sam)).xeroInvoiceId).toBe(anns);
    const own = await byHand(sam.contact, 115);
    await check(sam);
    expect(await rowOf(sam)).toMatchObject({ status: "UNPAID", xeroInvoiceId: own });
  });

  it("second review 6: the task closes when Ann is marked paid by hand, leaves, or Sam's cover goes, and opens again when it is needed", async () => {
    const [sam, ann] = [await payingMember(), await payingMember()];
    const { chargeId } = await voidedFamilyBill([sam, ann]);
    const annsRow = (await rowOf(ann)).id;
    const first = await byHand(sam.contact, 300);
    await webhook(first);
    const look = async () => { await seasonLook(); return (await openTasks(chargeId)).length; };
    expect(await look()).toBe(1);
    await mark(annsRow, "paid");
    expect(await look()).toBe(0);
    expect((await tasks(chargeId))[0]).toMatchObject({ manuallyResolvedById: null, manuallyResolvedReason: expect.stringContaining("The app closed this task itself") });
    await mark(annsRow, "unpaid");
    expect(await look()).toBe(1);
    await db.member.update({ where: { id: ann.id }, data: { cancelledAt: new Date() } });
    expect(await look()).toBe(0);
    await db.member.update({ where: { id: ann.id }, data: { cancelledAt: null } });
    expect(await look()).toBe(1);
    await voidIt(first);
    expect(await look()).toBe(0);
    await webhook(await byHand(sam.contact, 300));
    expect(await look()).toBe(1);
    // One task throughout, and the bill is owed in full throughout.
    expect([(await tasks(chargeId)).length, await live(chargeId)]).toEqual([1, 30_000]);
  });

  it.each([["raised after the void", false], ["held beside the $115 before it", true]] as const)(
    "second review 10: the $300 moved to Ann's contact with no Xero event, %s: the guide's steps let Sam be billed again", async (_name, both) => {
      const { sam, chargeId, hand } = both ? await clearedSam().then((sams) => ({ ...sams, hand: sams.family })) : await (async () => {
        const { sam, raise } = await billedSam();
        const { chargeId, own } = await raise();
        await voidIt(own);
        const hand = await byHand(sam.contact, 300);
        await webhook(hand);
        return { sam, chargeId, hand };
      })();
      const ann = await payingMember();
      (fake as unknown as { invoices: Map<string, { contactID: string }> }).invoices.get(hand)!.contactID = ann.contact;
      await seasonLook();
      // The debt is back, but his row still names it, so he is held as invoiced.
      expect([await balance(sam.id), (await rowOf(sam)).xeroInvoiceId, (await bill([sam])).chargeIds]).toEqual([11_500, hand, []]);
      // Xero Sync, Targeted force sync, Membership status.
      await check(sam);
      expect((await rowOf(sam)).xeroInvoiceId).toBeNull();
      // Where the app had kept it as a second invoice, that hold is an officer's to lift.
      expect(await other.excludeOtherSubscriptionInvoice({ memberId: sam.id, seasonYear: SEASON, invoiceId: hand }, officer)).toBe(both);
      const { chargeIds } = await bill([sam]);
      expect(chargeIds).toHaveLength(1);
      expect([await balance(sam.id), await live(chargeId)]).toEqual([11_500, 0]);
    });

  it("6: 63 covered voided bills are read once a day within Xero's 60 calls a minute, and one that never answers is asked a few times, alone", async () => {
    const invoices: string[] = [];
    for (let n = 0; n < 63; n += 1) {
      const member = await payingMember();
      const { rowIds } = await voidedFamilyBill([member], 11_500);
      invoices.push(await byHand(member.contact, 300));
      await db.xeroObjectLink.create({ data: { localId: rowIds[0]!, localModel: "MemberSubscription", xeroObjectId: invoices[n]!, xeroObjectType: "SUBSCRIPTION", role: "OTHER_SUBSCRIPTION_INVOICE" } });
    }
    // Cleared already, as they are on any ordinary day.
    await seasonLook();
    const real = transport.xero.accountingApi.getInvoice;
    let sent: { id: string; at: number }[] = [];
    let silent: string | null = null;
    let refused = 0;
    transport.xero.accountingApi.getInvoice = (async (...args: Parameters<typeof real>) => {
      const id = args[1]!;
      if (sent.filter(({ at }) => at > paused.ms - 60_000).length >= 60) {
        refused += 1;
        throw JSON.stringify({ response: { statusCode: 429, headers: { "x-rate-limit-problem": "minute", "retry-after": "0" }, body: {} }, body: {} });
      }
      if (invoices.includes(id)) sent.push({ id, at: paused.ms });
      if (id === silent) throw new Error("no answer");
      return real(...args);
    }) as typeof real;
    const nobodyChanged = vi.spyOn(transport.xero.accountingApi, "getInvoices").mockResolvedValue({ body: { invoices: [] } } as never);
    try {
      await clearCursor();
      await refresh();
      await refresh();
      expect([sent.length, new Set(sent.map(({ id }) => id)).size, refused]).toEqual([63, 63, 0]);
      // The next day, one of them never answers.
      silent = invoices[7]!;
      sent = [];
      paused.ms += 60_000;
      await db.xeroSyncCursor.update({ where: { resourceType_scope: CURSOR }, data: { metadata: { voidedBillsSettledOn: "2026-06-30" } } });
      for (let refreshes = 0; refreshes < 8; refreshes += 1) await refresh();
      expect(sent.filter(({ id }) => id !== silent)).toHaveLength(62);
      expect(sent.filter(({ id }) => id === silent).length).toBeGreaterThan(1);
      expect(sent.filter(({ id }) => id === silent).length).toBeLessThanOrEqual(4);
    } finally {
      transport.xero.accountingApi.getInvoice = real;
      nobodyChanged.mockRestore();
    }
  }, 120_000);

  it("9: an invoice on Sam's row that is really Ann's, moved to her contact in Xero, stops covering him", async () => {
    const { sam, raise } = await billedSam();
    const { chargeId, own } = await raise();
    await voidIt(own);
    const hand = await byHand(sam.contact, 300);
    await webhook(hand);
    expect([await balance(sam.id), (await rowOf(sam)).xeroInvoiceId]).toEqual([0, hand]);
    const ann = await payingMember();
    (fake as unknown as { invoices: Map<string, { contactID: string }> }).invoices.get(hand)!.contactID = ann.contact;
    await webhook(hand);
    expect([await balance(sam.id), await censusOf([chargeId]), (await rowOf(sam)).xeroInvoiceId]).toEqual([11_500, stands(11_500), null]);
  });

  // Its third review, by its own numbers.
  describe("third review 1: the release and the link are one step, so Sam is never free to bill beside the live $300", () => {
    /** The $115 is the row's, the $300 raised by hand is unseen, and Xero has the $115 voided. */
    async function voidedUnseen() {
      const { sam, raise } = await billedSam();
      const { chargeId, own } = await raise();
      await check(sam);
      const hand = await byHand(sam.contact, 300);
      fake.voidInvoice(own);
      return { sam, chargeId, own, hand };
    }
    /** Whatever was queued is sent. Then: what he owes, his invoices still live in Xero, his charges, and the census. */
    async function ends({ sam, chargeId }: { sam: Member; chargeId: string }) {
      await runWorker();
      const charges = await db.membershipSubscriptionCharge.findMany({ where: { recipientMemberId: sam.id }, select: { id: true, status: true } });
      return {
        owed: await balance(sam.id), charges, census: await censusOf([chargeId]), row: (await rowOf(sam)).xeroInvoiceId,
        live: fake.snapshot().invoices.filter(({ contactID, status }) => contactID === sam.contact && status !== "VOIDED").map(({ invoiceID }) => invoiceID),
      };
    }
    const oneLiveBill = ({ chargeId, hand }: { chargeId: string; hand: string }) => ({ owed: 0, charges: [{ id: chargeId, status: "VOIDED" }], census: QUIET, row: hand, live: [hand] });
    /** Runs once, while the check asks Xero for the $300's public link. */
    const whileXeroIsAsked = (run: () => Promise<void>) => {
      const asked = vi.fn(async () => ({ body: { onlineInvoices: [] } })).mockImplementationOnce(async () => { await run(); return { body: { onlineInvoices: [] } }; });
      transport.xero.accountingApi.getOnlineInvoice = asked as never;
      return asked;
    };

    it("an officer who previews and confirms while the check is still asking Xero bills nobody", async () => {
      const sams = await voidedUnseen();
      let confirmed: string[] | undefined;
      const asked = whileXeroIsAsked(async () => { confirmed = (await bill([sams.sam])).chargeIds; });
      await webhook(sams.own);
      expect(asked).toHaveBeenCalled();
      expect(confirmed).toEqual([]);
      expect(await ends(sams)).toEqual(oneLiveBill(sams));
    });

    it("when the link cannot be saved the void still holds the season, and the retry settles it", async () => {
      const sams = await voidedUnseen();
      // The link's own write fails, inside whichever transaction makes it. Everything else is PostgreSQL's.
      const begin = db.$transaction.bind(db) as (run: (tx: object) => Promise<unknown>, options?: object) => Promise<unknown>;
      const linkFails = vi.spyOn(db, "$transaction").mockImplementation(((run: (tx: object) => Promise<unknown>, options?: object) => begin((tx) => run(new Proxy(tx, {
        get: (target, name) => {
          const own = Reflect.get(target, name);
          return name === "memberSubscription" ? new Proxy(own, { get: (rows, method) => (method === "upsert" ? async () => { throw new Error("the link failed"); } : Reflect.get(rows, method)) }) : own;
        },
      })), options)) as never);
      await expect(webhook(sams.own)).rejects.toThrow("the link failed");
      linkFails.mockRestore();
      expect((await rowOf(sams.sam)).xeroInvoiceId).toBe(sams.own);
      expect(await db.membershipSubscriptionCharge.findUniqueOrThrow({ where: { id: sams.chargeId }, select: { status: true, coverage: { select: { releasedAt: true } } } }))
        .toEqual({ status: "INVOICE_CREATED", coverage: [{ releasedAt: null }] });
      expect([(await bill([sams.sam])).chargeIds, await balance(sams.sam.id)]).toEqual([[], 11_500]);
      await webhook(sams.own);
      expect(await ends(sams)).toEqual(oneLiveBill(sams));
    });

    it("a confirm that runs while the check's transaction is open bills nobody", async () => {
      const sams = await voidedUnseen();
      const { id } = await rowOf(sams.sam);
      let checking: Promise<unknown> | undefined;
      await db.$transaction(async (tx) => {
        // The last thing the release writes: it waits here with the season freed and nothing committed.
        const held = await tx.$queryRaw<unknown[]>`SELECT 1 FROM "XeroObjectLink" WHERE "localId" = ${id} AND "xeroObjectId" = ${sams.own} FOR UPDATE`;
        expect(held.length).toBeGreaterThan(0);
        checking = webhook(sams.own);
        await untilBlockedBy(db, [await backendPid(tx)]);
        expect((await bill([sams.sam])).chargeIds).toEqual([]);
      }, { timeout: 20_000 });
      await checking;
      expect((await bill([sams.sam])).chargeIds).toEqual([]);
      expect(await ends(sams)).toEqual(oneLiveBill(sams));
    });

    it("a confirm already under way when the check lands bills the other member, and not him", async () => {
      const sams = await voidedUnseen();
      const bob = await payingMember();
      let confirming: ReturnType<typeof bill> | undefined;
      await db.$transaction(async (tx) => {
        // Bob's season row, unsaved: the confirm has rebuilt its preview and waits here to bill him.
        await tx.memberSubscription.create({ data: { memberId: bob.id, seasonYear: SEASON, status: "NOT_INVOICED" } });
        confirming = bill([sams.sam, bob]);
        await untilBlockedBy(db, [await backendPid(tx)]);
        await webhook(sams.own);
        expect((await rowOf(sams.sam)).xeroInvoiceId).toBe(sams.hand);
      }, { timeout: 20_000 });
      const { chargeIds } = await confirming!;
      expect(chargeIds).toEqual([await newestCharge(bob)]);
      expect([await ends(sams), await balance(bob.id)]).toEqual([oneLiveBill(sams), 11_500]);
    });
  });

  it("third review 2: an open task says how many are left once one of them is covered, and is not raised again", async () => {
    const [sam, ann, bob] = [await payingMember(), await payingMember(), await payingMember()];
    const { chargeId } = await voidedFamilyBill([sam, ann, bob]);
    await webhook(await byHand(sam.contact, 100));
    await seasonLook();
    const raised = await db.xeroSyncOperation.findFirstOrThrow({ where: { localId: chargeId, entityType: "REVIEW" } });
    expect(raised.lastErrorMessage).toContain("found none for 2 members who are");
    await webhook(await byHand(ann.contact, 100));
    await seasonLook();
    expect(await db.xeroSyncOperation.findMany({ where: { localId: chargeId, entityType: "REVIEW" } }))
      .toEqual([{ ...raised, updatedAt: expect.any(Date), lastErrorMessage: expect.stringContaining("found none for 1 member who is") }]);
    expect(await live(chargeId)).toBe(30_000);
  });

  it.each([["the row names it", false], ["it is also held as a second invoice", true]] as const)(
    "third review 3: for a past season, replaying a stored event of the moved invoice frees the row, where %s", async (_name, both) => {
      const past = SEASON - 1;
      const [sam, ann] = [await payingMember(), await payingMember()];
      const hand = await byHand(sam.contact, 300);
      const stored = (fake as unknown as { invoices: Map<string, { contactID: string; date: string }> }).invoices.get(hand)!;
      stored.date = "2025-06-20";
      const { id } = await db.memberSubscription.create({ data: { memberId: sam.id, seasonYear: past, status: "UNPAID", xeroInvoiceId: hand } });
      if (both) await db.xeroObjectLink.create({ data: { localId: id, localModel: "MemberSubscription", xeroObjectId: hand, xeroObjectType: "SUBSCRIPTION", role: "OTHER_SUBSCRIPTION_INVOICE" } });
      const rowNow = () => db.memberSubscription.findUniqueOrThrow({ where: { id }, select: { status: true, xeroInvoiceId: true } });
      stored.contactID = ann.contact;
      // The force sync looks at the current season only.
      await sync.checkMembershipStatus(sam.id, undefined, { forceRefreshOnlineInvoiceUrl: true });
      expect(await rowNow()).toEqual({ status: "UNPAID", xeroInvoiceId: hand });
      const key = `${PREFIX}event-${randomUUID()}`;
      const event = await db.xeroInboundEvent.create({ data: { correlationKey: key, eventCategory: "INVOICE", eventType: "CREATE", resourceId: hand, status: "PROCESSED", processedAt: new Date(), source: "webhook", payload: {} } });
      try {
        const { replayStoredXeroInboundEvent } = await import("@/lib/xero-inbound/event-processing");
        await replayStoredXeroInboundEvent(event.id);
        expect(await rowNow()).toEqual({ status: "NOT_INVOICED", xeroInvoiceId: null });
        expect(await other.excludeOtherSubscriptionInvoice({ memberId: sam.id, seasonYear: past, invoiceId: hand }, officer)).toBe(both);
        expect((await other.findOtherLiveInvoices(db, id)).size).toBe(0);
      } finally {
        await db.processedWebhookEvent.deleteMany({ where: { eventId: { contains: key } } });
        await db.xeroInboundEvent.deleteMany({ where: { id: event.id } });
      }
    });
});
