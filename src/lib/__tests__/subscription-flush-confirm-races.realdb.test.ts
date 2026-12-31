/**
 * Real-PostgreSQL proof of ALP-1253: changing a member's Xero link clears their
 * unbilled subscription rows (`flushMemberSubscriptionHistory`) at the moment a
 * billing confirm is charging them.
 *
 * The clear-up took no lock, so each case below failed one of the two saves:
 *
 * - it deleted the row between the reads the confirm's empty-update `upsert` is
 *   made of, and the whole confirm rolled back (P2025);
 * - it deleted a row whose charge the confirm was adding, and either the confirm
 *   rolled back on the charge's foreign key or the clear-up was refused;
 * - it chose a row as unbilled just before the confirm billed it, and the
 *   clear-up failed on that same key.
 *
 * It now holds the season key the confirm holds. Whichever goes first, both
 * save and a billed member keeps the subscription row their charge points to.
 *
 * Two cases are ALP-1264: an officer marks the row paid by hand while
 * the clear-up is running. That mark takes no season key, so the clear-up's
 * delete asks again whether the row is marked.
 *
 * The last group is ALP-1263: a Xero check, which takes no season key either,
 * ADDS the member's season row while the confirm is about to add it. The
 * confirm failed whole on the row's unique key (P2002).
 *
 * The family group is ALP-1303: the same check links an invoice to a family
 * member the charge does NOT cover, or an officer marks the family as already
 * invoiced, after the confirm rebuilt its preview. The family was billed again.
 * Its ALP-1330 cases are a relative billed on their own part-way through the
 * season: their own invoice does not hold the family back, any other does.
 *
 * It owns and cleans its `race-1253b-` rows on the guarded, disposable loopback
 * PostgreSQL (#1881) and restores the club singletons it changes. No case
 * reaches Xero: a confirm only queues the invoice.
 */
import type { MembershipLockoutSettings, PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, untilBlockedBy } from "./support/race-lock-waits";
import { gateStatements } from "./support/race-statement-gate";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
/** Longer than Prisma's default 5 s interactive-transaction budget. */
const PAST_DEFAULT_TRANSACTION_BUDGET_MS = 6_500;

const PREFIX = "race-1253b-";
const OFFICER = `${PREFIX}officer`;
const MEMBER = `${PREFIX}member`;
const TYPE_ID = `${PREFIX}type`;
const FEE_ID = `${PREFIX}fee`;
const SEASON_YEAR = 2026;
const YEAR_END_MONTH = 3;
const MAPPING_KEY = "subscriptionIncome";
const FEE_CENTS = 12_000;
const owned = { startsWith: PREFIX };

let prisma: PrismaClient;
let billing: typeof import("@/lib/membership-subscription-billing");
let seasonLock: typeof import("@/lib/subscription-billing-season-lock");
let sync: typeof import("@/lib/xero-membership-sync");
let createdMapping = false;
let priorXeroModule: { xeroIntegration: boolean } | null = null;

async function deleteFixtures() {
  const charges = await prisma.membershipSubscriptionCharge.findMany({ where: { recipientMemberId: owned }, select: { id: true } });
  const chargeIds = charges.map((charge) => charge.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ memberId: owned }, { subjectMemberId: owned }] } });
  await prisma.xeroSyncOperation.deleteMany({ where: { localModel: "MembershipSubscriptionCharge", localId: { in: chargeIds } } });
  await prisma.membershipSubscriptionChargeComponent.deleteMany({ where: { chargeId: { in: chargeIds } } });
  await prisma.membershipSubscriptionChargeCoverage.deleteMany({ where: { chargeId: { in: chargeIds } } });
  await prisma.membershipSubscriptionCharge.deleteMany({ where: { id: { in: chargeIds } } });
  await prisma.xeroObjectLink.deleteMany({ where: { xeroObjectId: owned } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId: owned } });
  await prisma.memberSubscription.deleteMany({ where: { memberId: owned } });
  await prisma.seasonalMembershipAssignment.deleteMany({ where: { memberId: owned } });
  await prisma.membershipAnnualFeeComponent.deleteMany({ where: { membershipAnnualFeeId: owned } });
  await prisma.membershipAnnualFee.deleteMany({ where: { id: owned } });
  await prisma.membershipType.deleteMany({ where: { id: owned } });
  await prisma.familyGroup.deleteMany({ where: { id: owned } });
  await prisma.member.deleteMany({ where: { id: owned } });
}

