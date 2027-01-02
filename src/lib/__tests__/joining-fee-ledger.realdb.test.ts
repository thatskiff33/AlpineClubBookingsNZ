/**
 * Real-PostgreSQL proof that a joining fee's Xero payments, its void and a later
 * officer invoice reach the money journal, once (ALP-1394, `INV-MONEY-063`).
 *
 * THE FAULT. Sam's $75.00 fee stayed owed after Xero held his payment; a fee invoiced
 * after the approval posted nothing; a schedule change billed $90.00 against a $75.00
 * debt; a merge let the kept member be charged twice; and a voided invoice could not
 * be raised again.
 *
 * WHAT IS REAL. The charge, the outbox worker, the webhook's invoice and payment reads,
 * the sweep, the merge, the money journal and the database. Xero is the stateful fake,
 * which answers a repeated idempotency key with its first answer, as Xero does.
 *
 * Ordinary Vitest runs skip the whole file. It owns its `race-1394-` rows. Journal rows
 * are append-only and stay.
 */
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readSubscriptionCensus } from "@/lib/member-money";
import { XeroFake } from "@/test/providers/xero-fake";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, untilBlockedBy } from "./support/race-lock-waits";
import { subscriptionJournalFixture } from "./support/subscription-journal-fixture";
import { randomTestTag } from "./support/random-test-tag";

vi.hoisted(() => {
  if (process.env.RUN_CONCURRENCY_RACE_TESTS === "1" && process.env.CONCURRENCY_RACE_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.CONCURRENCY_RACE_DATABASE_URL;
  }
});
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const PREFIX = `race-1394-${randomTestTag()}-`;
const TYPE = `${PREFIX}type`;
const schedule = { seasonYear: 2026, asOf: new Date("2026-07-01T00:00:00.000Z") };
const WEEK_AGO = new Date("2026-06-20T00:00:00.000Z");

let db: PrismaClient;
let charge: typeof import("@/lib/joining-fee-charge");
let later: typeof import("@/lib/joining-fee-later-charge");
let feeInvoice: typeof import("@/lib/joining-fee-invoice");
let receipts: typeof import("@/lib/subscription-xero-receipts");
let doors: typeof import("@/lib/member-money/doors");
let outbox: typeof import("@/lib/xero-operation-outbox");
let inboundInvoice: typeof import("@/lib/xero-inbound/invoice");
let inboundPayment: typeof import("@/lib/xero-inbound/payment");
let sweeper: typeof import("@/lib/xero-inbound/joining-fee-sweep");
let merge: typeof import("@/lib/member-merge");
let xeroOverride: typeof import("@/lib/xero-test-client-override");
let xeroTransport: (typeof import("@/test/providers/xero-transport"))["xeroTransport"];
let resetRateLimits: () => void;
let role: SuiteEnvironmentRoleDeclaration | undefined;
let priorModule: { xeroIntegration: boolean } | null = null;
let officer: string;
let feeScheduleId: string;
const fixture = subscriptionJournalFixture(PREFIX, () => db);
const { balance } = fixture;

