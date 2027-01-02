/**
 * Real-PostgreSQL proof of the member-money trial run's old subscription bills and
 * joining fees (#4521, Ledger M9 part 4a; `INV-MONEY-060` to `INV-MONEY-063`).
 *
 * THE CLAIM. A bill made before the ledger recorded bills, copied in by the trial,
 * comes to the same journal as the same history lived through the live doors: the
 * same amount in each account on each day. And the trial saves nothing.
 *
 * HOW EACH CASE IS BUILT. The same rows twice. On one set the live doors are
 * called step by step in the order the history happened, each in its own committed
 * transaction, each on its own day ("lived"). On the other nothing is posted, and
 * the trial copies it in ("old"). The invoices, payments, credit notes and voids
 * are the stateful fake Xero's; the old set's reach the trial the way the owner's
 * do, through `readOldInvoices` and its file.
 *
 * Ordinary Vitest runs skip the whole file. It needs the guarded, disposable
 * loopback PostgreSQL the race harness uses (#1881) and owns its `race-1421-`
 * rows. Journal rows are append-only and stay.
 *
 *   RUN_CONCURRENCY_RACE_TESTS=1 \
 *   CONCURRENCY_RACE_DATABASE_URL=postgresql://user:pass@127.0.0.1:55442/concurrency_race_1881 \
 *   pnpm exec vitest run src/lib/__tests__/member-money-back-post-subscriptions.realdb.test.ts
 */
import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { XeroFake } from "@/test/providers/xero-fake";
import type { MembershipOutcome } from "@/lib/member-money-back-post-subscriptions-report";
import type { OldInvoiceFile } from "@/lib/old-membership-invoice-read";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { subscriptionJournalFixture } from "./support/subscription-journal-fixture";

vi.hoisted(() => {
  if (process.env.RUN_CONCURRENCY_RACE_TESTS === "1" && process.env.CONCURRENCY_RACE_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.CONCURRENCY_RACE_DATABASE_URL;
  }
});
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);
/** The read of old invoices runs on the live site only; the harness may only ever declare a copy. So the read's own answer is given here, for the read alone. */
const liveSite = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/environment-role", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/environment-role");
  return { ...real, resolveEnvironmentRole: async (...args: Parameters<typeof real.resolveEnvironmentRole>) => (liveSite.on ? { ...(await real.resolveEnvironmentRole(...args)), role: "PRODUCTION" as const } : real.resolveEnvironmentRole(...args)) };
});

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
// The `x`: eight random digits after a hyphen read as a phone number, and the redactor then blanks the whole message.
const PREFIX = `race-1421-x${randomUUID().slice(0, 8)}-`;
type Tx = Prisma.TransactionClient;

let db: PrismaClient;
let trial: typeof import("@/lib/member-money-back-post-subscriptions");
let fees: typeof import("@/lib/member-money-back-post-joining-fees");
let reader: typeof import("@/lib/old-membership-invoice-read");
let doors: typeof import("@/lib/member-money/doors");
let postings: typeof import("@/lib/subscription-journal-postings");
let receipts: typeof import("@/lib/subscription-xero-receipts");
let settle: typeof import("@/lib/subscription-void-cover-settle");
let feeCharge: typeof import("@/lib/joining-fee-charge");
let feeInvoice: typeof import("@/lib/joining-fee-invoice");
let xeroOverride: typeof import("@/lib/xero-test-client-override");
let xeroTransport: (typeof import("@/test/providers/xero-transport"))["xeroTransport"];
let resetRateLimits: () => void;
let role: SuiteEnvironmentRoleDeclaration | undefined;
let priorConnection: { tenantId: string | null; expiresAt: Date } | null = null;
let priorSettings: { useFeeScheduleItemCodes: boolean; financialYearEndMonthOverride: number | null } | null = null;
const fixture = subscriptionJournalFixture(PREFIX, () => db);

const day = (date: string) => new Date(`${date}T01:00:00.000Z`);
class Back extends Error { constructor(readonly value: unknown) { super("back"); } }