/** One member who owes this season's fee, with an unbilled row for it. */
async function seedUnbilledMember() {
  for (const id of [OFFICER, MEMBER]) {
    await prisma.member.create({
      data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Billing", lastName: id.replace(PREFIX, ""), ageTier: "ADULT" },
      select: { id: true },
    });
  }
  await prisma.membershipType.create({
    data: { id: TYPE_ID, key: `${PREFIX}required`, name: "Race 1253 Required", subscriptionBehavior: "REQUIRED" },
  });
  await prisma.membershipAnnualFee.create({
    data: {
      id: FEE_ID, membershipTypeId: TYPE_ID, ageTier: null, amountCents: FEE_CENTS, billingBasis: "PER_MEMBER", prorationRule: "NONE",
      effectiveFrom: new Date("2026-04-01T00:00:00.000Z"),
      components: { create: [{ label: "Subscription", amountCents: FEE_CENTS, prorate: false }] },
    },
  });
  await prisma.seasonalMembershipAssignment.create({ data: { memberId: MEMBER, seasonYear: SEASON_YEAR, membershipTypeId: TYPE_ID } });
  await prisma.memberSubscription.create({ data: { memberId: MEMBER, seasonYear: SEASON_YEAR, status: "NOT_INVOICED" } });
}

/** A confirm of the bill an officer is looking at now. */
async function preparedConfirm() {
  const preview = await billing.buildSubscriptionBillingPreview({
    seasonYear: SEASON_YEAR,
    decisionDate: new Date("2026-07-01T00:00:00.000Z"),
    memberIds: [MEMBER],
    yearEndMonth: YEAR_END_MONTH,
  });
  expect(preview.entries).toHaveLength(1);
  return () => billing.confirmSubscriptionBillingPreview({
    preview, expectedConfirmationToken: preview.confirmationToken, source: "ANNUAL_BATCH", confirmedByMemberId: OFFICER,
  });
}

/** The member's season row and the active charges that point to it. */
async function billed() {
  const rows = await prisma.memberSubscription.findMany({
    where: { memberId: MEMBER },
    select: { seasonYear: true, chargeCoverage: { where: { releasedAt: null }, select: { charge: { select: { status: true, chargedAmountCents: true } } } } },
  });
  return rows.map((row) => ({ seasonYear: row.seasonYear, charges: row.chargeCoverage.map((coverage) => coverage.charge) }));
}

const BILLED_ONCE = [{ seasonYear: SEASON_YEAR, charges: [{ status: "QUEUED", chargedAmountCents: FEE_CENTS }] }];

/** The outcome of a promise whose rejection may land before it is awaited. */
const settled = (work: Promise<unknown>) => work.then(() => "saved", (error: unknown) => error);

