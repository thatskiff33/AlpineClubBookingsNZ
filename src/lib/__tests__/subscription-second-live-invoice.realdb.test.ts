/**
 * Real-PostgreSQL proof that a member's own new invoice never hides another
 * live one already on their season (ALP-1343, `INV-MONEY-059`).
 *
 * THE FAULT. An unpaid invoice for a whole family sits on a child's own Xero
 * contact. A billing run charges the child a part season. Before the invoice
 * worker raises that charge's invoice, a membership check links the family's
 * invoice to the child's season row. The worker then moved the row to the new
 * invoice and nothing showed the family's, so the next run billed the family a
 * second time.
 *
 * WHAT IS REAL. The billing preview and confirm, the membership check, the
 * outbox worker, the inbound invoice webhook and the database. Xero is the
 * stateful fake. Only the call asking Xero to email an invoice is replaced, so
 * a case can crash, refuse or lose the reply of one, and count the letters by
 * the idempotency key Xero would send once for.
 *
 * Ordinary Vitest runs skip the whole file. It needs the guarded, disposable
 * loopback PostgreSQL the race harness uses (#1881), owns its `race-1343-`
 * fixtures and restores the club singletons it changes.
 *
 * To run directly against a throwaway scratch database:
 *   RUN_CONCURRENCY_RACE_TESTS=1 \
 *   CONCURRENCY_RACE_DATABASE_URL=postgresql://user:pass@127.0.0.1:55442/concurrency_race_1881 \
 *   pnpm exec vitest run src/lib/__tests__/subscription-second-live-invoice.realdb.test.ts
 */
import type { MembershipFeeBillingBasis, MembershipLockoutSettings } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { XeroFake } from "@/test/providers/xero-fake";

import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, untilBlockedBy } from "./support/race-lock-waits";
import { gateStatements } from "./support/race-statement-gate";

// The usage meter writes shared daily counters; this suite leaves none behind.
vi.mock("@/lib/xero-api-usage", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-usage")),
  recordXeroApiUsage: async () => undefined,
}));

/** Where one send goes wrong; each fault happens once. */
type SendFault = "none" | "crash after the record" | "send refused" | "reply lost";
const mail = vi.hoisted(() => ({ keys: [] as string[], fault: "none" as string }));
vi.mock("@/lib/xero-invoice-email", async (importOriginal) => {
  const fails = (fault: SendFault) => {
    if (mail.fault !== fault) return;
    mail.fault = "none";
    throw new Error(fault);
  };
  return {
    ...((await importOriginal()) as typeof import("@/lib/xero-invoice-email")),
    resolveXeroInvoiceEmailPolicy: async () => {
      fails("crash after the record");
      return { kind: "allow", clearance: {} };
    },
    sendXeroInvoiceEmail: async ({ idempotencyKey }: { idempotencyKey: string }) => {
      fails("send refused");
      mail.keys.push(idempotencyKey);
      fails("reply lost");
      return { body: {} };
    },
  };
});

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-1343-";
const OFFICER = `${PREFIX}officer`;
/** Turned Youth on 15 June: owes a part season under "Age today". */
const TOM = `${PREFIX}tom`;
/** Tom's mother, on the family-billed type. */
const ANN = `${PREFIX}ann`;
/** A second record for Tom, on its own Xero contact. */
const DUPLICATE = `${PREFIX}duplicate`;
const FAMILY = `${PREFIX}family`;
const OFFICER_TYPE = `${PREFIX}type-officer`;
const TOMS_TYPE = `${PREFIX}type-tom`;
const FAMILY_TYPE = `${PREFIX}type-family`;
const TYPE_IDS = [OFFICER_TYPE, TOMS_TYPE, FAMILY_TYPE];
const SEASON_YEAR = 2026;
const YEAR_END_MONTH = 3;
const SEASON_START = new Date("2026-04-01T00:00:00.000Z");
const RUN_DATE = new Date("2026-07-01T00:00:00.000Z");
/** Before the season: an assignment made in it is the day its member joined. */
const ROLLED_FORWARD = new Date("2026-03-01T00:00:00.000Z");
const FAMILY_FEE_CENTS = 20_000;
const MAPPING_KEY = "subscriptionIncome";
const OTHER_ROLE = "OTHER_SUBSCRIPTION_INVOICE";
const owned = { startsWith: PREFIX };

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let billing: typeof import("@/lib/membership-subscription-billing");
let invoices: typeof import("@/lib/xero-subscription-invoices");
let outbox: typeof import("@/lib/xero-operation-outbox");
let sync: typeof import("@/lib/xero-membership-sync");
let other: typeof import("@/lib/subscription-other-live-invoice");
let inbound: typeof import("@/lib/xero-inbound/invoice");
let xeroOverride: typeof import("@/lib/xero-test-client-override");
let resetRateLimits: () => void;
let xeroTransport: (typeof import("@/test/providers/xero-transport"))["xeroTransport"];
let role: SuiteEnvironmentRoleDeclaration | undefined;

let createdMapping = false;
let priorXeroModule: { xeroIntegration: boolean } | null = null;
let priorLockoutSettings: MembershipLockoutSettings | null = null;
let youthFrom = 0;