(RUN ? describe : describe.skip)("old subscription bills and joining fees in the trial run — real PostgreSQL (#4521 part 4a)", { timeout: 60_000 }, () => {
  let fake: XeroFake;
  let transport: ReturnType<typeof xeroTransport>;
  let journal: Awaited<ReturnType<typeof doors.resolveSubscriptionMoneyPostingContext>>;

  /** What these members' entries come to: the net of each account on each day. */
  async function entries(client: Tx | PrismaClient, memberIds: string[]) {
    const lines = await client.memberMoneyLine.findMany({
      where: { journal: { lines: { some: { memberId: { in: memberIds } } } } }, select: { account: true, side: true, amountCents: true, journal: { select: { event: { select: { effectiveDate: true } } } } },
    });
    const net = new Map<string, number>();
    for (const line of lines) {
      const key = `${line.account} ${line.journal.event.effectiveDate.toISOString().slice(0, 10)}`;
      net.set(key, (net.get(key) ?? 0) + (line.side === "DEBIT" ? 1 : -1) * line.amountCents);
    }
    return Object.fromEntries([...net].filter(([, cents]) => cents !== 0).sort());
  }
  /** The same, whatever the day. */
  const byAccount = (dated: Record<string, number>) => {
    const sums: Record<string, number> = {};
    for (const [key, cents] of Object.entries(dated)) sums[key.split(" ")[0]!] = (sums[key.split(" ")[0]!] ?? 0) + cents;
    return Object.fromEntries(Object.entries(sums).filter(([, cents]) => cents !== 0));
  };

  /** One step of a lived history, committed on its own under the locks its live door holds. */
  const lived = (chargeIds: string[], step: (tx: Tx) => Promise<unknown>) => db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await doors.lockSubscriptionCharges(tx, chargeIds);
    await step(tx);
  });

  type Bill = Awaited<ReturnType<typeof fixture.charge>> & { id: string; invoiceId: string | null };
  /** A member with a Xero contact. */
  async function member() {
    const id = await fixture.member();
    const { contactID } = fake.createContact(id, id);
    await db.member.update({ where: { id }, data: { xeroContactId: contactID } });
    return { id, contact: contactID };
  }
  type Member = Awaited<ReturnType<typeof member>>;
  /** A bill made on `madeOn`, with its invoice in the fake Xero unless `invoiced` is false. */
  async function bill(recipient: Member, cents: number[], madeOn: string, options: { covered?: Member[]; invoiced?: boolean; over?: Partial<Prisma.MembershipSubscriptionChargeUncheckedCreateInput> } = {}): Promise<Bill> {
    const total = cents.reduce((sum, one) => sum + one, 0);
    const invoiceId = options.invoiced === false ? null : fake.createInvoice(randomUUID(), recipient.contact, total, `MEMSUB-${randomUUID().slice(0, 6)}`).invoiceID;
    const made = await fixture.charge(recipient.id, cents, { createdAt: day(madeOn), xeroInvoiceId: invoiceId, status: invoiceId ? "EMAILED" : "QUEUED", ...options.over }, (options.covered ?? [recipient]).map((one) => one.id));
    return { ...made, id: made.facts.chargeId, invoiceId };
  }
  const voidBill = async (one: Bill) => {
    if (one.invoiceId) fake.voidInvoice(one.invoiceId);
    await db.membershipSubscriptionCharge.update({ where: { id: one.id }, data: { status: "VOIDED" } });
    await db.membershipSubscriptionChargeCoverage.updateMany({ where: { chargeId: one.id, releasedAt: null }, data: { releasedAt: new Date() } });
  };
  const pay = (one: Bill, cents: number, on: string) => fake.payInvoice(randomUUID(), one.invoiceId!, cents, undefined, on);
  /** A cancellation's credit on the bill's invoice, in Xero and as the app records it. */
  async function cancellationCredit(one: Bill, recipient: Member, cents: number, on: string) {
    const note = fake.createCreditNote(randomUUID(), recipient.contact, cents);
    const allocation = fake.allocate(randomUUID(), note.creditNoteID, one.invoiceId!, cents);
    const participantId = `${PREFIX}p-${randomUUID().slice(0, 8)}`;
    await db.xeroObjectLink.create({ data: { localModel: "MemberSubscription", localId: one.subscriptionIds[0]!, xeroObjectType: "ALLOCATION", xeroObjectId: allocation.allocationID,
      role: "MEMBERSHIP_CANCELLATION_CREDIT_ALLOCATION", metadata: { participantId, invoiceId: one.invoiceId, amountCents: cents, creditNoteId: note.creditNoteID }, createdAt: day(on) } });
    return { participantId, cents, at: day(on) };
  }
  const markByHand = (subscriptionId: string, on: string) => db.memberSubscription.update({ where: { id: subscriptionId }, data: { status: "PAID", manuallyMarkedPaidAt: day(on), paidAt: day(on) } });

  // The lived doors.
  const r18 = (one: Bill, replaces: Bill[] = []) => lived([one.id, ...replaces.map((old) => old.id)], (tx) =>
    doors.postSubscriptionCharge(tx, doors.journalOnDay(journal, one.row.createdAt), { facts: one.facts, createdAt: one.row.createdAt, voidedChargeIds: replaces.map((old) => old.id) }));
  const xeroSays = async (one: Bill) => receipts.recordSubscriptionInvoicePayments({ tenantId: transport.tenantId, invoice: (await transport.xero.accountingApi.getInvoice(transport.tenantId, one.invoiceId!)).body.invoices![0]! });
  const letOff = (one: Bill, credit: { participantId: string; cents: number; at: Date }) => lived([one.id], (tx) =>
    doors.waiveSubscriptionCharge(tx, doors.journalOnDay(journal, credit.at), { chargeId: one.id, waiver: { kind: "cancellation", participantId: credit.participantId }, cents: credit.cents }));
  const marked = (one: Bill, subscriptionId: string) => lived([one.id], (tx) => postings.postManualSubscriptionReceiptWhenSettled(tx, journal, { subscriptionId, heldChargeIds: [one.id], marking: true }));

  /** The invoices as the owner's read on the live site gets them, through the fake. */
  async function readFile(): Promise<OldInvoiceFile> {
    liveSite.on = true;
    try {
      const read = await reader.readOldInvoices({ ids: await trial.listOldInvoiceIds(db), earlier: null, openSession: async () => transport, save: () => undefined, pause: async () => undefined });
      expect(read.stopped).toBe("done");
      return read.file;
    } finally {
      liveSite.on = false;
    }
  }
  /** One family's season copied in and rolled back: what it came to, and its entries before the rollback. */
  async function copyIn(chargeIds: string[], memberIds: string[], file: OldInvoiceFile | null) {
    const context = await trial.resolveMembershipTrialContext(db, file);
    try {
      await db.$transaction(async (tx) => {
        const outcome = await trial.postSeasonHistory(tx, [...chargeIds].sort(), context, () => undefined);
        throw new Back({ outcome, dated: await entries(tx, memberIds) });
      }, { timeout: 30_000 });
    } catch (error) {
      if (error instanceof Back) return error.value as { outcome: MembershipOutcome; dated: Record<string, number> };
      throw error;
    }
    throw new Error("saved");
  }
  /** The whole run for these members, as the command makes it. */
  const run = async (memberIds: string[], file: OldInvoiceFile | null) => (await trial.runMembershipTrial({ client: db, invoices: file, memberIds, pauseMs: 0 })).outcomes;

  /** Build the same history twice, live one, copy the other in, and expect the same entries on the same days. */
  async function sameAsLived<H extends { members: Member[]; bills: Bill[] }>(build: () => Promise<H>, live: (history: H) => Promise<unknown>, options: { file?: boolean } = {}) {
    const [there, old] = [await build(), await build()];
    await live(there);
    const livedEntries = await entries(db, there.members.map((one) => one.id));
    const oldMembers = old.members.map((one) => one.id);
    const copied = await copyIn(old.bills.map((one) => one.id), oldMembers, options.file === false ? null : await readFile());
    expect(copied.outcome, JSON.stringify(copied.outcome)).toMatchObject({ kind: "SEASON_READY" });
    expect(copied.dated).toEqual(livedEntries);
    // Nothing was saved.
    expect(await entries(db, oldMembers)).toEqual({});
    return { lived: livedEntries, outcome: copied.outcome as Extract<MembershipOutcome, { kind: "SEASON_READY" }>, old, there };
  }

  beforeAll(async () => {
    const url = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
    assertSafeRaceDbUrl(url, "old subscription bills trial");
    process.env.DATABASE_URL = url;
    ({ prisma: db } = await import("@/lib/prisma"));
    trial = await import("@/lib/member-money-back-post-subscriptions");
    fees = await import("@/lib/member-money-back-post-joining-fees");
    reader = await import("@/lib/old-membership-invoice-read");
    doors = await import("@/lib/member-money/doors");
    postings = await import("@/lib/subscription-journal-postings");
    receipts = await import("@/lib/subscription-xero-receipts");
    settle = await import("@/lib/subscription-void-cover-settle");
    feeCharge = await import("@/lib/joining-fee-charge");
    feeInvoice = await import("@/lib/joining-fee-invoice");
    xeroOverride = await import("@/lib/xero-test-client-override");
    ({ xeroTransport } = await import("@/test/providers/xero-transport"));
    ({ resetXeroRateLimitStateForTests: resetRateLimits } = await import("@/lib/xero-api-client"));
    role = (await import("./helpers/environment-role")).declareEnvironmentRoleForSuite("non-production");
    (await import("@/lib/financial-year")).__setFinancialYearEndMonthForTesting(3);
    priorConnection = await db.xeroConnection.findUnique({ where: { id: "default" }, select: { tenantId: true, expiresAt: true } });
    priorSettings = await db.membershipLockoutSettings.findUnique({ where: { id: "default" }, select: { useFeeScheduleItemCodes: true, financialYearEndMonthOverride: true } });
    await db.membershipLockoutSettings.upsert({ where: { id: "default" }, create: { id: "default", useFeeScheduleItemCodes: false, financialYearEndMonthOverride: 3 }, update: { useFeeScheduleItemCodes: false, financialYearEndMonthOverride: 3 } });
    await db.xeroAccountMapping.upsert({ where: { key: "subscriptionIncome" }, create: { key: "subscriptionIncome", code: "203" }, update: {} });
    journal = await doors.resolveSubscriptionMoneyPostingContext();
  }, 60_000);

  beforeEach(async () => {
    fake = new XeroFake(`${PREFIX}${randomUUID().slice(0, 6)}-`);
    transport = xeroTransport(fake);
    xeroOverride.setXeroClientForTests(transport);
    resetRateLimits();
    await db.xeroConnection.upsert({ where: { id: "default" }, create: { id: "default", tenantId: transport.tenantId, expiresAt: day("2030-01-01") }, update: { tenantId: transport.tenantId } });
  });

  afterAll(async () => {
    xeroOverride?.resetXeroClientForTests();
    role?.restore();
    if (!db) return;
    expect(await fixture.faults()).toEqual([]);
    if (priorConnection) await db.xeroConnection.update({ where: { id: "default" }, data: priorConnection });
    else await db.xeroConnection.deleteMany({ where: { id: "default" } });
    if (priorSettings) await db.membershipLockoutSettings.update({ where: { id: "default" }, data: priorSettings });
    const rows = (await db.memberSubscription.findMany({ where: { memberId: { startsWith: PREFIX } }, select: { id: true } })).map((row) => row.id);
    await db.xeroObjectLink.deleteMany({ where: { OR: [{ localId: { in: rows } }, { localId: { startsWith: PREFIX } }] } });
    await db.xeroSyncOperation.deleteMany({ where: { OR: [{ localId: { in: rows } }, { localId: { startsWith: PREFIX } }] } });
    await fixture.cleanUp();
  }, 60_000);

  describe("a bill with a Xero invoice, in each state Xero can hold it", () => {
    it("a whole family on one $300.00 bill, paid in full: billed once to its recipient, received once", async () => {
      const { outcome } = await sameAsLived(async () => {
        const [sam, kim, mia] = [await member(), await member(), await member()];
        const family = await bill(sam, [30_000], "2026-04-10", { covered: [sam, kim, mia] });
        pay(family, 30_000, "2026-05-20");
        await db.memberSubscription.updateMany({ where: { id: { in: family.subscriptionIds } }, data: { status: "PAID", xeroInvoiceId: family.invoiceId } });
        return { members: [sam, kim, mia], bills: [family] };
      }, async ({ bills: [family] }) => { await r18(family!); await xeroSays(family!); });
      expect(outcome.money).toEqual({ billedCents: 30_000, receivedCents: 30_000, takenOffCents: 0, owingCents: 0, heldCents: 0 });
    });

    it("unpaid: billed and owed; part paid in two payments: each on the day Xero gives it", async () => {
      const unpaid = await sameAsLived(async () => { const sam = await member(); return { members: [sam], bills: [await bill(sam, [11_500], "2026-04-10")] }; }, ({ bills: [one] }) => r18(one!));
      expect(unpaid.outcome.money).toMatchObject({ billedCents: 11_500, receivedCents: 0, owingCents: 11_500 });
      const part = await sameAsLived(async () => {
        const sam = await member();
        const one = await bill(sam, [7_000, 4_500], "2026-04-10");
        pay(one, 3_000, "2026-04-20");
        pay(one, 2_000, "2026-05-03");
        return { members: [sam], bills: [one] };
      }, async ({ bills: [one] }) => { await r18(one!); await xeroSays(one!); });
      expect(part.outcome.money).toMatchObject({ billedCents: 11_500, receivedCents: 5_000, owingCents: 6_500 });
      expect(part.lived).toMatchObject({ "BANK 2026-04-20": 3_000, "BANK 2026-05-03": 2_000 });
    });

    it("part paid and the rest let off by a cancellation: nothing left owing, whichever came first", async () => {
      const { outcome, lived: entriesLived } = await sameAsLived(async () => {
        const sam = await member();
        const one = await bill(sam, [9_200], "2026-04-10");
        pay(one, 5_000, "2026-04-20");
        return { members: [sam], bills: [one], credit: await cancellationCredit(one, sam, 4_200, "2026-06-05") };
      }, async ({ bills: [one], credit }) => { await r18(one!); await letOff(one!, credit); await xeroSays(one!); });
      expect(outcome.money).toEqual({ billedCents: 9_200, receivedCents: 5_000, takenOffCents: 4_200, owingCents: 0, heldCents: 0 });
      expect(entriesLived).toMatchObject({ "BANK 2026-04-20": 5_000, "MEMBER_RECEIVABLE 2026-06-05": -4_200 });
    });

    it("voided and billed again, part paid, the rest let off: the season is owed once (the plan's example)", async () => {
      const { outcome } = await sameAsLived(async () => {
        const sam = await member();
        const first = await bill(sam, [11_500], "2026-04-10");
        await voidBill(first);
        const second = await bill(sam, [7_000, 2_200], "2026-06-10");
        pay(second, 5_000, "2026-06-20");
        return { members: [sam], bills: [first, second], credit: await cancellationCredit(second, sam, 4_200, "2026-06-25") };
      }, async ({ bills: [first, second], credit }) => { await r18(first!); await r18(second!, [first!]); await xeroSays(second!); await letOff(second!, credit); });
      expect(outcome.money).toEqual({ billedCents: 20_700, receivedCents: 5_000, takenOffCents: 15_700, owingCents: 0, heldCents: 0 });
    });

    it("voided and nobody billed again: the debt stands, as the 10 November decision leaves it, and is said", async () => {
      const { outcome } = await sameAsLived(async () => {
        const sam = await member();
        const one = await bill(sam, [11_500], "2026-04-10");
        await voidBill(one);
        return { members: [sam], bills: [one] };
      }, async ({ bills: [one] }) => { await r18(one!); await xeroSays(one!); });
      expect(outcome).toMatchObject({ money: { owingCents: 11_500 }, notes: [{ kind: "VOIDED_DEBT_STANDS", cents: 11_500 }] });
    });

    it("a payment deleted in Xero is not received; a bill Xero has deleted is read as a void", async () => {
      const { outcome, old } = await sameAsLived(async () => {
        const sam = await member();
        const one = await bill(sam, [11_500], "2026-04-10");
        fake.deletePayment(pay(one, 11_500, "2026-04-20").paymentID);
        pay(one, 4_000, "2026-05-01");
        return { members: [sam], bills: [one] };
      }, async ({ bills: [one] }) => { await r18(one!); await xeroSays(one!); });
      expect(outcome.money).toMatchObject({ receivedCents: 4_000, owingCents: 7_500 });
      // The fake has no deleted invoice, so the file says it: Xero lists no payment on one.
      const file = await readFile();
      const entry = file.invoices[old.bills[0]!.invoiceId!] as { invoice: Record<string, unknown> };
      Object.assign(entry.invoice, { status: "DELETED", payments: [], amountPaid: 0 });
      const deleted = await copyIn([old.bills[0]!.id], [old.members[0]!.id], file);
      expect(deleted.outcome).toMatchObject({ kind: "SEASON_READY", money: { billedCents: 11_500, receivedCents: 0, owingCents: 11_500 } });
    });

    it("credited in Xero with no record here, in part or in full, or by an overpayment: listed, never posted", async () => {
      const sam = await member();
      const part = await bill(sam, [11_500], "2026-04-10");
      fake.allocate(randomUUID(), fake.createCreditNote(randomUUID(), sam.contact, 1_500).creditNoteID, part.invoiceId!, 1_500);
      const kim = await member();
      const whole = await bill(kim, [11_500], "2026-04-10");
      fake.allocate(randomUUID(), fake.createCreditNote(randomUUID(), kim.contact, 11_500).creditNoteID, whole.invoiceId!, 11_500);
      const mia = await member();
      const overpaid = await bill(mia, [11_500], "2026-04-10");
      fake.allocateCashCredit(randomUUID(), fake.createCashCredit(randomUUID(), "OVERPAYMENT", mia.contact, 11_500, "2026-04-15").cashCreditID, overpaid.invoiceId!, 11_500);
      const outcomes = await run([sam.id, kim.id, mia.id], await readFile());
      expect(outcomes.map((outcome) => [outcome.kind, "reason" in outcome && outcome.reason])).toEqual(Array(3).fill(["SEASON_LEFT_OUT", "CREDITED_IN_XERO"]));
      expect(JSON.stringify(outcomes[0])).toContain("$15.00 credited");
    });

    it("a payment with no day in Xero: listed, never dated by the run", async () => {
      const sam = await member();
      const one = await bill(sam, [11_500], "2026-04-10");
      fake.payInvoice(randomUUID(), one.invoiceId!, 5_000);
      expect(await run([sam.id], await readFile())).toMatchObject([{ kind: "SEASON_LEFT_OUT", reason: "PAYMENT_DAY_UNKNOWN", billedCents: 11_500 }]);
    });

    it("an invoice for another amount than the bill: listed with both amounts", async () => {
      const sam = await member();
      const one = await bill(sam, [11_500], "2026-04-10");
      const other = fake.createInvoice(randomUUID(), sam.contact, 9_000);
      await db.membershipSubscriptionCharge.update({ where: { id: one.id }, data: { xeroInvoiceId: other.invoiceID } });
      const [outcome] = await run([sam.id], await readFile());
      expect(outcome).toMatchObject({ kind: "SEASON_LEFT_OUT", reason: "INVOICE_AMOUNT_DIFFERS" });
      expect(JSON.stringify(outcome)).toMatch(/\$90\.00 in Xero and \$115\.00 on record/);
    });

    it("with no file, or an invoice the file does not hold: paid in Xero, amount not held; a read that failed lists its bill", async () => {
      const sam = await member();
      const one = await bill(sam, [11_500], "2026-04-10");
      pay(one, 11_500, "2026-04-20");
      expect(await run([sam.id], null)).toMatchObject([{ kind: "SEASON_LEFT_OUT", reason: "AMOUNT_NOT_HELD", detail: expect.stringContaining("paid in Xero, amount not held") }]);
      const file = await readFile();
      const kim = await member();
      await bill(kim, [11_500], "2026-04-10");
      expect(await run([kim.id], file)).toMatchObject([{ kind: "SEASON_LEFT_OUT", reason: "AMOUNT_NOT_HELD", detail: expect.stringContaining("linked after the file was made") }]);
      file.invoices[one.invoiceId!] = { state: "not-read", readAt: "2027-01-02T03:04:05.000Z", reason: "Xero answered 500" };
      expect(await run([sam.id], file)).toMatchObject([{ kind: "SEASON_LEFT_OUT", reason: "AMOUNT_NOT_HELD", detail: expect.stringContaining("Xero answered 500") }]);
    });

    it("refuses a file read from another Xero organisation, before anything is tried", async () => {
      const file = await readFile();
      await expect(trial.runMembershipTrial({ client: db, invoices: { ...file, tenantId: "another-organisation" }, memberIds: ["nobody"] })).rejects.toThrow(/another Xero organisation/);
    });
  });

  describe("bills the app settled itself", () => {
    it("made in the app only: owed with no file needed; marked paid by hand: cash on the day of the mark", async () => {
      const appOnly = await sameAsLived(async () => {
        const sam = await member();
        return { members: [sam], bills: [await bill(sam, [11_500], "2026-04-10", { invoiced: false, over: { appOnly: true, status: "QUEUED" } })] };
      }, ({ bills: [one] }) => r18(one!), { file: false });
      expect(appOnly.outcome.money).toMatchObject({ billedCents: 11_500, owingCents: 11_500 });
      const byHand = await sameAsLived(async () => {
        const sam = await member();
        const one = await bill(sam, [11_500], "2026-04-10", { invoiced: false, over: { appOnly: true } });
        await markByHand(one.subscriptionIds[0]!, "2026-05-12");
        return { members: [sam], bills: [one] };
      }, async ({ bills: [one] }) => { await r18(one!); await marked(one!, one!.subscriptionIds[0]!); }, { file: false });
      expect(byHand.outcome.money).toMatchObject({ receivedCents: 11_500, owingCents: 0 });
      expect(byHand.lived).toMatchObject({ "CASH 2026-05-12": 11_500 });
    });

    it("a Xero bill marked paid by hand, its invoice never paid: the mark's cash pays it", async () => {
      const { outcome } = await sameAsLived(async () => {
        const sam = await member();
        const one = await bill(sam, [11_500], "2026-04-10");
        await markByHand(one.subscriptionIds[0]!, "2026-05-12");
        return { members: [sam], bills: [one] };
      }, async ({ bills: [one] }) => { await r18(one!); await xeroSays(one!); await marked(one!, one!.subscriptionIds[0]!); });
      expect(outcome.money).toMatchObject({ receivedCents: 11_500, owingCents: 0 });
    });

    it("closed as already paid after a mark by hand: nothing owed, and the cash held, as the mark then the close left it", async () => {
      const { outcome, lived: entriesLived } = await sameAsLived(async () => {
        const sam = await member();
        const one = await bill(sam, [11_500], "2026-04-10", { invoiced: false, over: { status: "NOT_REQUIRED" } });
        await markByHand(one.subscriptionIds[0]!, "2026-05-01");
        await db.membershipSubscriptionChargeCoverage.updateMany({ where: { chargeId: one.id }, data: { releasedAt: day("2026-05-10"), subscriptionStatusAtClose: "PAID" } });
        return { members: [sam], bills: [one] };
      }, async ({ bills: [one] }) => {
        await r18(one!);
        // As it happened: the mark paid the bill, then the officer closed it.
        await lived([one!.id], (tx) => doors.postSubscriptionManualReceipt(tx, journal, { chargeId: one!.id, paidAt: day("2026-05-01") }));
        await lived([one!.id], (tx) => doors.closeSubscriptionCharge(tx, doors.journalOnDay(journal, day("2026-05-10")), { chargeId: one!.id }));
      }, { file: false });
      expect(outcome).toMatchObject({ money: { billedCents: 11_500, receivedCents: 11_500, takenOffCents: 11_500, owingCents: 0, heldCents: 11_500 }, notes: [{ kind: "CASH_HELD", cents: 11_500 }] });
      expect(entriesLived).toMatchObject({ "CASH 2026-05-01": 11_500 });
    });

    it("an age-group change: its credit on the season bill on the day the note was recorded, and its top-up bill with its own payment", async () => {
      const { outcome } = await sameAsLived(async () => {
        const sam = await member();
        const season = await bill(sam, [11_500], "2026-04-10");
        const credit = fake.createCreditNote(randomUUID(), sam.contact, 3_000);
        fake.allocate(randomUUID(), credit.creditNoteID, season.invoiceId!, 3_000);
        const adjustment = (one: Partial<Prisma.MemberSubscriptionAgeUpAdjustmentUncheckedCreateInput> & { id: string; memberSubscriptionId: string; memberId: string; kind: "CREDIT" | "TOP_UP" }) => db.memberSubscriptionAgeUpAdjustment.create({ data: {
          seasonYear: 2026, ageUpDate: day("2026-06-01"), fromAgeTier: "YOUTH", toAgeTier: "ADULT", coveredMonths: 6, fromAnnualCents: 11_500, toAnnualCents: 8_500, amountCents: 3_000, description: "Age-group change", seasonChargeId: season.id, ...one } });
        const creditId = `${PREFIX}a-${randomUUID().slice(0, 8)}`;
        await adjustment({ id: creditId, memberSubscriptionId: season.subscriptionIds[0]!, memberId: sam.id, kind: "CREDIT", status: "CREDITED_ON_INVOICE", creditInvoiceId: season.invoiceId, creditInvoiceAmountCents: 3_000, xeroCreditNoteId: credit.creditNoteID });
        await db.xeroObjectLink.create({ data: { localModel: "MemberSubscriptionAgeUpAdjustment", localId: creditId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: credit.creditNoteID, role: "AGE_UP_CREDIT_NOTE", createdAt: day("2026-06-03") } });
        // Another member's top-up, joined to this season bill by the change.
        const kim = await member();
        const kimRow = await db.memberSubscription.create({ data: { memberId: kim.id, seasonYear: 2026, status: "UNPAID" } });
        const topUp = await bill(kim, [2_000], "2026-06-04", { covered: [] });
        pay(topUp, 2_000, "2026-06-09");
        await adjustment({ id: `${PREFIX}a-${randomUUID().slice(0, 8)}`, memberSubscriptionId: kimRow.id, memberId: kim.id, kind: "TOP_UP", status: "PENDING", chargeId: topUp.id });
        return { members: [sam, kim], bills: [season, topUp], creditId };
      }, async ({ bills: [season, topUp], creditId }) => {
        await r18(season!);
        await lived([season!.id], (tx) => doors.waiveSubscriptionCharge(tx, doors.journalOnDay(journal, day("2026-06-03")), { chargeId: season!.id, waiver: { kind: "age-up-credit", adjustmentId: creditId }, cents: 3_000 }));
        await r18({ ...topUp!, facts: { ...topUp!.facts, coveredSubscriptionIds: [] } });
        await xeroSays(topUp!);
      });
      expect(outcome).toMatchObject({ chargeIds: expect.arrayContaining([]), money: { billedCents: 13_500, receivedCents: 2_000, takenOffCents: 3_000, owingCents: 8_500 } });
      expect(outcome.chargeIds).toHaveLength(2);
    });

    it("a bill whose recipient was changed by a member merge: posted to the member who holds it now", async () => {
      const { outcome } = await sameAsLived(async () => {
        const [kept, gone] = [await member(), await member()];
        const one = await bill(gone, [11_500], "2026-04-10");
        pay(one, 11_500, "2026-04-20");
        await db.membershipSubscriptionCharge.update({ where: { id: one.id }, data: { recipientMemberId: kept.id } });
        return { members: [kept, gone], bills: [{ ...one, facts: { ...one.facts, recipientMemberId: kept.id } }] };
      }, async ({ bills: [one] }) => { await r18(one!); await xeroSays(one!); });
      expect(outcome.money).toMatchObject({ billedCents: 11_500, receivedCents: 11_500, owingCents: 0 });
    });
  });

  describe("a voided bill, and what took its place", () => {
    it("the newer bill is already in the journal: the old voided one is taken out when it is copied in, or $115.00 would be owed again", async () => {
      const build = async () => {
        const sam = await member();
        const first = await bill(sam, [11_500], "2026-04-10");
        await voidBill(first);
        const second = await bill(sam, [9_200], "2026-06-10");
        return { members: [sam], bills: [first, second] };
      };
      const [there, old] = [await build(), await build()];
      await r18(there.bills[0]!);
      await r18(there.bills[1]!, [there.bills[0]!]);
      // The ledger began between the two bills: only the newer one was posted, and it found nothing to take out.
      await r18(old.bills[1]!, [old.bills[0]!]);
      const copied = await copyIn(old.bills.map((one) => one.id), [old.members[0]!.id], await readFile());
      expect(copied.outcome).toMatchObject({ kind: "SEASON_READY", money: { billedCents: 20_700, takenOffCents: 11_500, owingCents: 9_200 } });
      expect(copied.dated).toEqual(await entries(db, [there.members[0]!.id]));
    });

    it("a past season's voided duplicate that the family's invoice covers is cleared, as the live look clears one; with no file it stays owed", async () => {
      const build = async () => {
        const sam = await member();
        const duplicate = await bill(sam, [11_500], "2025-04-10", { over: { seasonYear: 2025, coverageStart: new Date("2025-04-01"), coverageEnd: new Date("2026-03-31") } });
        await db.memberSubscription.update({ where: { id: duplicate.subscriptionIds[0]! }, data: { seasonYear: 2025 } });
        await voidBill(duplicate);
        const { body } = await transport.xero.accountingApi.createInvoices(transport.tenantId, { invoices: [{
          type: "ACCREC", status: "AUTHORISED", contact: { contactID: sam.contact }, date: "2025-06-20", dueDate: "2025-07-20", lineAmountTypes: "NoTax", reference: "Family subscription",
          lineItems: [{ quantity: 1, unitAmount: 300, accountCode: "203", description: "Family membership subscription" }],
        }] } as never, undefined, undefined, randomUUID());
        await db.memberSubscription.update({ where: { id: duplicate.subscriptionIds[0]! }, data: { xeroInvoiceId: body.invoices![0]!.invoiceID!, status: "UNPAID" } });
        return { members: [sam], bills: [duplicate] };
      };
      const { outcome, old } = await sameAsLived(build, async ({ bills: [duplicate] }) => {
        await r18(duplicate!);
        await xeroSays(duplicate!);
        // The live rule, reading the fake Xero: what the daily look would do if it looked at past seasons.
        await settle.settleVoidedChargesOfRow({ id: duplicate!.subscriptionIds[0]! });
      });
      expect(outcome).toMatchObject({ seasonYear: 2025, money: { billedCents: 11_500, takenOffCents: 11_500, owingCents: 0 }, notes: [] });
      const unread = await copyIn([old.bills[0]!.id], [old.members[0]!.id], null);
      expect(unread.outcome).toMatchObject({ kind: "SEASON_LEFT_OUT", reason: "AMOUNT_NOT_HELD" });
    });

    it("a voided bill that holds a hand mark's cash, then billed again: the newer bill is not posted, and the whole family's season is left out", async () => {
      const sam = await member();
      const first = await bill(sam, [11_500], "2026-04-10", { invoiced: false });
      await r18(first);
      await markByHand(first.subscriptionIds[0]!, "2026-05-01");
      await marked(first, first.subscriptionIds[0]!);
      await db.membershipSubscriptionCharge.update({ where: { id: first.id }, data: { status: "VOIDED" } });
      await db.membershipSubscriptionChargeCoverage.updateMany({ where: { chargeId: first.id }, data: { releasedAt: day("2026-05-20") } });
      const second = await bill(sam, [9_200], "2026-06-10", { invoiced: false });
      const [outcome] = await run([sam.id], null);
      // Nothing is excused for its age: the bill the doors would not post is a fault here, and it takes both bills with it.
      expect(outcome).toMatchObject({ kind: "SEASON_LEFT_OUT", reason: "JOURNAL_WOULD_NOT_PASS", chargeIds: [first.id, second.id].sort(), detail: expect.stringContaining("PAID_CHARGE_BILLED_AGAIN") });
    });

    it("one bill of a family's season cannot be proved: none of them is posted", async () => {
      const sam = await member();
      const first = await bill(sam, [11_500], "2026-04-10", { invoiced: false });
      await db.membershipSubscriptionCharge.update({ where: { id: first.id }, data: { status: "VOIDED" } });
      await db.membershipSubscriptionChargeCoverage.updateMany({ where: { chargeId: first.id }, data: { releasedAt: day("2026-05-20") } });
      const second = await bill(sam, [9_200], "2026-06-10");
      const copied = await copyIn([first.id, second.id], [sam.id], null);
      expect(copied.outcome).toMatchObject({ kind: "SEASON_LEFT_OUT", reason: "AMOUNT_NOT_HELD", chargeIds: [first.id, second.id].sort(), billedCents: 20_700 });
      expect(copied.dated).toEqual({});
    });

    it("the bills are read again under their locks: a bill made for the family since the run listed them stops the copy", async () => {
      const sam = await member();
      const first = await bill(sam, [11_500], "2026-04-10", { invoiced: false });
      await db.membershipSubscriptionCharge.update({ where: { id: first.id }, data: { status: "VOIDED" } });
      const second = await bill(sam, [9_200], "2026-06-10", { invoiced: false });
      await expect(copyIn([first.id], [sam.id], null)).rejects.toThrow();
      expect(await trial.readSeasonBillIds(db, first.id)).toEqual([first.id, second.id].sort());
    });
  });

  describe("season rows with no bill in the app", () => {
    it("billed only in Xero, or marked paid by hand with no bill: counted for part 4b, and nothing posted", async () => {
      const [sam, kim] = [await member(), await member()];
      const onlyInXero = await db.memberSubscription.create({ data: { memberId: sam.id, seasonYear: 2025, status: "PAID", xeroInvoiceId: fake.createInvoice(randomUUID(), sam.contact, 11_500).invoiceID } });
      const byHand = await db.memberSubscription.create({ data: { memberId: kim.id, seasonYear: 2025, status: "PAID", manuallyMarkedPaidAt: day("2025-05-01") } });
      const outcomes = await run([sam.id, kim.id], await readFile());
      expect(outcomes).toEqual(expect.arrayContaining([
        { kind: "SEASON_ROW_WAITS", seasonYear: 2025, subscriptionId: onlyInXero.id, why: "BILLED_ONLY_IN_XERO", xeroInvoiceIds: [onlyInXero.xeroInvoiceId] },
        { kind: "SEASON_ROW_WAITS", seasonYear: 2025, subscriptionId: byHand.id, why: "MARKED_PAID_BY_HAND", xeroInvoiceIds: [] },
      ]));
      expect(outcomes).toHaveLength(2);
      expect(await entries(db, [sam.id, kim.id])).toEqual({});
    });

    /** A season paid on an invoice made in Xero, with the row and the link the app keeps of it. */
    async function paidOnlyInXero(cents: number) {
      const sam = await member();
      const invoiceId = fake.createInvoice(randomUUID(), sam.contact, cents).invoiceID;
      fake.payInvoice(randomUUID(), invoiceId, cents, undefined, "2026-04-05");
      const row = await db.memberSubscription.create({ data: { memberId: sam.id, seasonYear: 2026, status: "PAID", xeroInvoiceId: invoiceId } });
      await db.xeroObjectLink.create({ data: { localModel: "MemberSubscription", localId: row.id, xeroObjectType: "SUBSCRIPTION", xeroObjectId: invoiceId, role: "SUBSCRIPTION_INVOICE" } });
      return { sam, invoiceId, rowId: row.id, waits: { kind: "SEASON_ROW_WAITS", seasonYear: 2026, subscriptionId: row.id, why: "BILLED_ONLY_IN_XERO", xeroInvoiceIds: [invoiceId] } };
    }

    it("$300.00 paid on a Xero-only invoice, then the app's own $115.00 bill took the row: the $300.00 invoice still waits, and is read", async () => {
      const { sam, invoiceId, rowId, waits } = await paidOnlyInXero(30_000);
      expect(await run([sam.id], await readFile())).toEqual([waits]);
      const own = await bill(sam, [11_500], "2026-05-01");
      const { recordOtherLiveInvoices } = await import("@/lib/subscription-other-live-invoice");
      await db.$transaction(async (tx) => {
        await recordOtherLiveInvoices(tx, { rowIds: [rowId], invoice: { id: own.invoiceId!, number: null }, seasonYear: 2026, voidedInvoiceIds: new Set() });
        await tx.xeroObjectLink.updateMany({ where: { localId: rowId, role: "SUBSCRIPTION_INVOICE" }, data: { active: false } });
        await tx.memberSubscription.update({ where: { id: rowId }, data: { xeroInvoiceId: own.invoiceId, status: "UNPAID" } });
      });
      const outcomes = await run([sam.id], await readFile());
      expect(outcomes).toMatchObject([{ kind: "SEASON_READY", chargeIds: [own.id], money: { billedCents: 11_500, receivedCents: 0, owingCents: 11_500 } }, waits]);
      expect(await trial.listOldInvoiceIds(db)).toEqual(expect.arrayContaining([invoiceId, own.invoiceId]));
    });

    it("$300.00 paid on a Xero-only invoice, then the row moved as v0.16.0 moved it, which kept only the old link, turned off: it still waits, and is read", async () => {
      const { sam, invoiceId, rowId, waits } = await paidOnlyInXero(30_000);
      const own = await bill(sam, [11_500], "2026-05-01");
      await db.memberSubscription.update({ where: { id: rowId }, data: { xeroInvoiceId: own.invoiceId, status: "UNPAID" } });
      const { upsertXeroObjectLink } = await import("@/lib/xero-sync");
      await upsertXeroObjectLink({ localModel: "MemberSubscription", localId: rowId, xeroObjectType: "SUBSCRIPTION", xeroObjectId: own.invoiceId!, role: "SUBSCRIPTION_INVOICE" });
      expect(await db.xeroObjectLink.findMany({ where: { localId: rowId, xeroObjectId: invoiceId }, select: { role: true, active: true } })).toEqual([{ role: "SUBSCRIPTION_INVOICE", active: false }]);
      expect(await run([sam.id], await readFile())).toMatchObject([{ kind: "SEASON_READY", chargeIds: [own.id], money: { billedCents: 11_500, owingCents: 11_500 } }, waits]);
      expect(await trial.listOldInvoiceIds(db)).toContain(invoiceId);
      // Once an officer says it is not this member's subscription, it is not theirs to wait for.
      await db.xeroObjectLink.create({ data: { localModel: "MemberSubscription", localId: rowId, xeroObjectType: "SUBSCRIPTION", xeroObjectId: invoiceId, role: "OTHER_SUBSCRIPTION_INVOICE", active: false } });
      expect(await run([sam.id], await readFile())).toMatchObject([{ kind: "SEASON_READY" }]);
    });

    it("$115.00 paid on a Xero-only invoice, then the live membership check made its member exempt and cleared the row: it still waits, and is read", async () => {
      const { sam, invoiceId, rowId, waits } = await paidOnlyInXero(11_500);
      await db.member.update({ where: { id: sam.id }, data: { role: "LODGE" } });
      const { checkMembershipStatus } = await import("@/lib/xero-membership-sync");
      await checkMembershipStatus(sam.id, 2026, { yearEndMonth: 3 } as never);
      expect(await db.memberSubscription.findUnique({ where: { id: rowId }, select: { status: true, xeroInvoiceId: true } })).toEqual({ status: "NOT_REQUIRED", xeroInvoiceId: null });
      expect(await run([sam.id], await readFile())).toEqual([waits]);
      expect(await trial.listOldInvoiceIds(db)).toContain(invoiceId);
    });
  });

  describe("joining fees from before the ledger", () => {
    /** A member an earlier release invoiced a joining fee: the link it left, and nothing else. */
    async function oldFee(cents: number | null, sentOn: string, invoiceCents = cents ?? 7_500) {
      const sam = await member();
      const invoice = fake.createInvoice(randomUUID(), sam.contact, invoiceCents, `JOIN-${randomUUID().slice(0, 6)}`);
      await db.xeroObjectLink.create({ data: { localModel: "Member", localId: sam.id, xeroObjectType: "INVOICE", xeroObjectId: invoice.invoiceID, role: "ENTRANCE_FEE_INVOICE",
        metadata: cents === null ? { category: "ADULT" } : { category: "ADULT", feeAmountCents: cents }, createdAt: day(sentOn) } });
      return { sam, invoiceId: invoice.invoiceID };
    }
    /** The same fee lived through the app's own doors: charged, its invoice named, then what Xero says of the invoice. */
    async function livedFee(sam: Member, invoiceId: string, cents: number) {
      await db.$transaction(async (tx) => {
        await feeCharge.postJoiningFeeCharge(tx, journal, { memberId: sam.id, fee: { kind: "owed", feeAmountCents: cents, category: "ADULT" as never }, actorMemberId: sam.id, source: "APPROVAL", seasonYear: 2026, asOf: day("2026-07-01") });
        await feeInvoice.stampJoiningFeeInvoice(tx, sam.id, { id: invoiceId, number: null, url: null, metadata: { feeAmountCents: cents } });
      });
      await feeInvoice.recordJoiningFeeInvoice({ tenantId: transport.tenantId, invoice: (await transport.xero.accountingApi.getInvoice(transport.tenantId, invoiceId)).body.invoices![0]! });
    }
    const feeOf = async (memberId: string, file: OldInvoiceFile | null) => (await run([memberId], file))[0];
    /** The copy-in's own entries, before its rollback. */
    async function copyFeeIn(memberId: string, file: OldInvoiceFile) {
      const context = await trial.resolveMembershipTrialContext(db, file);
      try {
        await db.$transaction(async (tx) => { throw new Back({ outcome: await fees.postJoiningFeeHistory(tx, memberId, context), dated: await entries(tx, [memberId]) }); });
      } catch (error) {
        if (error instanceof Back) return error.value as { outcome: MembershipOutcome; dated: Record<string, number> };
        throw error;
      }
      throw new Error("saved");
    }

    it.each([
      ["paid", (invoiceId: string) => { fake.payInvoice(randomUUID(), invoiceId, 7_500, undefined, "2026-03-20"); }, { billedCents: 7_500, receivedCents: 7_500, owingCents: 0 }],
      ["unpaid", () => undefined, { billedCents: 7_500, receivedCents: 0, owingCents: 7_500 }],
      ["paid, then refunded by a credit note in Xero, which posts nothing here or live", (invoiceId: string, contact: string) => {
        fake.payInvoice(randomUUID(), invoiceId, 7_500, undefined, "2026-03-20");
        fake.payCreditNote(randomUUID(), fake.createCreditNote(randomUUID(), contact, 7_500).creditNoteID, 7_500);
      }, { billedCents: 7_500, receivedCents: 7_500, owingCents: 0 }],
      ["invoice voided in Xero: the fee is owed once and can be invoiced again", (invoiceId: string) => { fake.voidInvoice(invoiceId); }, { billedCents: 7_500, receivedCents: 0, owingCents: 7_500 }],
    ] as const)("%s: the same accounts as the fee lived through the app, and the fee dated by its invoice's day", async (_name, inXero, money) => {
      const [there, old] = [await oldFee(7_500, "2026-03-05"), await oldFee(7_500, "2026-03-05")];
      for (const one of [there, old]) inXero(one.invoiceId, one.sam.contact);
      await livedFee(there.sam, there.invoiceId, 7_500);
      const copied = await copyFeeIn(old.sam.id, await readFile());
      expect(copied.outcome, JSON.stringify(copied.outcome)).toMatchObject({ kind: "FEE_READY", money });
      expect(byAccount(copied.dated)).toEqual(byAccount(await entries(db, [there.sam.id])));
      expect(Object.keys(copied.dated).some((key) => key === "MEMBER_RECEIVABLE 2026-03-05" || key === "JOINING_FEE_REVENUE 2026-03-05")).toBe(true);
      // Nothing was saved: no fee row, no entry, the link as it was.
      expect([await db.memberJoiningFeeCharge.count({ where: { memberId: old.sam.id } }), await entries(db, [old.sam.id])]).toEqual([0, {}]);
      expect(await feeOf(old.sam.id, await readFile())).toMatchObject({ kind: "FEE_READY", money });
    });

    it("a link with no amount is listed, never priced again; an invoice for another amount is listed; with no file, paid in Xero, amount not held", async () => {
      const noAmount = await oldFee(null, "2026-03-05");
      const differs = await oldFee(7_500, "2026-03-05", 9_000);
      const file = await readFile();
      expect(await feeOf(noAmount.sam.id, file)).toMatchObject({ kind: "FEE_LEFT_OUT", reason: "NO_STORED_AMOUNT", feeCents: null });
      expect(await feeOf(differs.sam.id, file)).toMatchObject({ kind: "FEE_LEFT_OUT", reason: "INVOICE_AMOUNT_DIFFERS", feeCents: 7_500 });
      expect(await feeOf(differs.sam.id, null)).toMatchObject({ kind: "FEE_LEFT_OUT", reason: "AMOUNT_NOT_HELD" });
    });

    /** The app's own merge of two members. */
    async function merge(masterId: string, loserId: string) {
      const actor = await member();
      await db.member.update({ where: { id: actor.id }, data: { role: "ADMIN", canLogin: true, accessRoles: { create: { role: "ADMIN" } } } });
      const { buildMemberMergePreview, executeMemberMerge } = await import("@/lib/member-merge");
      const pair = { masterId, loserId, actorMemberId: actor.id };
      const preview = await buildMemberMergePreview(pair);
      await executeMemberMerge({ ...pair, previewToken: preview.previewToken, confirmationText: preview.confirmationPhrase });
    }

    it("a member whose own charged fee lost its invoice to a void, merged with one who paid an old $75.00 fee: that $75.00 is listed", async () => {
      const kept = await oldFee(7_500, "2026-05-05");
      await livedFee(kept.sam, kept.invoiceId, 7_500);
      fake.voidInvoice(kept.invoiceId);
      await feeInvoice.recordJoiningFeeInvoice({ tenantId: transport.tenantId, invoice: (await transport.xero.accountingApi.getInvoice(transport.tenantId, kept.invoiceId)).body.invoices![0]! });
      const merged = await oldFee(7_500, "2026-03-06");
      fake.payInvoice(randomUUID(), merged.invoiceId, 7_500, undefined, "2026-03-20");
      await merge(kept.sam.id, merged.sam.id);
      expect(await run([kept.sam.id], await readFile())).toMatchObject([{ kind: "FEE_LEFT_OUT", memberId: kept.sam.id, invoiceId: merged.invoiceId, reason: "NO_FEE_NAMES_IT", feeCents: 7_500 }]);
    });

    it("two members who each paid an old $75.00 fee, then merged by the app: $75.00 is counted and the other $75.00 is listed", async () => {
      const [kept, merged] = [await oldFee(7_500, "2026-03-05"), await oldFee(7_500, "2026-03-06")];
      for (const one of [kept, merged]) fake.payInvoice(randomUUID(), one.invoiceId, 7_500, undefined, "2026-03-20");
      await merge(kept.sam.id, merged.sam.id);
      expect(await run([kept.sam.id, merged.sam.id], await readFile())).toMatchObject([
        { kind: "FEE_READY", memberId: kept.sam.id, money: { billedCents: 7_500, receivedCents: 7_500 } },
        { kind: "FEE_LEFT_OUT", memberId: merged.sam.id, invoiceId: merged.invoiceId, reason: "LINK_TURNED_OFF", feeCents: 7_500 },
      ]);
    });

    it("a fee the app already charged is not among them", async () => {
      const { sam, invoiceId } = await oldFee(7_500, "2026-03-05");
      await livedFee(sam, invoiceId, 7_500);
      expect(await run([sam.id], await readFile())).toEqual([]);
    });
  });

  describe("the whole run", () => {
    /** Every row of every table, as the database itself tells them apart: a committed insert, update or delete changes it. */
    const everyTable = async () => {
      const tables = await db.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`;
      const state: Record<string, string> = {};
      for (const { tablename } of tables) {
        const [row] = await db.$queryRawUnsafe<{ rows: string }[]>(`SELECT count(*)::text || ':' || coalesce(md5(string_agg(xmin::text || '/' || ctid::text, ',' ORDER BY ctid)), '') AS rows FROM "${tablename}"`);
        state[tablename] = row!.rows;
      }
      return state;
    };

    it("two runs give one report, no table is changed by either, and Xero is asked nothing, not even the year-end it alone knows", async () => {
      const sam = await member();
      const first = await bill(sam, [11_500], "2026-04-10");
      await voidBill(first);
      const second = await bill(sam, [9_200], "2026-06-10");
      pay(second, 5_000, "2026-06-20");
      const kim = await member();
      const invoice = fake.createInvoice(randomUUID(), kim.contact, 7_500);
      await db.xeroObjectLink.create({ data: { localModel: "Member", localId: kim.id, xeroObjectType: "INVOICE", xeroObjectId: invoice.invoiceID, role: "ENTRANCE_FEE_INVOICE", metadata: { feeAmountCents: 7_500 }, createdAt: day("2026-03-05") } });
      const file = await readFile();
      // As on a copy of a club that follows Xero's year-end: with none stored, looking it up would ask Xero, and could renew the live site's login.
      await db.membershipLockoutSettings.update({ where: { id: "default" }, data: { financialYearEndMonthOverride: null } });
      const asked: string[] = [];
      const refusing = new Proxy({}, { get: (_target, operation) => { asked.push(String(operation)); throw new Error("the trial asked Xero"); } });
      xeroOverride.setXeroClientForTests({ ...transport, xero: { accountingApi: refusing } as never });
      const before = await everyTable();
      const runs = [await trial.runMembershipTrial({ client: db, invoices: file, memberIds: [sam.id, kim.id], pauseMs: 0 }), await trial.runMembershipTrial({ client: db, invoices: file, memberIds: [sam.id, kim.id], pauseMs: 0 })];
      expect(await everyTable()).toEqual(before);
      expect(asked).toEqual([]);
      await db.membershipLockoutSettings.update({ where: { id: "default" }, data: { financialYearEndMonthOverride: 3 } });
      expect(runs[0]!.outcomes).toEqual(runs[1]!.outcomes);
      expect(runs[0]!.outcomes).toMatchObject([
        { kind: "SEASON_READY", chargeIds: [first.id, second.id].sort(), money: { billedCents: 20_700, receivedCents: 5_000, takenOffCents: 11_500, owingCents: 4_200 } },
        { kind: "FEE_READY", memberId: kim.id, money: { billedCents: 7_500, owingCents: 7_500 } },
      ]);
      expect(runs[0]!.locks.map((lock) => lock.of)).toEqual([[first.id, second.id].sort()[0], kim.id].filter((of) => of !== kim.id));
      // What the live read asks Xero for names every one of them.
      expect(await trial.listOldInvoiceIds(db)).toEqual(expect.arrayContaining([first.invoiceId, second.invoiceId, invoice.invoiceID]));
    });

    it("the command with --member: the member's account credit, then their bills; nothing to do where they have neither", async () => {
      const { trialRunCommand } = await import("@/lib/member-money-back-post-command");
      const command = async (...ids: string[]) => {
        const printed: string[] = [];
        const status = await trialRunCommand({ argv: [...ids.flatMap((id) => ["--member", id]), "--copy-database", new URL(process.env.DATABASE_URL!).host + new URL(process.env.DATABASE_URL!).pathname, "--json"], databaseUrl: process.env.DATABASE_URL!, folder: import.meta.dirname, client: db, print: (text) => { printed.push(text); } });
        const { outcomes = [], membership } = JSON.parse(printed.at(-1)!) as { outcomes?: { memberId: string }[]; membership: { outcomes: { kind: string }[] } };
        return { status, credit: outcomes.map((one) => one.memberId), bills: membership.outcomes.map((one) => one.kind) };
      };
      const [billed, credited, both, neither] = [await member(), await member(), await member(), await member()];
      for (const one of [billed, both]) await bill(one, [11_500], "2026-04-10", { invoiced: false, over: { appOnly: true } });
      for (const one of [credited, both]) await db.memberCredit.create({ data: { memberId: one.id, amountCents: 2_000, type: "ADMIN_ADJUSTMENT", description: "Goodwill" } });
      expect(await command(billed.id)).toEqual({ status: 0, credit: [], bills: ["SEASON_READY"] });
      // Whether the credit itself can be rebuilt is the credit suites'; here, that it was tried.
      expect(await command(credited.id)).toMatchObject({ credit: [credited.id], bills: [] });
      expect(await command(both.id)).toMatchObject({ credit: [both.id], bills: ["SEASON_READY"] });
      expect(await command(neither.id)).toEqual({ status: 0, credit: [], bills: [] });
    });

    it("--season tries that season's bills and no joining fee", async () => {
      const sam = await member();
      await bill(sam, [11_500], "2026-04-10", { invoiced: false });
      const outcomes = (await trial.runMembershipTrial({ client: db, invoices: null, seasonYear: 1999, pauseMs: 0 })).outcomes;
      expect(outcomes).toEqual([]);
    });
  });
});