(RUN ? describe : describe.skip)("a billing confirm while another writer changes the member's season row — real PostgreSQL (ALP-1253)", () => {
  let gates: ReturnType<typeof gateStatements>;

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Subscription flush and confirm race");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    billing = await import("@/lib/membership-subscription-billing");
    seasonLock = await import("@/lib/subscription-billing-season-lock");
    sync = await import("@/lib/xero-membership-sync");
    // INV-INT-040: subscription invoicing refuses while the Xero module is off.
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
    await deleteFixtures();
    await seedUnbilledMember();
    gates = gateStatements();
  });

  afterEach(() => gates.restore());

  afterAll(async () => {
    if (!prisma) return;
    await deleteFixtures();
    if (createdMapping) await prisma.xeroAccountMapping.deleteMany({ where: { key: MAPPING_KEY } });
    if (priorXeroModule) await prisma.clubModuleSettings.update({ where: { id: "default" }, data: priorXeroModule, select: { id: true } });
    else await prisma.clubModuleSettings.deleteMany({ where: { id: "default" } });
  });

  it("the confirm has just read the member's row: the clear-up waits, then keeps the row it billed", async () => {
    const confirm = await preparedConfirm();
    // The read of the row it is about to charge is the only one that asks for this one member and season by equality.
    const reading = gates.hold("after", ({ text, values }) =>
      text.startsWith("SELECT") && text.includes('FROM "public"."MemberSubscription"') && text.includes('"seasonYear" = ') &&
      text.includes('"memberId" = ') && values.includes(MEMBER));
    const confirmed = settled(confirm());
    const confirmPid = await reading.reached;

    const flushed = sync.flushMemberSubscriptionHistory(MEMBER);
    const flushOutcome = settled(flushed);
    await Promise.race([untilBlockedBy(prisma, [confirmPid]), flushOutcome]);
    reading.release();

    expect(await Promise.all([flushOutcome, confirmed])).toEqual(["saved", "saved"]);
    expect(await flushed).toEqual({ seasonYears: [SEASON_YEAR], deletedCount: 0, deactivatedLinkCount: 0 });
    expect(await billed()).toEqual(BILLED_ONCE);
  });

  it.each([
    ["has just deleted the row", "after"],
    ["is about to commit the deletion", "before"],
  ] as const)("the clear-up %s: the confirm waits, then bills on a new row", async (_point, when) => {
    const confirm = await preparedConfirm();
    let deleter: number | null = null;
    const deleting = gates.hold(when, ({ text, pid }) => {
      const isDelete = text.startsWith("DELETE") && text.includes('"MemberSubscription"');
      if (isDelete) deleter = pid;
      return when === "after" ? isDelete : text === "COMMIT" && pid === deleter;
    });
    const flushed = settled(sync.flushMemberSubscriptionHistory(MEMBER));
    const flushPid = await deleting.reached;

    const confirmed = settled(confirm());
    await untilBlockedBy(prisma, [flushPid]);
    deleting.release();

    expect(await Promise.all([flushed, confirmed])).toEqual(["saved", "saved"]);
    expect(await billed()).toEqual(BILLED_ONCE);
  });

  it("the clear-up has read the row as unbilled but not deleted it: the confirm waits, then bills on a new row", async () => {
    const confirm = await preparedConfirm();
    const choosing = gates.hold("after", ({ text }) => text.startsWith("SELECT") && text.includes('FROM "public"."MembershipSubscriptionChargeCoverage"'));
    const flushed = settled(sync.flushMemberSubscriptionHistory(MEMBER));
    const flushPid = await choosing.reached;

    const confirmed = settled(confirm());
    await Promise.race([untilBlockedBy(prisma, [flushPid]), confirmed]);
    choosing.release();

    expect(await Promise.all([flushed, confirmed])).toEqual(["saved", "saved"]);
    expect(await billed()).toEqual(BILLED_ONCE);
  });

  /** The season's row, linked to a Xero invoice as an earlier sync left it, and the officer's "paid" on it. */
  async function linkedRow() {
    const { id } = await prisma.memberSubscription.findFirstOrThrow({ where: { memberId: MEMBER, seasonYear: SEASON_YEAR }, select: { id: true } });
    await prisma.xeroObjectLink.create({
      data: { localModel: "MemberSubscription", localId: id, xeroObjectType: "SUBSCRIPTION", xeroObjectId: `${PREFIX}invoice`, role: "SUBSCRIPTION_INVOICE" },
    });
    const { applyManualSubscriptionPayment } = await import("@/lib/manual-subscription-payment");
    const markPaid = () => applyManualSubscriptionPayment({ subscriptionId: id, direction: "paid", note: "Cash", actingMemberId: OFFICER, notifyMember: false });
    return { id, markPaid };
  }

  it("the row is marked paid by hand after the clear-up read it: the paid row and its link stay (ALP-1264)", async () => {
    // A second, unmarked row shows the clear-up still takes what it should.
    await prisma.memberSubscription.create({ data: { memberId: MEMBER, seasonYear: SEASON_YEAR - 1, status: "NOT_INVOICED" } });
    const { id, markPaid } = await linkedRow();
    const choosing = gates.hold("after", ({ text }) => text.startsWith("SELECT") && text.includes('FROM "public"."MembershipSubscriptionChargeCoverage"'));
    const flushed = sync.flushMemberSubscriptionHistory(MEMBER);
    await choosing.reached;

    await markPaid();
    choosing.release();

    expect(await flushed).toEqual({ seasonYears: [SEASON_YEAR, SEASON_YEAR - 1], deletedCount: 1, deactivatedLinkCount: 0 });
    expect(await prisma.memberSubscription.findMany({ where: { memberId: MEMBER }, select: { id: true, status: true, manualPaymentNote: true } }))
      .toEqual([{ id, status: "PAID", manualPaymentNote: "Cash" }]);
    expect(await prisma.xeroObjectLink.count({ where: { localId: id, active: true } })).toBe(1);
  });

  it("the clear-up deletes the row first: the paid mark waits, then tells the officer to refresh (ALP-1264)", async () => {
    const { markPaid } = await linkedRow();
    const deleting = gates.hold("after", ({ text }) => text.startsWith("DELETE") && text.includes('"MemberSubscription"'));
    const flushed = sync.flushMemberSubscriptionHistory(MEMBER);
    const flushPid = await deleting.reached;

    const marked = settled(markPaid());
    await untilBlockedBy(prisma, [flushPid]);
    deleting.release();

    expect(await flushed).toEqual({ seasonYears: [SEASON_YEAR], deletedCount: 1, deactivatedLinkCount: 1 });
    expect(await marked).toMatchObject({ status: 409, message: expect.stringMatching(/changed while you were marking it paid/) });
    expect(await billed()).toEqual([]);
  });

  it("a clear-up queued behind the season key for longer than Prisma's default 5 s still commits", async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let held!: (pid: number) => void;
    const holder = new Promise<number>((resolve) => (held = resolve));
    const holding = prisma.$transaction(async (tx) => {
      await seasonLock.lockSubscriptionBillingSeason(tx, SEASON_YEAR);
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      held(pid);
      await released;
    }, { timeout: 30_000 });
    const holderPid = await holder;

    const flushed = settled(sync.flushMemberSubscriptionHistory(MEMBER));
    await Promise.race([
      untilBlockedBy(prisma, [holderPid]),
      flushed.then(() => { throw new Error("the clear-up did not wait for the season key"); }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, PAST_DEFAULT_TRANSACTION_BUDGET_MS));
    release();
    await holding;

    expect(await flushed).toBe("saved");
    expect(await billed()).toEqual([]);
  });

  describe("another writer adds the member's season row first (ALP-1263)", () => {
    const REFRESH = { name: "SubscriptionBillingError", message: "Billing preview changed; refresh and confirm the current preview." };
    const MANUALLY_PAID = { status: "PAID", manuallyMarkedPaidAt: new Date("2026-06-30T00:00:00.000Z"), manualPaymentNote: "Cash" } as const;
    const INVOICED = { status: "UNPAID", xeroInvoiceId: `${PREFIX}invoice`, xeroInvoiceNumber: "INV-1263" } as const;
    type SeasonRow = { status: "NOT_INVOICED" | "NOT_REQUIRED" } | typeof MANUALLY_PAID | typeof INVOICED;

    beforeEach(() => prisma.memberSubscription.deleteMany({ where: { memberId: owned } }));

    const addRow = (row: SeasonRow, db: Pick<PrismaClient, "memberSubscription"> = prisma) =>
      db.memberSubscription.create({ data: { memberId: MEMBER, seasonYear: SEASON_YEAR, ...row }, select: { id: true } });

    /** Hold the next statement that adds this member's season row, before it is sent. */
    const beforeAddingRow = () => gates.hold("before", ({ text, values }) =>
      text.startsWith("INSERT") && text.includes('"MemberSubscription"') && values.includes(MEMBER));

    /** Run `work`, and add the row on another connection just before `work` adds it. */
    async function whileAdding(row: SeasonRow, work: () => Promise<unknown>) {
      const adding = beforeAddingRow();
      const outcome = settled(work());
      await adding.reached;
      const { id } = await addRow(row);
      adding.release();
      return { id, outcome: await outcome };
    }

    const seasonRows = () => prisma.memberSubscription.findMany({
      where: { memberId: MEMBER }, select: { id: true, status: true, xeroInvoiceId: true, manualPaymentNote: true },
    });

    it.each(["NOT_INVOICED", "NOT_REQUIRED"] as const)("a %s row: the confirm bills the member once, on that row", async (status) => {
      const { id, outcome } = await whileAdding({ status }, await preparedConfirm());

      expect(outcome).toBe("saved");
      expect(await billed()).toEqual(BILLED_ONCE);
      expect(await seasonRows()).toEqual([{ id, status, xeroInvoiceId: null, manualPaymentNote: null }]);
    });

    it("a NOT_REQUIRED row that was there before the bill was drawn up is billed the same way", async () => {
      await addRow({ status: "NOT_REQUIRED" });
      const confirm = await preparedConfirm();

      expect(await settled(confirm())).toBe("saved");
      expect(await billed()).toEqual(BILLED_ONCE);
    });

    it.each([
      ["already PAID", MANUALLY_PAID, { status: "PAID", xeroInvoiceId: null, manualPaymentNote: "Cash" }],
      ["already on a Xero invoice", INVOICED, { status: "UNPAID", xeroInvoiceId: INVOICED.xeroInvoiceId, manualPaymentNote: null }],
    ] as const)("a row %s: the confirm bills nobody and asks for a refresh, which leaves the member out", async (_what, row, kept) => {
      const { id, outcome } = await whileAdding(row, await preparedConfirm());

      expect(outcome).toMatchObject(REFRESH);
      expect(await billed()).toEqual([{ seasonYear: SEASON_YEAR, charges: [] }]);
      expect(await seasonRows()).toEqual([{ id, ...kept }]);
      expect(await prisma.membershipSubscriptionCharge.count({ where: { recipientMemberId: owned } })).toBe(0);
      const refreshed = await billing.buildSubscriptionBillingPreview({
        seasonYear: SEASON_YEAR, decisionDate: new Date("2026-07-01T00:00:00.000Z"), memberIds: [MEMBER], yearEndMonth: YEAR_END_MONTH,
      });
      expect(refreshed.entries).toEqual([]);
    });

    it("an other invoice linked after preview stops the confirm", async () => {
      const { id } = await addRow({ status: "NOT_INVOICED" });
      const confirm = await preparedConfirm();
      const adding = beforeAddingRow();
      const outcome = settled(confirm());
      await adding.reached;
      try {
        await prisma.xeroObjectLink.create({ data: {
          localId: id, localModel: "MemberSubscription", xeroObjectType: "SUBSCRIPTION",
          role: "OTHER_SUBSCRIPTION_INVOICE", xeroObjectId: `${PREFIX}other`,
        } });
      } finally {
        adding.release();
      }
      expect(await outcome).toMatchObject(REFRESH);
      expect(await billed()).toEqual([{ seasonYear: SEASON_YEAR, charges: [] }]);
    });

    it("a row that was there, and is marked paid after the confirm drew up its bill, is not billed either", async () => {
      const { id } = await addRow({ status: "NOT_INVOICED" });
      const confirm = await preparedConfirm();
      const adding = beforeAddingRow();
      const outcome = settled(confirm());
      await adding.reached;
      await prisma.memberSubscription.update({ where: { id }, data: MANUALLY_PAID });
      adding.release();

      expect(await outcome).toMatchObject(REFRESH);
      expect(await billed()).toEqual([{ seasonYear: SEASON_YEAR, charges: [] }]);
    });

    it.each(["adding", "marking"] as const)("the other writer is still %s the paid row: the confirm waits for it, then judges the row it saved", async (change) => {
      if (change === "marking") await addRow({ status: "NOT_INVOICED" });
      const confirm = await preparedConfirm();
      const outcome = await prisma.$transaction(async (tx) => {
        if (change === "adding") await addRow(MANUALLY_PAID, tx);
        else await tx.memberSubscription.updateMany({ where: { memberId: MEMBER }, data: MANUALLY_PAID });
        const confirmed = settled(confirm());
        await untilBlockedBy(prisma, [await backendPid(tx)]);
        return { confirmed };
      }, { timeout: 30_000 });

      expect(await outcome.confirmed).toMatchObject(REFRESH);
      expect(await billed()).toEqual([{ seasonYear: SEASON_YEAR, charges: [] }]);
    });

    /** A confirm for the member once their age group owes nothing: no bill, only a NOT_REQUIRED row. */
    async function preparedExemptConfirm() {
      await prisma.membershipType.update({ where: { id: TYPE_ID }, data: { subscriptionBehavior: "BASED_ON_AGE_TIER" } });
      await prisma.member.update({ where: { id: MEMBER }, data: { ageTier: "CHILD" }, select: { id: true } });
      const preview = await billing.buildSubscriptionBillingPreview({
        seasonYear: SEASON_YEAR, decisionDate: new Date("2026-07-01T00:00:00.000Z"), memberIds: [MEMBER], yearEndMonth: YEAR_END_MONTH,
      });
      expect(preview).toMatchObject({ entries: [], exemptMemberIds: [MEMBER] });
      return () => billing.confirmSubscriptionBillingPreview({
        preview, expectedConfirmationToken: preview.confirmationToken, source: "ANNUAL_BATCH", confirmedByMemberId: OFFICER,
      });
    }

    it.each([
      ["NOT_REQUIRED", { status: "NOT_REQUIRED" }],
      ["PAID", MANUALLY_PAID],
    ] as const)("a member whose age group owes nothing: a %s row is kept as it is and nothing is billed", async (status, row) => {
      const confirm = await preparedExemptConfirm();

      const { id, outcome } = await whileAdding(row, confirm);

      expect(outcome).toBe("saved");
      expect(await seasonRows()).toMatchObject([{ id, status }]);
      expect(await billed()).toEqual([{ seasonYear: SEASON_YEAR, charges: [] }]);
    });

    it("a member whose age group owes nothing, with a row another writer is still changing: the confirm does not wait for it", async () => {
      await addRow({ status: "NOT_INVOICED" });
      const confirm = await preparedExemptConfirm();
      await prisma.$transaction(async (tx) => {
        await tx.memberSubscription.updateMany({ where: { memberId: MEMBER }, data: MANUALLY_PAID });
        expect(await settled(confirm())).toBe("saved");
      }, { timeout: 15_000 });

      expect(await seasonRows()).toMatchObject([{ status: "PAID" }]);
      expect(await billed()).toEqual([{ seasonYear: SEASON_YEAR, charges: [] }]);
    });

    it("a new lodge account's NOT_REQUIRED row: one already there is kept as it is", async () => {
      const { ensureDefaultSeasonSubscriptionForNewMember } = await import("@/lib/member-subscription-defaults");
      const { id, outcome } = await whileAdding(MANUALLY_PAID, () =>
        ensureDefaultSeasonSubscriptionForNewMember(prisma, { id: MEMBER, role: "LODGE" }, SEASON_YEAR));

      expect(outcome).toBe("saved");
      expect(await seasonRows()).toMatchObject([{ id, status: "PAID", manualPaymentNote: "Cash" }]);
    });
  });

  describe("a family is found already invoiced after the confirm drew up its bill (ALP-1303)", () => {
    const RELATIVE = `${PREFIX}relative`;
    const RELATIVE_TYPE = `${PREFIX}relative-type`;
    const FAMILY = `${PREFIX}family`;
    const INVOICE = { status: "UNPAID", xeroInvoiceId: `${PREFIX}family-invoice`, xeroInvoiceNumber: "INV-1303" } as const;

    /** The member is billed a family fee; their relative, on another membership type, is not in that charge. */
    beforeEach(async () => {
      await prisma.membershipAnnualFee.update({ where: { id: FEE_ID }, data: { billingBasis: "PER_FAMILY" }, select: { id: true } });
      await prisma.member.create({
        data: { id: RELATIVE, email: `${RELATIVE}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Family", lastName: "Relative", ageTier: "ADULT" },
        select: { id: true },
      });
      await prisma.membershipType.create({ data: { id: RELATIVE_TYPE, key: `${PREFIX}relative`, name: "Race 1303 Relative", subscriptionBehavior: "NOT_REQUIRED" } });
      await prisma.seasonalMembershipAssignment.create({ data: { memberId: RELATIVE, seasonYear: SEASON_YEAR, membershipTypeId: RELATIVE_TYPE } });
      await prisma.familyGroup.create({ data: { id: FAMILY, name: "Race 1303 family" } });
      const { id: billingMembershipId } = await prisma.familyGroupMember.create({ data: { familyGroupId: FAMILY, memberId: MEMBER }, select: { id: true } });
      await prisma.familyGroupMember.create({ data: { familyGroupId: FAMILY, memberId: RELATIVE } });
      await prisma.familyGroup.update({ where: { id: FAMILY }, data: { billingMembershipId } });
    });

    const linkInvoice = () => prisma.memberSubscription.create({ data: { memberId: RELATIVE, seasonYear: SEASON_YEAR, ...INVOICE }, select: { id: true } });
    const markFamily = () => prisma.familyGroupSeasonInvoiceMarker.create({ data: { familyGroupId: FAMILY, seasonYear: SEASON_YEAR, markedByMemberId: OFFICER } });
    const beforeAddingRow = ({ text, values }: { text: string; values: readonly unknown[] }) =>
      text.startsWith("INSERT") && text.includes('"MemberSubscription"') && values.includes(MEMBER);
    const beforeCharge = ({ text }: { text: string }) => text.startsWith("INSERT") && text.includes('"MembershipSubscriptionCharge"');

    /** Save `change` on another connection while the confirm, its preview already rebuilt, is held at `point`. */
    async function whileHeld(point: Parameters<typeof gates.hold>[1], change: () => Promise<unknown>) {
      const confirm = await preparedConfirm();
      const held = gates.hold("before", point);
      const outcome = settled(confirm());
      await held.reached;
      await change();
      held.release();
      return outcome;
    }

    const refreshed = () => billing.buildSubscriptionBillingPreview({
      seasonYear: SEASON_YEAR, decisionDate: new Date("2026-07-01T00:00:00.000Z"), memberIds: [MEMBER], yearEndMonth: YEAR_END_MONTH,
    });

    it.each([
      ["a relative the charge does not cover gains an invoice", linkInvoice],
      ["an officer marks the family as already invoiced", markFamily],
    ])("%s: the confirm bills nobody, and the refreshed bill leaves the family out", async (_what, change) => {
      const outcome = await whileHeld(beforeAddingRow, change);

      expect(outcome).toMatchObject({ name: "SubscriptionBillingError", message: "Billing preview changed; refresh and confirm the current preview." });
      expect(await billed()).toEqual([{ seasonYear: SEASON_YEAR, charges: [] }]);
      expect(await prisma.membershipSubscriptionCharge.count({ where: { recipientMemberId: owned } })).toBe(0);
      expect(await refreshed()).toMatchObject({ entries: [], alreadyInvoicedFamilies: [{ familyGroupId: FAMILY }] });
    });

    it("the payment a closed charge rested on is recorded again: the confirm bills nobody, and the refreshed bill leaves the family out", async () => {
      const paidThenReversed = await prisma.memberSubscription.create({ data: { memberId: RELATIVE, seasonYear: SEASON_YEAR, status: "NOT_INVOICED" }, select: { id: true } });
      const day = new Date("2026-06-01T00:00:00.000Z");
      await prisma.membershipSubscriptionCharge.create({
        data: {
          idempotencyKey: `${PREFIX}closed`, invoiceReference: `${PREFIX}closed`, seasonYear: SEASON_YEAR, source: "ANNUAL_BATCH", status: "NOT_REQUIRED",
          membershipTypeId: TYPE_ID, membershipTypeKey: `${PREFIX}required`, membershipTypeName: "Race 1253 Required", billingBasis: "PER_FAMILY", prorationRule: "NONE", annualAmountCents: FEE_CENTS, chargedAmountCents: FEE_CENTS,
          coveredMonths: 12, decisionDate: day, coverageStart: day, coverageEnd: day, familyGroupId: FAMILY, dueDays: 30,
          recipientMemberId: RELATIVE, recipientName: "Family Relative", recipientEmail: `${RELATIVE}@example.invalid`,
          coverage: { create: [{ subscriptionId: paidThenReversed.id, memberId: RELATIVE, memberName: "Family Relative", releasedAt: day, subscriptionStatusAtClose: "PAID" }] },
        },
      });

      const outcome = await whileHeld(beforeAddingRow, () => prisma.memberSubscription.update({ where: { id: paidThenReversed.id }, data: { status: "PAID" }, select: { id: true } }));

      expect(outcome).toMatchObject({ name: "SubscriptionBillingError", message: "Billing preview changed; refresh and confirm the current preview." });
      expect(await billed()).toEqual([{ seasonYear: SEASON_YEAR, charges: [] }]);
      expect(await refreshed()).toMatchObject({ entries: [] });
    });

    it("a relative billed on their own gains their own invoice: the family is still billed, once", async () => {
      await prisma.membershipType.update({ where: { id: RELATIVE_TYPE }, data: { subscriptionBehavior: "REQUIRED" } });
      await prisma.membershipAnnualFee.create({
        data: {
          id: `${PREFIX}relative-fee`, membershipTypeId: RELATIVE_TYPE, ageTier: null, amountCents: FEE_CENTS, billingBasis: "PER_MEMBER", prorationRule: "NONE",
          effectiveFrom: new Date("2026-04-01T00:00:00.000Z"),
        },
      });

      expect(await whileHeld(beforeAddingRow, linkInvoice)).toBe("saved");
      expect(await billed()).toEqual(BILLED_ONCE);
    });

    describe("under \"Age today\", a relative billed a part-season charge of their own (ALP-1330)", () => {
      const CHARGE = `${PREFIX}relative-charge`;
      const BIRTHDAY = new Date("2026-06-15T00:00:00.000Z");
      const AGE_TODAY = { requiredTypeAgeRule: "AGE_TIER_EXEMPTS", liabilityAgeSource: "CURRENT_AGE" } as const;
      let priorRule: Pick<MembershipLockoutSettings, "requiredTypeAgeRule" | "liabilityAgeSource"> | null = null;

      /** An exempt Child at the season's start, a Youth from their birthday, and no Child fee. */
      beforeEach(async () => {
        priorRule = await prisma.membershipLockoutSettings.findUnique({ where: { id: "default" }, select: { requiredTypeAgeRule: true, liabilityAgeSource: true } });
        await prisma.membershipLockoutSettings.upsert({ where: { id: "default" }, create: { id: "default", ...AGE_TODAY }, update: AGE_TODAY });
        const { getAgeTierSettingsStrict } = await import("@/lib/age-tier");
        const youth = (await getAgeTierSettingsStrict(prisma)).find(({ tier }) => tier === "YOUTH")!;
        await prisma.member.update({
          where: { id: RELATIVE }, data: { ageTier: "CHILD", dateOfBirth: new Date(`${SEASON_YEAR - youth.minAge}-06-15T00:00:00.000Z`) }, select: { id: true },
        });
        await prisma.membershipType.update({ where: { id: RELATIVE_TYPE }, data: { subscriptionBehavior: "BASED_ON_AGE_TIER" } });
        await prisma.membershipAnnualFee.create({
          data: {
            id: `${PREFIX}relative-fee`, membershipTypeId: RELATIVE_TYPE, ageTier: "YOUTH", amountCents: FEE_CENTS, billingBasis: "PER_MEMBER", prorationRule: "NONE",
            effectiveFrom: new Date("2026-04-01T00:00:00.000Z"),
          },
        });
        const row = await prisma.memberSubscription.create({ data: { memberId: RELATIVE, seasonYear: SEASON_YEAR, status: "NOT_INVOICED" }, select: { id: true } });
        await prisma.membershipSubscriptionCharge.create({
          data: {
            id: CHARGE, idempotencyKey: CHARGE, invoiceReference: CHARGE, seasonYear: SEASON_YEAR, source: "ANNUAL_BATCH", status: "QUEUED",
            membershipTypeId: RELATIVE_TYPE, membershipTypeKey: `${PREFIX}relative`, membershipTypeName: "Race 1303 Relative", billingBasis: "PER_MEMBER",
            prorationRule: "REMAINING_MONTHS_INCLUSIVE", annualAmountCents: FEE_CENTS, chargedAmountCents: 10_000, coveredMonths: 10,
            decisionDate: BIRTHDAY, coverageStart: BIRTHDAY, coverageEnd: new Date("2027-03-31T00:00:00.000Z"), dueDays: 30,
            recipientMemberId: RELATIVE, recipientName: "Family Relative", recipientEmail: `${RELATIVE}@example.invalid`,
            coverage: { create: [{ subscriptionId: row.id, memberId: RELATIVE, memberName: "Family Relative" }] },
          },
        });
      });

      afterEach(async () => {
        if (priorRule) await prisma.membershipLockoutSettings.update({ where: { id: "default" }, data: priorRule });
        else await prisma.membershipLockoutSettings.deleteMany({ where: { id: "default" } });
      });

      /** The writes that save a raised invoice, in one transaction as the invoice worker makes them. */
      const saveInvoice = (onCharge: string) => prisma.$transaction([
        prisma.membershipSubscriptionCharge.update({ where: { id: CHARGE }, data: { status: "INVOICE_CREATED", xeroInvoiceId: onCharge } }),
        prisma.memberSubscription.updateMany({ where: { memberId: RELATIVE }, data: INVOICE }),
      ]);

      it("their own invoice is saved while the confirm runs: the family is still billed, once", async () => {
        expect(await whileHeld(beforeAddingRow, () => saveInvoice(INVOICE.xeroInvoiceId))).toBe("saved");
        expect(await billed()).toEqual(BILLED_ONCE);
      });

      it("another invoice is linked to them while the confirm runs: nobody is billed, and the refreshed bill leaves the family out", async () => {
        const outcome = await whileHeld(beforeAddingRow, () => saveInvoice(`${PREFIX}own-invoice`));

        expect(outcome).toMatchObject({ name: "SubscriptionBillingError", message: "Billing preview changed; refresh and confirm the current preview." });
        expect(await billed()).toEqual([{ seasonYear: SEASON_YEAR, charges: [] }]);
        expect(await refreshed()).toMatchObject({ entries: [], alreadyInvoicedFamilies: [{ familyGroupId: FAMILY, holderBasisUnresolvable: true }] });
      });
    });

    it("a family on two family-billed types: one confirm still writes both charges", async () => {
      await prisma.membershipType.update({ where: { id: RELATIVE_TYPE }, data: { subscriptionBehavior: "REQUIRED" } });
      await prisma.membershipAnnualFee.create({
        data: {
          id: `${PREFIX}relative-fee`, membershipTypeId: RELATIVE_TYPE, ageTier: null, amountCents: FEE_CENTS, billingBasis: "PER_FAMILY", prorationRule: "NONE",
          effectiveFrom: new Date("2026-04-01T00:00:00.000Z"),
          components: { create: [{ label: "Subscription", amountCents: FEE_CENTS, prorate: false }] },
        },
      });
      const preview = await billing.buildSubscriptionBillingPreview({
        seasonYear: SEASON_YEAR, decisionDate: new Date("2026-07-01T00:00:00.000Z"), memberIds: [MEMBER, RELATIVE], yearEndMonth: YEAR_END_MONTH,
      });
      expect(preview.entries.map((entry) => entry.familyGroupId)).toEqual([FAMILY, FAMILY]);

      const confirmed = await billing.confirmSubscriptionBillingPreview({
        preview, expectedConfirmationToken: preview.confirmationToken, source: "ANNUAL_BATCH", confirmedByMemberId: OFFICER,
      });

      expect(confirmed.chargeIds).toHaveLength(2);
    });

    // What the second read does NOT close: it locks nothing, so an invoice saved
    // after it is not seen, exactly as one saved just after the confirm is not.
    it("the invoice is saved after the second read, as the charge is being added: the family is still billed", async () => {
      expect(await whileHeld(beforeCharge, linkInvoice)).toBe("saved");
      expect(await billed()).toEqual(BILLED_ONCE);
    });
  });
});