(RUN ? describe : describe.skip)(
  "a member's own invoice and another live one on their season — real PostgreSQL (ALP-1343)",
  { timeout: 30_000 },
  () => {
    let fake: XeroFake;
    let transport: ReturnType<typeof xeroTransport>;
    let contactId: string;
    let gates: ReturnType<typeof gateStatements>;

    async function deleteFixtures() {
      const chargeIds = (await prisma.membershipSubscriptionCharge.findMany({ where: { recipientMemberId: owned }, select: { id: true } })).map(({ id }) => id);
      const rowIds = (await prisma.memberSubscription.findMany({ where: { memberId: owned }, select: { id: true } })).map(({ id }) => id);
      const localIds = [...chargeIds, ...rowIds, TOM, ANN, OFFICER];
      await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: localIds } } });
      await prisma.xeroObjectLink.deleteMany({ where: { OR: [{ localId: { in: localIds } }, { xeroObjectId: owned }] } });
      await prisma.xeroSandboxContactContainment.deleteMany({ where: { xeroContactId: owned } });
      await prisma.auditLog.deleteMany({
        where: { OR: [{ entityId: { in: [...localIds, FAMILY] } }, { memberId: owned }, { subjectMemberId: owned }, { targetId: owned }] },
      });
      await prisma.membershipSubscriptionChargeComponent.deleteMany({ where: { chargeId: { in: chargeIds } } });
      await prisma.membershipSubscriptionChargeCoverage.deleteMany({ where: { chargeId: { in: chargeIds } } });
      await prisma.membershipSubscriptionCharge.deleteMany({ where: { id: { in: chargeIds } } });
      await prisma.membershipBillingException.deleteMany({ where: { memberId: owned } });
      await prisma.memberSubscription.deleteMany({ where: { memberId: owned } });
      await prisma.seasonalMembershipAssignment.deleteMany({ where: { memberId: owned } });
      await prisma.membershipAnnualFeeComponent.deleteMany({ where: { membershipAnnualFee: { membershipTypeId: { in: TYPE_IDS } } } });
      await prisma.membershipAnnualFee.deleteMany({ where: { membershipTypeId: { in: TYPE_IDS } } });
      await prisma.membershipType.deleteMany({ where: { id: { in: TYPE_IDS } } });
      await prisma.familyGroup.deleteMany({ where: { id: FAMILY } });
      await prisma.member.deleteMany({ where: { id: owned } });
    }

    async function createType(id: string, subscriptionBehavior: "BASED_ON_AGE_TIER" | "REQUIRED" | "NOT_REQUIRED") {
      await prisma.membershipType.create({ data: { id, key: id, name: id, subscriptionBehavior } });
    }

    async function createFee(membershipTypeId: string, ageTier: "CHILD" | "YOUTH" | null, amountCents: number, billingBasis: MembershipFeeBillingBasis) {
      await prisma.membershipAnnualFee.create({
        data: {
          membershipTypeId, ageTier, amountCents, billingBasis, prorationRule: "NONE", effectiveFrom: SEASON_START,
          components: { create: [{ label: "Subscription", amountCents, prorate: billingBasis === "PER_MEMBER" }] },
        },
      });
    }

    async function createMember(id: string, ageTier: "ADULT" | "CHILD", membershipTypeId: string, dateOfBirth: Date | null = null) {
      await prisma.member.create({
        data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Second", lastName: id.replace(PREFIX, ""), ageTier, dateOfBirth },
      });
      await prisma.seasonalMembershipAssignment.create({ data: { memberId: id, seasonYear: SEASON_YEAR, membershipTypeId, createdAt: ROLLED_FORWARD } });
    }

    /**
     * Only a whole-club run bills a part season, and it bills every member in
     * the database, so refuse rather than bill another suite's leftovers.
     */
    async function previewClub() {
      const preview = await billing.buildSubscriptionBillingPreview({ seasonYear: SEASON_YEAR, decisionDate: RUN_DATE, yearEndMonth: YEAR_END_MONTH });
      const billed = preview.entries.flatMap(({ coveredMembers }) => coveredMembers.map(({ id }) => id));
      expect(billed.filter((id) => !id.startsWith(PREFIX)), "a foreign member would be billed by this suite's whole-club run").toEqual([]);
      return preview;
    }

    async function runBilling() {
      const preview = await previewClub();
      await billing.confirmSubscriptionBillingPreview({
        preview, expectedConfirmationToken: preview.confirmationToken, source: "ANNUAL_BATCH", confirmedByMemberId: OFFICER,
      });
    }

    /**
     * A run bills Tom his part season. Then his family becomes billable: Ann
     * joins it on the family-billed type. Tom's charge waits for the worker.
     */
    async function seedBilledTom({ childFee = false } = {}) {
      await createType(OFFICER_TYPE, "NOT_REQUIRED");
      await createMember(OFFICER, "ADULT", OFFICER_TYPE);
      await createType(TOMS_TYPE, "BASED_ON_AGE_TIER");
      await createFee(TOMS_TYPE, "YOUTH", 6_000, "PER_MEMBER");
      if (childFee) await createFee(TOMS_TYPE, "CHILD", 3_000, "PER_MEMBER");
      await createMember(TOM, "CHILD", TOMS_TYPE, new Date(`${2026 - youthFrom}-06-15T00:00:00.000Z`));
      await runBilling();
      contactId = fake.createContact("tom", TOM).contactID;
      await prisma.member.update({ where: { id: TOM }, data: { xeroContactId: contactId } });

      await createType(FAMILY_TYPE, "REQUIRED");
      await createFee(FAMILY_TYPE, null, FAMILY_FEE_CENTS, "PER_FAMILY");
      await createMember(ANN, "ADULT", FAMILY_TYPE);
      await prisma.familyGroup.create({ data: { id: FAMILY, name: "Race 1343 family" } });
      const { id: billingMembershipId } = await prisma.familyGroupMember.create({ data: { familyGroupId: FAMILY, memberId: ANN }, select: { id: true } });
      await prisma.familyGroupMember.create({ data: { familyGroupId: FAMILY, memberId: TOM } });
      await prisma.familyGroup.update({ where: { id: FAMILY }, data: { billingMembershipId } });
    }

    /** The family's own invoice, raised by hand in Xero on Tom's contact. */
    async function raiseFamilyInvoice(key = "family", sharedCodeOnly = false): Promise<string> {
      const { body } = await transport.xero.accountingApi.createInvoices(transport.tenantId, {
        invoices: [{
          type: "ACCREC", status: "AUTHORISED", contact: { contactID: contactId }, date: "2026-06-20", dueDate: "2026-07-20",
          reference: sharedCodeOnly ? "Annual fee" : "Family subscription", lineAmountTypes: "NoTax",
          lineItems: [{ quantity: 1, unitAmount: FAMILY_FEE_CENTS / 100, accountCode: sharedCodeOnly ? "301" : "203", itemCode: "SHARED", description: sharedCodeOnly ? "Fee" : "Family membership subscription" }],
        }],
      } as never, undefined, undefined, key);
      return body.invoices![0]!.invoiceID!;
    }

    const check = () => sync.checkMembershipStatus(TOM, SEASON_YEAR, { yearEndMonth: YEAR_END_MONTH });
    const runWorker = () => outbox.processQueuedXeroOutboxOperations({ limit: 50 });
    const exclude = (invoiceId: string) => other.excludeOtherSubscriptionInvoice({ memberId: TOM, invoiceId, seasonYear: SEASON_YEAR }, OFFICER);
    async function scheduledRefresh() {
      const cursors = { resourceType: "MEMBERSHIP_INVOICE_SYNC" };
      const before = await prisma.xeroSyncCursor.findMany({ where: cursors, select: { id: true } });
      try {
        await sync.refreshAllMembershipStatuses(SEASON_YEAR, { includeBackfillCandidates: false, yearEndMonth: YEAR_END_MONTH });
      } finally {
        await prisma.xeroSyncCursor.deleteMany({ where: { ...cursors, id: { notIn: before.map(({ id }) => id) } } });
      }
    }
    /** The webhook Xero sends when an invoice changes. */
    const webhook = (invoiceId: string) => inbound.reconcileXeroInvoice(invoiceId, CLUB_FORMAT_TEST, { yearEndMonth: YEAR_END_MONTH });

    const tomsRow = () => prisma.memberSubscription.findUniqueOrThrow({
      where: { memberId_seasonYear: { memberId: TOM, seasonYear: SEASON_YEAR } }, select: { id: true, status: true, xeroInvoiceId: true },
    });
    const tomsCharge = () => prisma.membershipSubscriptionCharge.findFirstOrThrow({
      where: { recipientMemberId: TOM }, select: { id: true, status: true, xeroInvoiceId: true, lastErrorCode: true },
    });
    const otherLinks = async () => prisma.xeroObjectLink.findMany({
      where: { localModel: "MemberSubscription", localId: (await tomsRow()).id, role: OTHER_ROLE }, select: { xeroObjectId: true, active: true },
    });
    const tasks = async () => prisma.xeroSyncOperation.findMany({
      where: { localModel: "MemberSubscription", localId: (await tomsRow()).id, entityType: "REVIEW" },
      select: { id: true, status: true, replayable: true, manuallyResolvedAt: true, lastErrorCode: true, lastErrorMessage: true },
    });
    /** What **Already invoiced** offers **Not a subscription for this season** beside, for Tom. */
    const offeredForExclusion = async () => (await previewClub()).alreadyInvoiced.find(({ memberId }) => memberId === TOM)?.otherInvoices ?? [];
    const familyCharges = () => prisma.membershipSubscriptionCharge.count({ where: { familyGroupId: FAMILY } });

    async function expectFamilyHeld(byInvoice: string, holderMemberId = TOM) {
      const held = (await previewClub()).alreadyInvoicedFamilies.filter(({ familyGroupId }) => familyGroupId === FAMILY);
      expect(held).toEqual([
        expect.objectContaining({ holderMemberId, xeroInvoiceNumber: byInvoice }),
      ]);
      await runBilling();
      expect(await familyCharges(), "the family is billed a second time").toBe(0);
    }
    async function expectFamilyBilled() {
      await runBilling();
      expect(await familyCharges()).toBe(1);
    }
    async function expectNothingRecorded() {
      expect(await otherLinks()).toEqual([]);
      expect(await tasks()).toEqual([]);
    }

    /** The fault's own order: billed, then linked by a check, then the worker. */
    async function secondInvoiceJourney(options?: { childFee?: boolean }) {
      await seedBilledTom(options);
      const family = await raiseFamilyInvoice();
      await check();
      expect((await tomsRow()).xeroInvoiceId).toBe(family);
      await runWorker();
      const own = (await tomsCharge()).xeroInvoiceId!;
      expect(own).not.toBe(family);
      return { family, own };
    }

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "second live invoice");
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      billing = await import("@/lib/membership-subscription-billing");
      invoices = await import("@/lib/xero-subscription-invoices");
      outbox = await import("@/lib/xero-operation-outbox");
      sync = await import("@/lib/xero-membership-sync");
      other = await import("@/lib/subscription-other-live-invoice");
      inbound = await import("@/lib/xero-inbound/invoice");
      xeroOverride = await import("@/lib/xero-test-client-override");
      ({ xeroTransport } = await import("@/test/providers/xero-transport"));
      ({ resetXeroRateLimitStateForTests: resetRateLimits } = await import("@/lib/xero-api-client"));
      const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
      role = declareEnvironmentRoleForSuite("non-production");
      (await import("@/lib/financial-year")).__setFinancialYearEndMonthForTesting(YEAR_END_MONTH);

      const { getAgeTierSettingsStrict } = await import("@/lib/age-tier");
      const tiers = await getAgeTierSettingsStrict(prisma);
      expect(tiers.find(({ tier }) => tier === "CHILD")?.subscriptionRequiredForBooking, "CHILD must be exempt for these proofs").toBe(false);
      youthFrom = tiers.find(({ tier }) => tier === "YOUTH")!.minAge;

      priorLockoutSettings = await prisma.membershipLockoutSettings.findUnique({ where: { id: "default" } });
      priorXeroModule = await prisma.clubModuleSettings.findUnique({ where: { id: "default" }, select: { xeroIntegration: true } });
      await prisma.clubModuleSettings.upsert({
        where: { id: "default" }, create: { id: "default", xeroIntegration: true }, update: { xeroIntegration: true }, select: { id: true },
      });
      if (!(await prisma.xeroAccountMapping.findUnique({ where: { key: MAPPING_KEY } }))) {
        await prisma.xeroAccountMapping.create({ data: { key: MAPPING_KEY, code: "203" } });
        createdMapping = true;
      }
    });

    beforeEach(async () => {
      gates = gateStatements();
      await deleteFixtures();
      const rule = { requiredTypeAgeRule: "AGE_TIER_EXEMPTS", liabilityAgeSource: "CURRENT_AGE", useFeeScheduleItemCodes: false } as const;
      await prisma.membershipLockoutSettings.upsert({ where: { id: "default" }, create: { id: "default", ...rule }, update: rule });
      mail.keys = [];
      mail.fault = "none";
      fake = new XeroFake(PREFIX);
      transport = xeroTransport(fake);
      xeroOverride.setXeroClientForTests(transport);
      resetRateLimits();
    });

    afterEach(() => gates.restore());

    afterAll(async () => {
      xeroOverride?.resetXeroClientForTests();
      role?.restore();
      if (!prisma) return;
      await deleteFixtures();
      if (priorLockoutSettings) {
        const { requiredTypeAgeRule, liabilityAgeSource } = priorLockoutSettings;
        await prisma.membershipLockoutSettings.update({ where: { id: "default" }, data: { requiredTypeAgeRule, liabilityAgeSource } });
      } else {
        await prisma.membershipLockoutSettings.deleteMany({ where: { id: "default" } });
      }
      if (createdMapping) await prisma.xeroAccountMapping.deleteMany({ where: { key: MAPPING_KEY } });
      if (priorXeroModule) await prisma.clubModuleSettings.update({ where: { id: "default" }, data: priorXeroModule, select: { id: true } });
      else await prisma.clubModuleSettings.deleteMany({ where: { id: "default" } });
    });

    async function sharedCodeInvoice() {
      await prisma.membershipLockoutSettings.update({ where: { id: "default" }, data: { useFeeScheduleItemCodes: true } });
      await prisma.membershipAnnualFeeComponent.updateMany({ where: { membershipAnnualFee: { membershipTypeId: FAMILY_TYPE } }, data: { xeroItemCode: "SHARED" } });
      return raiseFamilyInvoice("shared", true);
    }

    it.each(["in flight", "reply lost", "reversed order"])("preserves the family when the create webhook wins: %s", async (scenario) => {
      await seedBilledTom();
      const family = scenario === "reversed order" ? await raiseFamilyInvoice() : await sharedCodeInvoice();
      await check();
      expect((await tomsRow()).xeroInvoiceId).toBe(family);
      const lost = scenario !== "in flight";
      if (lost) transport.failAfterApply("createInvoices", { transportError: "ECONNRESET" });
      const release = transport.holdReplyAfterApply("createInvoices");
      const working = runWorker();
      await release.reached;
      if (lost) {
        release();
        await working;
      }
      const own = fake.snapshot().invoices.find(({ invoiceID }) => invoiceID !== family)!.invoiceID;
      const snapshot = fake.snapshot.bind(fake);
      if (scenario === "reversed order") vi.spyOn(fake, "snapshot").mockImplementation(() => {
        const state = snapshot();
        return { ...state, invoices: [...state.invoices].reverse() };
      });
      try {
        expect((await tomsCharge()).xeroInvoiceId).toBeNull();
        await webhook(own);
        expect((await tomsRow()).xeroInvoiceId).toBe(own);
      } finally {
        release();
        await working;
      }
      if (lost) {
        await invoices.enqueueMembershipSubscriptionChargeOperation((await tomsCharge()).id);
        await runWorker();
      }
      expect(await tomsCharge()).toMatchObject({ status: "EMAILED", xeroInvoiceId: own });
      await expectFamilyHeld(family);
      expect(await otherLinks()).toEqual([{ xeroObjectId: family, active: true }]);
      expect(await tasks()).toHaveLength(1);
      expect(mail.keys).toHaveLength(1);
    });

    it("does not treat an unrelated reference as the pending charge", async () => {
      await seedBilledTom();
      const first = await sharedCodeInvoice();
      await check();
      expect((await tomsRow()).xeroInvoiceId).toBe(first);
      const replacement = await raiseFamilyInvoice();
      await webhook(replacement);
      expect((await tomsRow()).xeroInvoiceId).toBe(replacement);
      await expectNothingRecorded();
      await runWorker();
      await expectFamilyHeld(replacement);
      expect(await otherLinks()).toEqual([{ xeroObjectId: replacement, active: true }]);
    });

    it("does not reissue the member invoice after the officer voids it", async () => {
      const { own, family } = await secondInvoiceJourney();
      fake.voidInvoice(own);
      await webhook(own);
      await expectFamilyHeld(family);
      await runWorker();
      expect(mail.keys).toHaveLength(1);
      fake.voidInvoice(family);
      await webhook(family);
      await runBilling();
      expect(await prisma.membershipSubscriptionCharge.count({ where: { recipientMemberId: TOM } })).toBe(2);
    });

    it("does not keep a paid joining fee with a shared code", async () => {
      await seedBilledTom();
      const joining = await sharedCodeInvoice();
      await prisma.xeroObjectLink.create({ data: { localId: TOM, localModel: "Member", xeroObjectId: joining, xeroObjectType: "INVOICE", role: "ENTRANCE_FEE_INVOICE" } });
      await check();
      expect((await tomsRow()).xeroInvoiceId).toBe(joining);
      await runWorker();
      fake.payInvoice("joining-paid", joining, FAMILY_FEE_CENTS);
      await webhook(joining);
      await expectFamilyBilled();
      await expectNothingRecorded();
    });

    it.each(["paid", "credited in full"])("an officer can exclude only the other invoice for this season, once: %s", async (settlement) => {
      const { family, own } = await secondInvoiceJourney();
      if (settlement === "paid") fake.payInvoice("paid", family, FAMILY_FEE_CENTS);
      else {
        const note = fake.createCreditNote("credit", contactId, FAMILY_FEE_CENTS);
        fake.allocate("allocate", note.creditNoteID, family, FAMILY_FEE_CENTS);
      }
      await webhook(family);
      const preview = await previewClub();
      expect(preview.alreadyInvoiced.find(({ memberId }) => memberId === TOM)?.otherInvoices).toEqual([{ id: family, number: family }]);
      const exclude = (invoiceId: string, seasonYear = SEASON_YEAR) => other.excludeOtherSubscriptionInvoice({ memberId: TOM, invoiceId, seasonYear }, OFFICER);
      expect(await exclude(own)).toBe(false);
      expect(await exclude(family, SEASON_YEAR + 1)).toBe(false);
      await expectFamilyHeld(family);
      expect(await exclude(family)).toBe(true);
      expect(await exclude(family)).toBe(false);
      await webhook(family);
      await check();
      expect(await otherLinks()).toEqual([{ xeroObjectId: family, active: false }]);
      expect(await prisma.auditLog.count({ where: { memberId: OFFICER, action: "membership-subscription-billing.exclude-other-invoice" } })).toBe(1);
      expect((await tomsRow()).xeroInvoiceId).toBe(own);
      await expectFamilyBilled();
      fake.voidInvoice(own);
      await webhook(own);
      await check();
      expect((await tomsRow()).xeroInvoiceId).not.toBe(family);
    });

    /** The officer's own steps on Tom's page: the pointer moves, then his unbilled history is reset. */
    async function moveTomTo(xeroContactId: string | null) {
      await prisma.member.update({ where: { id: TOM }, data: { xeroContactId } });
      await sync.flushMemberSubscriptionHistory(TOM);
    }

    it.each(["straight", "after an unlink"])("a corrected contact keeps the hold until an officer excludes the wrong contact's invoice: %s", async (how) => {
      const { family, own } = await secondInvoiceJourney();
      if (how === "after an unlink") {
        await moveTomTo(null);
        await expectFamilyHeld(family);
      }
      await moveTomTo(fake.createContact("correct", TOM).contactID);
      await webhook(family);
      await check();
      expect((await tomsRow()).xeroInvoiceId).toBe(own);
      await expectFamilyHeld(family);
      expect(await offeredForExclusion()).toEqual([{ id: family, number: family }]);
      expect(await exclude(family)).toBe(true);
      await expectFamilyBilled();
    });

    it("the button is still offered when the row is back on the wrong contact's invoice", async () => {
      const { family, own } = await secondInvoiceJourney();
      fake.voidInvoice(own);
      await webhook(own);
      await check();
      await moveTomTo(fake.createContact("correct", TOM).contactID);
      expect((await tomsRow()).xeroInvoiceId).toBe(family);
      expect(await offeredForExclusion()).toEqual([{ id: family, number: family }]);
      await check();
      expect((await tomsRow()).xeroInvoiceId).toBeNull();
      expect(await offeredForExclusion()).toEqual([{ id: family, number: family }]);
      await expectFamilyHeld(family);
      expect(await exclude(family)).toBe(true);
      await expectFamilyBilled();
    });

    it.each(["the same one again", "unlinked and linked again", "a wrong one, then back"])("the hold stays when the contact ends as it was: %s", async (how) => {
      const { family } = await secondInvoiceJourney();
      if (how === "unlinked and linked again") await moveTomTo(null);
      if (how === "a wrong one, then back") await moveTomTo(fake.createContact("wrong", TOM).contactID);
      await moveTomTo(contactId);
      await check();
      await expectFamilyHeld(family);
      expect(await otherLinks()).toEqual([{ xeroObjectId: family, active: true }]);
    });

    it("the hold stays when the contact changed before the worker saved, then changed back", async () => {
      await seedBilledTom();
      const family = await raiseFamilyInvoice();
      await check();
      await moveTomTo(fake.createContact("wrong", TOM).contactID);
      await runWorker();
      await moveTomTo(contactId);
      await expectFamilyHeld(family);
    });

    it("the hold stays when the member is merged into a second record on another contact", async () => {
      const { family } = await secondInvoiceJourney();
      const { dateOfBirth } = await prisma.member.findUniqueOrThrow({ where: { id: TOM }, select: { dateOfBirth: true } });
      await createMember(DUPLICATE, "CHILD", TOMS_TYPE, dateOfBirth);
      await prisma.member.update({ where: { id: DUPLICATE }, data: { xeroContactId: fake.createContact("duplicate", DUPLICATE).contactID } });
      // Only a full admin may merge.
      await prisma.member.update({ where: { id: OFFICER }, data: { role: "ADMIN", canLogin: true } });
      await prisma.memberAccessRole.create({ data: { memberId: OFFICER, role: "ADMIN" } });
      const merge = await import("@/lib/member-merge");
      const people = { masterId: DUPLICATE, loserId: TOM, actorMemberId: OFFICER };
      const { previewToken, confirmationPhrase, blockers } = await merge.buildMemberMergePreview(people);
      expect(blockers).toEqual([]);
      await merge.executeMemberMerge({ ...people, previewToken, confirmationText: confirmationPhrase });
      await expectFamilyHeld(family, DUPLICATE);
    });

    describe("the family's invoice is voided after a check put the row back on it", () => {
      async function rowBackOnFamily() {
        const journey = await secondInvoiceJourney();
        fake.voidInvoice(journey.own);
        await webhook(journey.own);
        await check();
        expect((await tomsRow()).xeroInvoiceId).toBe(journey.family);
        return journey;
      }
      async function expectNothingLeftHeld(family: string) {
        expect(await tomsRow()).toMatchObject({ status: "NOT_INVOICED", xeroInvoiceId: null });
        expect(await prisma.xeroObjectLink.count({ where: { localModel: "MemberSubscription", xeroObjectId: family, active: true } })).toBe(0);
        await expectFamilyBilled();
        // Tom's own part season is billed again too: his first invoice was voided.
        expect(await prisma.membershipSubscriptionCharge.count({ where: { recipientMemberId: TOM } })).toBe(2);
      }

      it("the webhook clears the row, and both are billed", async () => {
        const { family } = await rowBackOnFamily();
        fake.voidInvoice(family);
        await webhook(family);
        await expectNothingLeftHeld(family);
      });

      it("the scheduled refresh clears the row, and both are billed", async () => {
        const { family } = await rowBackOnFamily();
        fake.voidInvoice(family);
        await scheduledRefresh();
        await expectNothingLeftHeld(family);
      });

      it("an exclusion that lands before a check saves that invoice is made good by the next check", async () => {
        const { family, own } = await secondInvoiceJourney();
        fake.voidInvoice(own);
        await webhook(own);
        // The check has left out what was retired so far, and has not saved.
        const filtered = gates.hold("before", ({ text }) => text.startsWith("SELECT") && text.includes('"MemberSubscriptionAgeUpAdjustment"'));
        const straddling = check();
        await filtered.reached;
        expect(await exclude(family)).toBe(true);
        filtered.release();
        await straddling;
        expect(await tomsRow()).toMatchObject({ xeroInvoiceId: family });
        await check();
        await expectNothingLeftHeld(family);
      });
    });

    describe("a retired link stays retired", () => {
      it("against a recorder whose read of the row is older than the retirement, which raises no task either", async () => {
        const { family } = await secondInvoiceJourney();
        expect(await exclude(family)).toBe(true);
        await prisma.memberSubscription.updateMany({ where: { memberId: TOM }, data: { xeroInvoiceId: family, xeroInvoiceNumber: family } });
        const { id } = await tomsRow();
        const nextInvoice = { id: `${PREFIX}next`, number: null };
        await prisma.$transaction((tx) => other.recordOtherLiveInvoices(tx, { rowIds: [id], invoice: nextInvoice, seasonYear: SEASON_YEAR, voidedInvoiceIds: new Set() }));
        expect(await otherLinks()).toEqual([{ xeroObjectId: family, active: false }]);
        // Only the first pair's task: this pair names an invoice an officer has already answered for.
        expect(await tasks()).toHaveLength(1);
      });

      it("against a webhook that read the links before an officer excluded the invoice", async () => {
        const { family } = await secondInvoiceJourney();
        const reading = gates.hold("after", ({ text, values }) =>
          text.startsWith("SELECT") && text.includes('"XeroObjectLink"') && values.includes(family) && values.includes("INVOICE"));
        const arriving = webhook(family);
        await reading.reached;
        expect(await exclude(family)).toBe(true);
        reading.release();
        await arriving;
        expect(await otherLinks()).toEqual([{ xeroObjectId: family, active: false }]);
      });
    });

    it("an exclusion waits for the season row before it touches the link, the order a void takes them in", async () => {
      const { family } = await secondInvoiceJourney();
      const { id } = await tomsRow();
      let excluding: Promise<boolean> | undefined;
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM "MemberSubscription" WHERE "id" = ${id} FOR NO KEY UPDATE`;
        excluding = exclude(family);
        await untilBlockedBy(prisma, [await backendPid(tx)]);
        // Holding the link while waiting for the row would deadlock with a void, which holds the row.
        await tx.$queryRaw`SELECT 1 FROM "XeroObjectLink" WHERE "localId" = ${id} AND "role" = ${OTHER_ROLE} FOR UPDATE NOWAIT`;
      }, { timeout: 20_000 });
      expect(await excluding).toBe(true);
    });

    it("asks about the other invoice before the member's own exists, so nothing slow sits between creating and saving it", async () => {
      await seedBilledTom();
      const family = await raiseFamilyInvoice();
      await check();
      const release = transport.holdReplyAfterApply("getInvoice");
      const working = runWorker();
      await release.reached;
      const during = fake.snapshot().invoices.map(({ invoiceID }) => invoiceID);
      release();
      await working;
      expect(during).toEqual([family]);
      expect((await tomsCharge()).status).toBe("EMAILED");
    });

    it("an exclusion also takes the member's row off that invoice, when a check put it back there", async () => {
      const { family, own } = await secondInvoiceJourney();
      fake.voidInvoice(own);
      await webhook(own);
      await check();
      expect((await tomsRow()).xeroInvoiceId).toBe(family);
      expect(await exclude(family)).toBe(true);
      expect(await tomsRow()).toMatchObject({ status: "NOT_INVOICED", xeroInvoiceId: null });
      await check();
      expect((await tomsRow()).xeroInvoiceId).toBeNull();
      await expectFamilyBilled();
    });

    it("holds the family after the worker and after the next check, and tells an officer once", async () => {
      const { family, own } = await secondInvoiceJourney();

      // The row is on the charge's own invoice, which a cancellation credits.
      expect(await tomsCharge()).toMatchObject({ status: "EMAILED", lastErrorCode: null });
      expect(await tomsRow()).toMatchObject({ status: "UNPAID", xeroInvoiceId: own });
      // The preview shows the invoice that holds the family, without the status of Tom's own.
      expect((await previewClub()).alreadyInvoicedFamilies).toEqual([expect.objectContaining({ xeroInvoiceNumber: family, status: null })]);
      await expectFamilyHeld(family);
      expect(await otherLinks()).toEqual([{ xeroObjectId: family, active: true }]);

      const [task, ...more] = await tasks();
      expect(more).toEqual([]);
      expect(task).toMatchObject({ status: "FAILED", replayable: false, manuallyResolvedAt: null, lastErrorCode: "SECOND_LIVE_SUBSCRIPTION_INVOICE" });
      expect(task!.lastErrorMessage).toContain(family);
      expect(task!.lastErrorMessage).toContain(own);

      // The check follows the charge's invoice, and leaves the record alone.
      await check();
      expect((await tomsRow()).xeroInvoiceId).toBe(own);
      expect(await otherLinks()).toEqual([{ xeroObjectId: family, active: true }]);
      await expectFamilyHeld(family);
      expect(await tasks()).toHaveLength(1);
    });

    it("raises no second task once an officer has resolved it, and still holds the family", async () => {
      const { family } = await secondInvoiceJourney();
      const [task] = await tasks();
      await prisma.xeroSyncOperation.update({ where: { id: task!.id }, data: { manuallyResolvedAt: new Date(), manuallyResolvedById: OFFICER } });
      // The row put back on the family's invoice, as a check that straddled the worker leaves it.
      await prisma.memberSubscription.updateMany({ where: { memberId: TOM }, data: { xeroInvoiceId: family, xeroInvoiceNumber: family } });
      await check();
      expect(await tasks()).toHaveLength(1);
      await expectFamilyHeld(family);
    });

    it("a check that read the family's invoice before the worker, and saved it after, loses neither invoice", async () => {
      await seedBilledTom();
      const family = await raiseFamilyInvoice();
      const release = transport.holdReplyAfterApply("getInvoices");
      const straddling = check();
      await release.reached;
      await runWorker();
      const own = (await tomsCharge()).xeroInvoiceId!;
      expect((await tomsRow()).xeroInvoiceId).toBe(own);
      await expectNothingRecorded();
      release();
      await straddling;
      expect((await tomsRow()).xeroInvoiceId).toBe(family);

      await check();
      expect((await tomsRow()).xeroInvoiceId).toBe(own);
      expect(await otherLinks()).toEqual([{ xeroObjectId: family, active: true }]);
      expect(await tasks()).toHaveLength(1);
      await expectFamilyHeld(family);
    });

    it("nothing can put another invoice on the row between the record's read and the move", async () => {
      await seedBilledTom();
      const { id } = await tomsRow();
      await prisma.$transaction(async (tx) => {
        await other.recordOtherLiveInvoices(tx, { rowIds: [id], invoice: { id: `${PREFIX}own`, number: null }, seasonYear: SEASON_YEAR, voidedInvoiceIds: new Set() });
        const relink = prisma.$executeRaw`SELECT 1 FROM "MemberSubscription" WHERE "id" = ${id} FOR NO KEY UPDATE NOWAIT`;
        await expect(relink).rejects.toThrow(/could not obtain lock/);
      });
    });

    it("the row found paid by the family's invoice while the worker is in Xero keeps both invoices known", async () => {
      await seedBilledTom();
      const family = await raiseFamilyInvoice();
      const release = transport.holdReplyAfterApply("createInvoices");
      const working = runWorker();
      await release.reached;
      fake.payInvoice("family-paid", family, FAMILY_FEE_CENTS);
      await check();
      expect(await tomsRow()).toMatchObject({ status: "PAID", xeroInvoiceId: family });
      release();
      await working;

      // The worker never downgrades a paid row; the record is made beside it.
      const own = (await tomsCharge()).xeroInvoiceId!;
      expect(await tomsRow()).toMatchObject({ status: "PAID", xeroInvoiceId: family });
      expect(await otherLinks()).toEqual([{ xeroObjectId: family, active: true }]);
      expect(await tasks()).toHaveLength(1);
      await check();
      expect((await tomsRow()).xeroInvoiceId).toBe(own);
      expect(await tasks()).toHaveLength(1);
      await expectFamilyHeld(family);
    });

    it("voiding the family's invoice lets the family be billed again", async () => {
      const { family, own } = await secondInvoiceJourney();
      fake.voidInvoice(family);
      await webhook(family);
      expect(await otherLinks()).toEqual([{ xeroObjectId: family, active: false }]);
      expect((await tomsRow()).xeroInvoiceId).toBe(own);
      await expectFamilyBilled();
    });

    it("the scheduled refresh lets the family go too, where no webhook came", async () => {
      const { family } = await secondInvoiceJourney();
      fake.voidInvoice(family);
      await scheduledRefresh();
      expect(await otherLinks()).toEqual([{ xeroObjectId: family, active: false }]);
      await expectFamilyBilled();
    });

    it("voiding the member's own invoice puts the family's back on their row, and voiding that frees the family", async () => {
      const { family, own } = await secondInvoiceJourney();
      fake.voidInvoice(own);
      await webhook(own);
      // The row is empty until the next check; the family stays held meanwhile.
      expect(await tomsRow()).toMatchObject({ status: "NOT_INVOICED", xeroInvoiceId: null });
      expect((await previewClub()).alreadyInvoicedFamilies).toEqual([expect.objectContaining({ xeroInvoiceNumber: family })]);
      await check();
      expect((await tomsRow()).xeroInvoiceId).toBe(family);
      await expectFamilyHeld(family);

      // A check alone sees this void, with no webhook.
      fake.voidInvoice(family);
      await check();
      expect((await tomsRow()).xeroInvoiceId).toBeNull();
      expect(await otherLinks()).toEqual([{ xeroObjectId: family, active: false }]);
    });

    it("a club with a per-member Child fee is told, and its family is not held (as before)", async () => {
      const { family } = await secondInvoiceJourney({ childFee: true });
      expect(await otherLinks()).toEqual([{ xeroObjectId: family, active: true }]);
      expect(await tasks()).toHaveLength(1);
      await expectFamilyBilled();
    });

    describe("one email, whatever goes wrong with the send", () => {
      const faults: SendFault[] = ["none", "crash after the record", "send refused", "reply lost"];
      it.each(faults.flatMap((fault) => [true, false].map((beside) => ({ fault, beside }))))(
        "fault: $fault; beside another live invoice: $beside",
        async ({ fault, beside }) => {
          await seedBilledTom();
          if (beside) {
            await raiseFamilyInvoice();
            await check();
          }
          mail.fault = fault;
          await runWorker();
          const { id: chargeId, status } = await tomsCharge();
          if (fault === "none") {
            expect(status).toBe("EMAILED");
          } else {
            expect(status).toBe("EMAIL_FAILED");
            await invoices.enqueueMembershipSubscriptionChargeOperation(chargeId);
            await runWorker();
          }
          expect((await tomsCharge()).status).toBe("EMAILED");
          expect(new Set(mail.keys).size).toBe(1);
          // Xero is asked twice only when it never answered the first time.
          expect(mail.keys).toHaveLength(fault === "reply lost" ? 2 : 1);

          // Retry on a sent charge asks for nothing.
          const asked = mail.keys.length;
          await invoices.enqueueMembershipSubscriptionChargeOperation(chargeId);
          await runWorker();
          expect(mail.keys).toHaveLength(asked);
          expect(await tasks()).toHaveLength(beside ? 1 : 0);
        },
      );
    });

    describe("nothing is recorded, and the family is billed as before", () => {
      it("with no other invoice on the row", async () => {
        await seedBilledTom();
        await runWorker();
        await check();
        await expectNothingRecorded();
        await expectFamilyBilled();
      });

      it("when the row already holds this same invoice", async () => {
        await seedBilledTom();
        await runWorker();
        const { id: chargeId, xeroInvoiceId } = await tomsCharge();
        // A worker that crashed before its email runs again over its own link.
        await prisma.membershipSubscriptionCharge.update({ where: { id: chargeId }, data: { status: "INVOICE_CREATED", emailSentAt: null } });
        await invoices.enqueueMembershipSubscriptionChargeOperation(chargeId);
        await runWorker();
        expect((await tomsRow()).xeroInvoiceId).toBe(xeroInvoiceId);
        await expectNothingRecorded();
        await expectFamilyBilled();
      });

      it("when the other invoice was voided in Xero before the worker saved", async () => {
        await seedBilledTom();
        const family = await raiseFamilyInvoice();
        await check();
        fake.voidInvoice(family);
        await runWorker();
        expect((await tomsRow()).xeroInvoiceId).toBe((await tomsCharge()).xeroInvoiceId);
        await expectNothingRecorded();
        await expectFamilyBilled();
      });
    });

    it("another invoice replaced while the worker is in Xero is named, not the one it replaced", async () => {
      await seedBilledTom();
      const first = await raiseFamilyInvoice();
      await check();
      const release = transport.holdReplyAfterApply("createInvoices");
      const working = runWorker();
      await release.reached;
      fake.voidInvoice(first);
      const second = await raiseFamilyInvoice("family-again");
      await prisma.memberSubscription.updateMany({ where: { memberId: TOM }, data: { xeroInvoiceId: second, xeroInvoiceNumber: second } });
      release();
      await working;
      expect(await otherLinks()).toEqual([{ xeroObjectId: second, active: true }]);
      expect(await tasks()).toHaveLength(1);
      await expectFamilyHeld(second);
    });

    it("another invoice Xero cannot be asked about counts as live, and the member's own is still recorded", async () => {
      await seedBilledTom();
      const family = await raiseFamilyInvoice();
      await check();
      transport.failBeforeApply("getInvoice", { statusCode: 404, body: { Message: "gone" } });
      await runWorker();
      expect(await tomsCharge()).toMatchObject({ status: "EMAILED" });
      expect(await otherLinks()).toEqual([{ xeroObjectId: family, active: true }]);
      expect(await tasks()).toHaveLength(1);
    });
  },
);