(RUN ? describe : describe.skip)("a joining fee in the money journal — real PostgreSQL (ALP-1394)", { timeout: 30_000 }, () => {
  let fake: XeroFake;
  let transport: ReturnType<typeof xeroTransport>;

  async function joiner(over: { ageTier?: "NOT_APPLICABLE" } = {}) {
    const id = await fixture.member(over);
    await db.seasonalMembershipAssignment.create({ data: { memberId: id, seasonYear: 2026, membershipTypeId: TYPE } });
    const { contactID } = fake.createContact(id, id);
    await db.member.update({ where: { id }, data: { xeroContactId: contactID } });
    return id;
  }
  /** What an approval does with the fee, in its own transaction; `invoice` is false for "Do not raise invoice" with Xero off. */
  async function approve(memberId: string, { amountCents = null as number | null, invoice = true } = {}) {
    const journal = await doors.resolveSubscriptionMoneyPostingContext();
    return db.$transaction(async (tx) => {
      const resolved = await charge.resolveJoiningFeeCharge(memberId, { store: tx, amountCents, ...schedule });
      const fee = await charge.postJoiningFeeCharge(tx, journal, { memberId, fee: resolved, actorMemberId: officer, source: "APPROVAL", ...schedule });
      if (invoice) await outbox.enqueueXeroEntranceFeeInvoiceOperation(memberId, { createdByMemberId: officer, fee, store: tx });
      return fee;
    });
  }
  const runWorker = () => outbox.processQueuedXeroOutboxOperations({ limit: 50 });
  const invoiceLater = (memberId: string, amountCents?: number) => later.chargeJoiningFeeLater(memberId, { createdByMemberId: officer, amountCents });
  const feeOf = (id: string) => db.memberJoiningFeeCharge.findUniqueOrThrow({ where: { id } });
  const webhook = (invoiceId: string) => inboundInvoice.reconcileXeroInvoice(invoiceId, CLUB_FORMAT_TEST, { yearEndMonth: 3 });
  const paymentEvent = (paymentId: string) => inboundPayment.reconcileXeroPayment(paymentId, 3);
  const pay = (invoiceId: string, cents: number) => fake.payInvoice(randomUUID(), invoiceId, cents).paymentID;
  const sweep = () => sweeper.sweepJoiningFeeInvoices({ yearEndMonth: 3, minimumIntervalMs: 0 });
  const invoicesOf = (memberId: string) => fake.snapshot().invoices.filter((invoice) => invoice.reference?.includes(memberId));
  /** Approved, and its invoice raised. */
  async function invoiced() {
    const sam = await joiner();
    await approve(sam);
    await runWorker();
    return { sam, invoiceId: (await feeOf(sam)).xeroInvoiceId! };
  }
  async function voided(invoiceId: string) { fake.voidInvoice(invoiceId); await webhook(invoiceId); }
  /** As a release before this one left it: R19 and the member's link, and no row of the fee's own. */
  async function asOldRelease(memberId: string) {
    await db.xeroObjectLink.deleteMany({ where: { localModel: "MemberJoiningFeeCharge", localId: memberId } });
    await db.memberJoiningFeeCharge.delete({ where: { id: memberId } });
  }
  const mergeInto = async (masterId: string, loserId: string) => {
    const preview = await merge.buildMemberMergePreview({ masterId, loserId, actorMemberId: officer });
    return { preview, run: () => merge.executeMemberMerge({ masterId, loserId, actorMemberId: officer, previewToken: preview.previewToken, confirmationText: preview.confirmationPhrase }) };
  };
  const censusOf = async (...feeIds: string[]) => {
    const census = await db.$transaction((tx) => readSubscriptionCensus(tx, { since: new Date("2000-01-01T00:00:00Z") }), { timeout: 60_000 });
    const mine = <T extends { chargeId: string; kind: string; cents: number }>(rows: T[]) => rows.filter((row) => feeIds.includes(row.chargeId)).map((row) => [row.kind, row.cents]);
    return { faults: mine(census.faults), information: mine(census.information) };
  };
  const QUIET = { faults: [], information: [] };

  beforeAll(async () => {
    const url = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
    assertSafeRaceDbUrl(url, "joining fee ledger");
    process.env.DATABASE_URL = url;
    ({ prisma: db } = await import("@/lib/prisma"));
    charge = await import("@/lib/joining-fee-charge");
    later = await import("@/lib/joining-fee-later-charge");
    feeInvoice = await import("@/lib/joining-fee-invoice");
    receipts = await import("@/lib/subscription-xero-receipts");
    doors = await import("@/lib/member-money/doors");
    outbox = await import("@/lib/xero-operation-outbox");
    inboundInvoice = await import("@/lib/xero-inbound/invoice");
    inboundPayment = await import("@/lib/xero-inbound/payment");
    sweeper = await import("@/lib/xero-inbound/joining-fee-sweep");
    merge = await import("@/lib/member-merge");
    xeroOverride = await import("@/lib/xero-test-client-override");
    ({ xeroTransport } = await import("@/test/providers/xero-transport"));
    ({ resetXeroRateLimitStateForTests: resetRateLimits } = await import("@/lib/xero-api-client"));
    role = (await import("./helpers/environment-role")).declareEnvironmentRoleForSuite("non-production");
    (await import("@/lib/financial-year")).__setFinancialYearEndMonthForTesting(3);
    priorModule = await db.clubModuleSettings.findUnique({ where: { id: "default" }, select: { xeroIntegration: true } });
    await db.clubModuleSettings.upsert({ where: { id: "default" }, create: { id: "default", xeroIntegration: true }, update: { xeroIntegration: true }, select: { id: true } });
    officer = await fixture.member({ role: "ADMIN", canLogin: true, accessRoles: { create: { role: "ADMIN" } } });
    await db.membershipType.create({ data: { id: TYPE, key: TYPE, name: "ALP-1394 Required", subscriptionBehavior: "REQUIRED" } });
    feeScheduleId = (await db.joiningFee.create({ data: { membershipTypeId: TYPE, ageTier: null, amountCents: 7_500, effectiveFrom: new Date("2026-04-01T00:00:00Z") } })).id;
  }, 60_000);

  beforeEach(async () => {
    // Every suite on this database spends one frozen day's calls, and an earlier case's invoices are not in this fake.
    await db.xeroApiUsageDaily.deleteMany();
    await db.memberJoiningFeeCharge.updateMany({ where: { xeroInvoiceId: { not: null } }, data: { invoiceReadAt: new Date() } });
    fake = new XeroFake(`${PREFIX}${randomUUID().slice(0, 6)}-`);
    transport = xeroTransport(fake);
    xeroOverride.setXeroClientForTests(transport);
    resetRateLimits();
  });

  afterAll(async () => {
    xeroOverride?.resetXeroClientForTests();
    role?.restore();
    if (!db) return;
    expect(await fixture.faults()).toEqual([]);
    await db.xeroObjectLink.deleteMany({ where: { localId: { startsWith: PREFIX } } });
    await db.xeroSyncCursor.deleteMany({ where: { resourceType: "JOINING_FEE_INVOICE_SWEEP" } });
    await db.xeroSandboxContactContainment.deleteMany({ where: { xeroContactId: { startsWith: PREFIX } } });
    await db.xeroSyncOperation.deleteMany({ where: { localId: { startsWith: PREFIX } } });
    await db.memberJoiningFeeCharge.deleteMany({ where: { memberId: { startsWith: PREFIX } } });
    await fixture.cleanUp();
    if (priorModule) await db.clubModuleSettings.update({ where: { id: "default" }, data: priorModule, select: { id: true } });
    else await db.clubModuleSettings.deleteMany({ where: { id: "default" } });
  });

  it("$30.00 then $45.00 in Xero pay Sam's $75.00 fee, and a deleted $30.00 is owed again, once", async () => {
    const { sam, invoiceId } = await invoiced();
    expect([await balance(sam), await censusOf(sam)]).toEqual([7_500, QUIET]);
    const first = pay(invoiceId, 3_000);
    await webhook(invoiceId);
    expect(await balance(sam)).toBe(4_500);
    // The second is told of by its own event, and then by the invoice's.
    await paymentEvent(pay(invoiceId, 4_500));
    expect(await balance(sam)).toBe(0);
    await webhook(invoiceId);
    expect([await balance(sam), await censusOf(sam)]).toEqual([0, QUIET]);
    expect(await db.xeroObjectLink.count({ where: { localId: sam, role: "JOINING_FEE_PAYMENT", active: true } })).toBe(2);
    // A read never rewrites the fee's own links: one that began before a void would turn them back on.
    const links = () => db.xeroObjectLink.findMany({ where: { xeroObjectId: invoiceId }, orderBy: { id: "asc" }, select: { xeroObjectNumber: true } });
    await db.xeroObjectLink.updateMany({ where: { xeroObjectId: invoiceId }, data: { xeroObjectNumber: "as stamped" } });
    await webhook(invoiceId);
    expect(await links()).toEqual([{ xeroObjectNumber: "as stamped" }, { xeroObjectNumber: "as stamped" }]);
    fake.deletePayment(first);
    await paymentEvent(first);
    expect(await balance(sam)).toBe(3_000);
    await webhook(invoiceId);
    expect([await balance(sam), await censusOf(sam)]).toEqual([3_000, QUIET]);
    // Entered again in Xero.
    pay(invoiceId, 3_000);
    await webhook(invoiceId);
    expect(await balance(sam)).toBe(0);
  });

  it.each(["the invoice's next event", "the sweep"])("a payment the other's event recorded, then deleted with its own events lost, is owed again by %s", async (by) => {
    const { sam, invoiceId } = await invoiced();
    const [first, second] = [pay(invoiceId, 3_000), pay(invoiceId, 4_500)];
    await paymentEvent(first);
    expect([await balance(sam), await db.xeroObjectLink.count({ where: { xeroObjectId: second, role: "JOINING_FEE_PAYMENT", active: true } })]).toEqual([0, 1]);
    fake.deletePayment(second);
    if (by === "the sweep") {
      await db.memberJoiningFeeCharge.update({ where: { id: sam }, data: { invoiceReadAt: new Date("2026-06-03T00:00:00.000Z") } });
      await sweep();
    } else await webhook(invoiceId);
    expect([await balance(sam), await censusOf(sam)]).toEqual([4_500, QUIET]);
  });

  it("holds what was paid over the fee for the member, and puts it to a payment deleted since", async () => {
    const { sam, invoiceId } = await invoiced();
    const read = (payments: [string, number, string?][], currencyCode = "NZD") => feeInvoice.recordJoiningFeeInvoice({ tenantId: "t", invoice: { invoiceID: invoiceId, currencyCode,
      payments: payments.map(([name, amount, status = "AUTHORISED"]) => ({ paymentID: `${PREFIX}${name}`, amount, status, date: "2026-07-01" })) } as never });
    await read([["foreign", 75]], "AUD");
    expect(await balance(sam)).toBe(7_500);
    await read([["a", 50], ["b", 50]]);
    expect([await balance(sam), await censusOf(sam)]).toEqual([-2_500, { faults: [], information: [["CASH_HELD", 2_500]] }]);
    await read([["a", 50, "DELETED"], ["b", 50]]);
    expect([await balance(sam), await censusOf(sam)]).toEqual([2_500, QUIET]);
  });

  it("an officer's invoice after the approval records the debt with it, once, and its payment clears it", async () => {
    const sam = await joiner();
    const [one, two] = await Promise.all([invoiceLater(sam), invoiceLater(sam)]);
    expect(one.queueOperationId).toBe(two.queueOperationId);
    expect(await balance(sam)).toBe(7_500);
    await runWorker();
    const { xeroInvoiceId, source, createdByMemberId } = await feeOf(sam);
    expect([invoicesOf(sam).length, source, createdByMemberId]).toEqual([1, "LATER_INVOICE", officer]);
    expect((await invoiceLater(sam)).message).toContain("already linked");
    pay(xeroInvoiceId!, 7_500);
    await webhook(xeroInvoiceId!);
    expect([await balance(sam), await censusOf(sam)]).toEqual([0, QUIET]);
  });

  it("invoices the $75.00 charged after the schedule moves to $90.00, and refuses an officer's different amount", async () => {
    const sam = await joiner();
    await approve(sam, { invoice: false });
    await db.joiningFee.update({ where: { id: feeScheduleId }, data: { amountCents: 9_000 } });
    try {
      expect(await invoiceLater(sam, 9_000)).toMatchObject({ queueOperationId: null, message: expect.stringContaining("different amount") });
      await invoiceLater(sam);
      await runWorker();
    } finally { await db.joiningFee.update({ where: { id: feeScheduleId }, data: { amountCents: 7_500 } }); }
    expect([invoicesOf(sam).map((invoice) => invoice.totalCents), await balance(sam), await censusOf(sam)]).toEqual([[7_500], 7_500, QUIET]);
  });

  it("the sender bills the row's amount where an earlier release queued another", async () => {
    const sam = await joiner();
    await approve(sam);
    const op = await db.xeroSyncOperation.findFirstOrThrow({ where: { localId: sam } });
    await db.xeroSyncOperation.update({ where: { id: op.id }, data: { requestPayload: { ...(op.requestPayload as object), feeAmountCents: 9_000 } } });
    await runWorker();
    expect(invoicesOf(sam).map((invoice) => invoice.totalCents)).toEqual([7_500]);
  });

  it("an exempt member stays exempt whatever is asked for later", async () => {
    const school = await joiner({ ageTier: "NOT_APPLICABLE" });
    expect((await approve(school)).kind).toBe("exempt");
    await db.member.update({ where: { id: school }, data: { ageTier: "ADULT" } });
    expect((await invoiceLater(school, 5_000)).queueOperationId).toBeNull();
    expect([(await feeOf(school)).chargedCents, await balance(school), await censusOf(school)]).toEqual([null, 0, QUIET]);
  });

  it("paid, deleted, voided, raised again and paid: owed once throughout, and no old event changes it", async () => {
    const { sam, invoiceId: old } = await invoiced();
    const oldPayment = pay(old, 7_500);
    await webhook(old);
    const paidRead = { tenantId: transport.tenantId, invoice: { invoiceID: old, status: "PAID", currencyCode: "NZD", payments: [{ paymentID: oldPayment, amount: 75, status: "AUTHORISED", date: "2026-07-01" }] } as never };
    fake.deletePayment(oldPayment);
    await voided(old);
    expect([await balance(sam), (await feeOf(sam)).xeroInvoiceId, await censusOf(sam)]).toEqual([7_500, null, QUIET]);
    expect(await db.xeroObjectLink.findMany({ where: { xeroObjectId: old, active: true, xeroObjectType: "INVOICE" } })).toEqual([]);

    // Inside Xero's key window: no key has expired. The old invoice is read while the new one's reply is on its way.
    await invoiceLater(sam);
    const release = transport.holdReplyAfterApply("createInvoices");
    const sending = runWorker();
    await release.reached;
    await webhook(old);
    await feeInvoice.recordJoiningFeeInvoice(paidRead);
    release();
    await sending;
    const { xeroInvoiceId: fresh } = await feeOf(sam);
    expect(fresh).not.toBeNull();
    expect([fresh === old, await balance(sam)]).toEqual([false, 7_500]);
    const newPayment = pay(fresh!, 7_500);
    await webhook(fresh!);
    for (const late of [() => webhook(old), () => paymentEvent(oldPayment), () => feeInvoice.recordJoiningFeeInvoice(paidRead), () => webhook(fresh!), () => paymentEvent(newPayment)]) await late();
    expect([await balance(sam), (await feeOf(sam)).xeroInvoiceId, await censusOf(sam)]).toEqual([0, fresh, QUIET]);
    expect((await db.xeroObjectLink.findMany({ where: { localId: sam, xeroObjectType: "INVOICE", active: true } })).map((link) => link.xeroObjectId)).toEqual([fresh, fresh]);
  });

  it("a payment read that waited while its invoice was taken off the fee records nothing", async () => {
    const { sam, invoiceId } = await invoiced();
    let recording!: Promise<void>;
    await db.$transaction(async (tx) => {
      await doors.lockJoiningFeeCharges(tx, [sam]);
      recording = feeInvoice.recordJoiningFeeInvoice({ tenantId: transport.tenantId, invoice: { invoiceID: invoiceId, currencyCode: "NZD", payments: [{ paymentID: `${PREFIX}waited`, amount: 75, status: "AUTHORISED", date: "2026-07-01" }] } as never });
      await untilBlockedBy(db, [await backendPid(tx)]);
      await tx.memberJoiningFeeCharge.update({ where: { id: sam }, data: { xeroInvoiceId: null } });
    }, { timeout: 20_000 });
    await recording;
    expect(await balance(sam)).toBe(7_500);
  });

  it("a link to a voided invoice turned on again never names it as the fee's", async () => {
    const { sam, invoiceId } = await invoiced();
    await voided(invoiceId);
    await db.xeroObjectLink.updateMany({ where: { xeroObjectId: invoiceId, localModel: "Member" }, data: { active: true } });
    await invoiceLater(sam);
    await runWorker();
    expect([invoicesOf(sam).length, (await feeOf(sam)).xeroInvoiceId === invoiceId, await balance(sam)]).toEqual([2, false, 7_500]);
    expect(await db.xeroObjectLink.count({ where: { xeroObjectId: invoiceId, active: true } })).toBe(0);
    // Nor does a sender Xero answered with it again.
    await voided((await feeOf(sam)).xeroInvoiceId!);
    expect(await db.$transaction((tx) => feeInvoice.stampJoiningFeeInvoice(tx, sam, { id: invoiceId, number: null, url: null, metadata: {} }))).toBe("void");
    expect((await feeOf(sam)).xeroInvoiceId).toBeNull();
  });

  it("raises it again after a void the app was never told of, and after a second one", async () => {
    const { sam, invoiceId } = await invoiced();
    fake.voidInvoice(invoiceId);
    expect((await invoiceLater(sam)).queueOperationId).not.toBeNull();
    await runWorker();
    const second = (await feeOf(sam)).xeroInvoiceId!;
    await voided(second);
    await invoiceLater(sam);
    await runWorker();
    expect([new Set([invoiceId, second, (await feeOf(sam)).xeroInvoiceId]).size, invoicesOf(sam).length, await balance(sam)]).toEqual([3, 3, 7_500]);
  });

  it("an operation whose own invoice was voided before it was recorded as done makes no second one", async () => {
    const { sam, invoiceId } = await invoiced();
    await voided(invoiceId);
    const op = await db.xeroSyncOperation.findFirstOrThrow({ where: { localId: sam } });
    await db.xeroSyncOperation.update({ where: { id: op.id }, data: { status: "PENDING", completedAt: null, requestPayload: { queueType: "ENTRANCE_FEE_INVOICE", category: "ADULT", itemCode: null, feeAmountCents: 7_500 } } });
    await runWorker();
    expect([invoicesOf(sam).length, (await feeOf(sam)).xeroInvoiceId]).toEqual([1, null]);
  });

  it.each(["the invoice's own event", "the sweep"])("a fee an earlier release charged, invoiced and saw paid is put right by %s", async (by) => {
    const { sam, invoiceId } = await invoiced();
    pay(invoiceId, 7_500);
    await asOldRelease(sam);
    expect(await censusOf(sam)).toEqual({ faults: [], information: [["JOINING_FEE_WITHOUT_ROW", 7_500]] });
    if (by === "the sweep") await sweep(); else await webhook(invoiceId);
    expect(await feeOf(sam)).toMatchObject({ chargedCents: 7_500, source: "LEDGER", xeroInvoiceId: invoiceId });
    expect([await balance(sam), await censusOf(sam)]).toEqual([0, QUIET]);
  });

  it("the sweep reads a fee never read, still owed after a week, or with a payment found deleted, and no other", async () => {
    const [unread, owed, paid, retired] = [await invoiced(), await invoiced(), await invoiced(), await invoiced()];
    const [, , , gone] = [unread, owed, paid, retired].map(({ invoiceId }) => pay(invoiceId, 7_500));
    for (const fee of [paid, retired]) await webhook(fee.invoiceId);
    await db.memberJoiningFeeCharge.updateMany({ where: { id: { in: [owed.sam, paid.sam] } }, data: { invoiceReadAt: WEEK_AGO } });
    await db.memberJoiningFeeCharge.update({ where: { id: retired.sam }, data: { invoiceReadAt: new Date("2026-06-30T00:00:00Z") } });
    fake.deletePayment(gone!);
    await db.xeroObjectLink.updateMany({ where: { xeroObjectId: gone }, data: { active: false } });
    expect(await sweep()).toMatchObject({ read: 3, failed: 0 });
    expect(await Promise.all([unread, owed, paid, retired].map(({ sam }) => balance(sam)))).toEqual([0, 0, 0, 7_500]);
    expect((await feeOf(paid.sam)).invoiceReadAt).toEqual(WEEK_AGO);
    // Claimed, so the next cycle within six hours reads nothing.
    expect(await sweeper.sweepJoiningFeeInvoices({ yearEndMonth: 3 })).toMatchObject({ read: 0, skipped: true });
  });

  it("the census names a fee whose ledger entry, invoice or payment disagrees with its row", async () => {
    const { sam, invoiceId } = await invoiced();
    const payment = pay(invoiceId, 7_500);
    await webhook(invoiceId);
    const link = { localId: sam, role: "JOINING_FEE_INVOICE" };
    await db.xeroObjectLink.updateMany({ where: link, data: { metadata: { feeAmountCents: 9_000 } } });
    await db.xeroObjectLink.updateMany({ where: { xeroObjectId: payment }, data: { active: false } });
    expect((await censusOf(sam)).faults).toEqual([["JOINING_FEE_INVOICE_DRIFT", 1_500], ["DELETED_PAYMENT_STANDS", 7_500]]);
    await db.xeroObjectLink.updateMany({ where: link, data: { metadata: { feeAmountCents: 7_500 } } });
    await db.xeroObjectLink.updateMany({ where: { xeroObjectId: payment }, data: { active: true } });
    await db.memberJoiningFeeCharge.update({ where: { id: sam }, data: { chargedCents: 7_000 } });
    expect((await censusOf(sam)).faults).toEqual([["JOINING_FEE_AMOUNT_DRIFT", -500], ["JOINING_FEE_INVOICE_DRIFT", 500]]);
    await db.memberJoiningFeeCharge.update({ where: { id: sam }, data: { chargedCents: 7_500 } });
    await asOldRelease(sam);
    expect((await censusOf(sam)).faults).toEqual([["EVENT_WITHOUT_CHARGE", 7_500]]);
    await webhook(invoiceId);
    expect(await censusOf(sam)).toEqual(QUIET);
    const unposted = await joiner();
    await db.memberJoiningFeeCharge.create({ data: { id: unposted, memberId: unposted, chargedCents: 7_500, chargedAt: schedule.asOf, source: "APPROVAL" } });
    expect((await censusOf(unposted)).faults).toEqual([["JOINING_FEE_WITHOUT_EVENT", 7_500]]);
  });

  it("the copy-in's door posts an old fee and its payment once, on their own days", async () => {
    const sam = await joiner();
    const chargedAt = new Date("2025-08-01T00:00:00.000Z");
    const copyIn = async () => {
      const journal = await doors.resolveSubscriptionMoneyPostingContext();
      return db.$transaction(async (tx) => {
        const posted = await charge.recordPastJoiningFee(tx, journal, { memberId: sam, chargedCents: 6_000, chargedAt, invoice: { id: `${PREFIX}past`, number: "INV-1", url: null, metadata: { feeAmountCents: 6_000 } } });
        const read = await receipts.readChargeInvoicePayments(tx, "joining-fee", sam, { tenantId: "t", invoice: { invoiceID: `${PREFIX}past`, currencyCode: "NZD", payments: [{ paymentID: `${PREFIX}past-pay`, amount: 60, status: "AUTHORISED", date: "2025-08-20" }] } as never });
        await receipts.applyChargeInvoicePayments(tx, journal, read!);
        return posted;
      });
    };
    expect([await copyIn(), await copyIn()]).toEqual([true, false]);
    expect([await balance(sam), await censusOf(sam)]).toEqual([0, QUIET]);
    const days = await db.memberMoneyEvent.findMany({ where: { sourceIdentity: { in: [sam, `${PREFIX}past-pay`] }, kind: { in: ["CHARGE", "RECEIPT"] } }, orderBy: { effectiveDate: "asc" }, select: { effectiveDate: true } });
    expect(days.map((row) => row.effectiveDate.toISOString().slice(0, 10))).toEqual(["2025-08-01", "2025-08-20"]);
  });

  it("a merge carries the fee, so the kept member is not charged again, and its payment lands on them", async () => {
    const [kept, duplicate] = [await joiner(), await joiner()];
    await approve(duplicate);
    await runWorker();
    await asOldRelease(duplicate);
    await db.member.update({ where: { id: duplicate }, data: { xeroContactId: null } });
    await (await mergeInto(kept, duplicate)).run();
    const fee = await feeOf(duplicate);
    expect([fee.memberId, fee.xeroInvoiceId !== null, await balance(kept)]).toEqual([kept, true, 7_500]);
    expect((await approve(kept)).kind).toBe("already-invoiced");
    pay(fee.xeroInvoiceId!, 7_500);
    await webhook(fee.xeroInvoiceId!);
    expect([await balance(kept), await censusOf(duplicate, kept)]).toEqual([0, QUIET]);
  });

  it("a merge of two members with a fee warns, keeps both, and neither is invoiced again", async () => {
    const [kept, duplicate] = [await joiner(), await joiner()];
    for (const id of [kept, duplicate]) await approve(id, { invoice: false });
    const { preview, run } = await mergeInto(kept, duplicate);
    expect(preview.warnings.join(" ")).toContain("Both members have a joining fee recorded");
    await run();
    expect(await invoiceLater(kept)).toMatchObject({ queueOperationId: null, message: expect.stringContaining("two joining fees") });
    expect([await balance(kept), (await censusOf(kept, duplicate)).information]).toEqual([15_000, expect.arrayContaining([["TWO_JOINING_FEES", 7_500], ["TWO_JOINING_FEES", 7_500]])]);
  });

  it.each(["kept member", "duplicate"])("a merge never gives one member's old invoice, from before the ledger, to the other's fee: the %s has it", async (owner) => {
    const [kept, duplicate] = [await joiner(), await joiner()];
    const [old, charged] = owner === "duplicate" ? [duplicate, kept] : [kept, duplicate];
    const before = fake.createInvoice(randomUUID(), (await db.member.findUniqueOrThrow({ where: { id: old } })).xeroContactId!, 5_000).invoiceID;
    await db.xeroObjectLink.create({ data: { localModel: "Member", localId: old, xeroObjectType: "INVOICE", xeroObjectId: before, role: "ENTRANCE_FEE_INVOICE", metadata: { feeAmountCents: 5_000 } } });
    await db.xeroSyncOperation.create({ data: { direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "Member", localId: old, status: "SUCCEEDED", xeroObjectType: "INVOICE", xeroObjectId: before } });
    pay(before, 5_000);
    await approve(charged, { invoice: false });
    await (await mergeInto(kept, duplicate)).run();
    await webhook(before);
    await sweep();
    expect([await balance(kept), (await feeOf(charged)).xeroInvoiceId]).toEqual([7_500, null]);
    // One is linked to them already, so no other is raised: as before, an officer looks at it in Xero.
    expect((await invoiceLater(kept)).message).toContain("already linked");
  });

  it("nor when an operation already queued for the kept member's own fee finds that old invoice and raises none", async () => {
    const [kept, duplicate] = [await joiner(), await joiner()];
    const before = fake.createInvoice(randomUUID(), (await db.member.findUniqueOrThrow({ where: { id: duplicate } })).xeroContactId!, 5_000).invoiceID;
    await db.xeroObjectLink.create({ data: { localModel: "Member", localId: duplicate, xeroObjectType: "INVOICE", xeroObjectId: before, role: "ENTRANCE_FEE_INVOICE", metadata: { feeAmountCents: 5_000 } } });
    pay(before, 5_000);
    await approve(kept);
    await (await mergeInto(kept, duplicate)).run();
    await runWorker();
    expect(await db.xeroSyncOperation.findFirstOrThrow({ where: { localId: kept } })).toMatchObject({ status: "SUCCEEDED", xeroObjectId: before });
    await webhook(before);
    await sweep();
    expect([await balance(kept), (await feeOf(kept)).xeroInvoiceId]).toEqual([7_500, null]);
  });

  it("an invoice raised while its member was merged into one who has their own is still recorded", async () => {
    const [{ sam: kept }, duplicate] = [await invoiced(), await joiner()];
    await approve(duplicate);
    const release = transport.holdReplyAfterApply("createInvoices");
    const sending = runWorker();
    await release.reached;
    await (await mergeInto(kept, duplicate)).run();
    release();
    await sending;
    const { xeroInvoiceId } = await feeOf(duplicate);
    pay(xeroInvoiceId!, 7_500);
    await webhook(xeroInvoiceId!);
    expect([await balance(kept), (await censusOf(kept, duplicate)).faults]).toEqual([7_500, []]);
  });

  it("a payment being recorded and a merge wait for each other on the fee's row", async () => {
    const [{ sam: duplicate, invoiceId }, kept] = [await invoiced(), await joiner()];
    pay(invoiceId, 7_500);
    const { run } = await mergeInto(kept, duplicate);
    let merging!: Promise<unknown>;
    await db.$transaction(async (tx) => {
      await doors.lockJoiningFeeCharges(tx, [duplicate]);
      const pid = await backendPid(tx);
      merging = run();
      await untilBlockedBy(db, [pid]);
    }, { timeout: 20_000 });
    await Promise.all([merging, webhook(invoiceId)]);
    await webhook(invoiceId);
    expect([await balance(kept), await balance(duplicate), (await feeOf(duplicate)).memberId, (await censusOf(duplicate, kept)).faults]).toEqual([0, 0, kept, []]);
  });

  it("a fee charged while its member is being merged waits for the merge, then finds the fee the merge brought", async () => {
    const [kept, duplicate] = [await joiner(), await joiner()];
    await approve(duplicate, { invoice: false });
    const { run } = await mergeInto(kept, duplicate);
    let merging!: Promise<unknown>;
    let charging!: ReturnType<typeof invoiceLater>;
    await db.$transaction(async (tx) => {
      await doors.lockJoiningFeeCharges(tx, [duplicate]);
      const pid = await backendPid(tx);
      merging = run();
      const [mergePid] = await untilBlockedBy(db, [pid]);
      charging = invoiceLater(kept);
      // Unguarded, the charge commits here, beside the one the merge is bringing.
      await Promise.race([charging, untilBlockedBy(db, [mergePid!])]);
    }, { timeout: 20_000 });
    await merging;
    expect((await charging).queueOperationId).not.toBeNull();
    await runWorker();
    expect([await db.memberJoiningFeeCharge.count({ where: { memberId: kept } }), await balance(kept), invoicesOf(kept).length, await censusOf(kept, duplicate)]).toEqual([1, 7_500, 1, QUIET]);
  });

  it("a second fee charged after the preview refuses the merge until the officer has seen it", async () => {
    const [kept, duplicate] = [await joiner(), await joiner()];
    await approve(duplicate, { invoice: false });
    const { preview, run } = await mergeInto(kept, duplicate);
    expect(preview.warnings.join(" ")).not.toContain("Both members have a joining fee recorded");
    await invoiceLater(kept);
    await expect(run()).rejects.toMatchObject({ code: "preview_drift" });
    const again = await mergeInto(kept, duplicate);
    expect(again.preview.collisions).toContainEqual({ model: "MemberJoiningFeeCharge.member", resolution: "both kept, neither invoiced again", count: 2 });
    await again.run();
    // The sender's own check: the invoice was queued before the merge left two fees.
    await runWorker();
    expect([await balance(kept), invoicesOf(kept).length]).toEqual([15_000, 0]);
  });

  it("the sender raises nothing for a member recorded as exempt, whatever an earlier release queued", async () => {
    const sam = await joiner({ ageTier: "NOT_APPLICABLE" });
    await approve(sam);
    await db.member.update({ where: { id: sam }, data: { ageTier: "ADULT" } });
    await outbox.enqueueXeroEntranceFeeInvoiceOperation(sam, { createdByMemberId: officer, fee: { kind: "owed", feeAmountCents: 7_500, category: "ADULT" } });
    await runWorker();
    expect(invoicesOf(sam)).toEqual([]);
    expect((await db.xeroSyncOperation.findFirstOrThrow({ where: { localId: sam } })).responsePayload).toMatchObject({ reason: expect.stringContaining("recorded as exempt") });
    expect((await invoiceLater(sam)).message).toContain("recorded as exempt");
  });

  it("a member with only an exempt record can be deleted, and the record goes with them", async () => {
    const sam = await joiner({ ageTier: "NOT_APPLICABLE" });
    await approve(sam);
    const lifecycle = await import("@/lib/member-lifecycle-actions");
    const { request } = await lifecycle.createMemberDeleteRequest({ memberId: sam, requestedByMemberId: officer, reason: "Created twice" });
    const second = await fixture.member({ role: "ADMIN", canLogin: true, accessRoles: { create: { role: "ADMIN" } } });
    await lifecycle.reviewMemberDeleteRequest({ requestId: request.id, reviewedByMemberId: second, action: "approve", reviewNote: "Approved" });
    expect([await db.member.count({ where: { id: sam } }), await db.memberJoiningFeeCharge.count({ where: { id: sam } }), await censusOf(sam)]).toEqual([0, 0, QUIET]);
    await db.memberLifecycleActionRequest.deleteMany({ where: { id: request.id } });
  });

  it("a voided invoice an earlier release's worker linked again is turned off, and the fee is invoiced anew", async () => {
    const { sam, invoiceId } = await invoiced();
    await voided(invoiceId);
    // Xero answered that worker's repeated request with its first answer, so it wrote the member's link afresh.
    await db.xeroObjectLink.updateMany({ where: { xeroObjectId: invoiceId, localModel: "Member" }, data: { active: true, metadata: { feeAmountCents: 7_500 } } });
    expect((await invoiceLater(sam)).queueOperationId).not.toBeNull();
    await runWorker();
    const { xeroInvoiceId } = await feeOf(sam);
    expect([xeroInvoiceId !== null && xeroInvoiceId !== invoiceId, await db.xeroObjectLink.count({ where: { xeroObjectId: invoiceId, active: true } }), await balance(sam)]).toEqual([true, 0, 7_500]);
  });

  it("the census lists a fee whose invoice nobody can tell is its own, until its row names it", async () => {
    const { sam, invoiceId } = await invoiced();
    // The earlier release ran the operation twice, and the second run found the link.
    await asOldRelease(sam);
    await db.xeroSyncOperation.updateMany({ where: { localId: sam }, data: { responsePayload: { adopted: true, reason: feeInvoice.INVOICE_ALREADY_LINKED_REASON } } });
    pay(invoiceId, 7_500);
    await webhook(invoiceId);
    await sweep();
    expect([await balance(sam), await censusOf(sam)]).toEqual([7_500, { faults: [], information: [["JOINING_FEE_INVOICE_UNNAMED", 7_500]] }]);
    await db.$transaction((tx) => feeInvoice.stampJoiningFeeInvoice(tx, sam, { id: invoiceId, number: null, url: null, metadata: { feeAmountCents: 7_500 } }));
    await sweep();
    expect([await balance(sam), await censusOf(sam)]).toEqual([0, QUIET]);
  });

  it("an invoice one fee names is never recorded on another, nor a second one on a fee that names one", async () => {
    const [one, other] = [await invoiced(), await joiner()];
    await approve(other, { invoice: false });
    const stamp = (feeId: string, id: string) => db.$transaction((tx) => feeInvoice.stampJoiningFeeInvoice(tx, feeId, { id, number: null, url: null, metadata: {} }));
    expect([await stamp(other, one.invoiceId), await stamp(one.sam, `${PREFIX}second`)]).toEqual(["other", "other"]);
    expect([(await feeOf(other)).xeroInvoiceId, (await feeOf(one.sam)).xeroInvoiceId]).toEqual([null, one.invoiceId]);
  });

  it("says what would be refused before anything is made in Xero, and charges nothing", async () => {
    const sam = await joiner();
    await approve(sam, { invoice: false });
    expect(await later.joiningFeeLaterRefusal(sam, 9_000)).toContain("different amount");
    expect([await later.joiningFeeLaterRefusal(sam, 7_500), await later.joiningFeeLaterRefusal(sam, null), await later.joiningFeeLaterRefusal(await joiner(), 9_000)]).toEqual([null, null, null]);
    expect(await db.xeroSyncOperation.count({ where: { localId: sam } })).toBe(0);
  });

  it.each([408, 429, 503])("an invoice Xero answers with %i for every time stops that sweep, and no other after it", async (statusCode) => {
    const fees = [await invoiced(), await invoiced()];
    for (const { invoiceId } of fees) pay(invoiceId, 7_500);
    const balances = () => Promise.all(fees.map(({ sam }) => balance(sam)));
    transport.failBeforeApply("getInvoice", { statusCode });
    expect(await sweep()).toMatchObject({ read: 0, failed: 0 });
    expect(await balances()).toEqual([7_500, 7_500]);
    // The second sweep's first read is the other's; the one Xero never answers for is not asked about until tomorrow.
    expect(await sweep()).toMatchObject({ read: 1 });
    expect((await balances()).sort()).toEqual([0, 7_500]);
  });

  it("a paid fee is read again after four weeks, behind every fee still owed, so a deletion an earlier release saw is not lost", async () => {
    const { sam, invoiceId } = await invoiced();
    const payment = pay(invoiceId, 7_500);
    await webhook(invoiceId);
    fake.deletePayment(payment);
    await sweep();
    expect(await balance(sam)).toBe(0);
    await db.memberJoiningFeeCharge.update({ where: { id: sam }, data: { invoiceReadAt: new Date("2026-06-02T00:00:00Z") } });
    const owed = [];
    for (let i = 0; i < sweeper.MAX_JOINING_FEE_READS_PER_SWEEP; i++) owed.push(await invoiced());
    expect(await sweep()).toMatchObject({ read: 5 });
    expect((await feeOf(sam)).invoiceReadAt).toEqual(new Date("2026-06-02T00:00:00Z"));
    for (let i = 0; i < 2; i++) await sweep();
    expect([await balance(sam), await censusOf(sam)]).toEqual([7_500, QUIET]);
  });

  it("records nothing while the club's ledger is paused, and catches up afterwards", async () => {
    const { sam, invoiceId } = await invoiced();
    pay(invoiceId, 7_500);
    const settings = await db.clubFormatSettings.findUnique({ where: { id: "default" } });
    await db.clubFormatSettings.upsert({ where: { id: "default" }, create: { id: "default", currencyCode: "XAU", locale: "en-NZ" }, update: { currencyCode: "XAU" } });
    try {
      await webhook(invoiceId);
      expect([await balance(sam), (await feeOf(sam)).invoiceReadAt, await sweep()]).toEqual([7_500, null, { repaired: 0, read: 0, failed: 0, skipped: true }]);
    } finally {
      if (settings) await db.clubFormatSettings.update({ where: { id: "default" }, data: { currencyCode: settings.currencyCode } });
      else await db.clubFormatSettings.delete({ where: { id: "default" } });
    }
    await sweep();
    expect(await balance(sam)).toBe(0);
  });

  it("the sweep posts a fee charged while the ledger was paused, then the payment that waited for it", async () => {
    const paused = await joiner();
    const invoiceId = fake.createInvoice(randomUUID(), (await db.member.findUniqueOrThrow({ where: { id: paused } })).xeroContactId!, 7_500).invoiceID;
    // Read while nothing was owed in the journal, so its payment found no debt to pay.
    await db.memberJoiningFeeCharge.create({ data: { id: paused, memberId: paused, chargedCents: 7_500, chargedAt: schedule.asOf, source: "APPROVAL", createdByMemberId: officer, xeroInvoiceId: invoiceId, invoiceReadAt: new Date() } });
    pay(invoiceId, 7_500);
    expect((await censusOf(paused)).faults).toEqual([["JOINING_FEE_WITHOUT_EVENT", 7_500]]);
    await sweep();
    expect([await balance(paused), await censusOf(paused)]).toEqual([0, QUIET]);
  });

  it("an invoice Xero cannot answer for holds up no other, is asked about again in a day, and no deletion is forgotten", async () => {
    const [unread, other] = [await invoiced(), await invoiced()];
    for (const { invoiceId } of [unread, other]) pay(invoiceId, 7_500);
    transport.failBeforeApply("getInvoice", { statusCode: 404 });
    expect(await sweep()).toMatchObject({ failed: 1, read: 1 });
    const failed = (await feeOf(unread.sam)).invoiceReadAt! < (await feeOf(other.sam)).invoiceReadAt! ? [unread, other] : [other, unread];
    expect([await balance(failed[0]!.sam), (await feeOf(failed[0]!.sam)).invoiceReadAt, await balance(failed[1]!.sam)]).toEqual([7_500, new Date("2026-06-25T00:00:00.000Z"), 0]);
    // The other's payment is then found deleted, and its read fails too.
    const [{ xeroObjectId: gone }] = await db.xeroObjectLink.findMany({ where: { localId: failed[1]!.sam, role: "JOINING_FEE_PAYMENT" } });
    fake.deletePayment(gone);
    await db.xeroObjectLink.updateMany({ where: { xeroObjectId: gone }, data: { active: false } });
    transport.failBeforeApply("getInvoice", { statusCode: 404 });
    expect((await sweep()).failed).toBe(1);
    await sweep();
    expect(await balance(failed[1]!.sam)).toBe(7_500);
  });
});
