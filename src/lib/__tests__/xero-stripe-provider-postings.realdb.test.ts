/**
 * Real-PostgreSQL proof of the interim Stripe fee and payout poster (#4997
 * PR 2): Stripe evidence stored by M8's real sweep (served by `StripeFake`),
 * queued by the real enqueue pass, and sent by the real Xero outbox to
 * `XeroFake` through the app's own client. No live Stripe or Xero call is made;
 * the behaviour is proven on these stand-ins only, until the owner's sandbox
 * capture (docs/TESTING.md) pins Xero's own shapes.
 *
 *  1. Each fee (a member's, one on a payment the app did not create, a
 *     stand-alone Stripe fee) posts one Spend Money and the payout one transfer,
 *     each referenced by Stripe's id and date; a dispute's fee and evidence
 *     before the start date post nothing; a second pass or worker adds nothing.
 *  2. Two enqueue passes racing queue each fact once.
 *  3. A locked period: the fee is re-dated to the first open day with the
 *     Stripe date in its reference; the payout is held with no Xero call, Retry
 *     while locked sends nothing, and Retry after unlocking sends it once on its
 *     own date. The clearing report lists the fee as re-dated and the payout
 *     as held, each with the lock date Xero had then (PR 2b).
 *  4. The lock moved after the cached check: one refusal, a forced re-read, one
 *     re-dated fee.
 *  5. A reply lost after Xero applied the write, past Xero's key window: Retry
 *     adopts the document by its exact reference and sends nothing more.
 *  6. A payout failed before its transfer is cancelled with no return; one
 *     failed after its transfer gets exactly one return.
 *  7. Input GST from Stripe's tax component when the club chose it.
 *  8. Switching off cancels a queued posting before it sends.
 *  9. A reason to cancel after a lost reply (Stripe failed the payout, or
 *     posting was switched off): Retry looks the reference up first and adopts
 *     what Xero holds, so a returned payout still gets exactly one return.
 * 10. A kind whose account or contact is unset queues nothing until it is set.
 * 11. The capture gate closed (as it ships, #4997 PR 2b): a start date set in
 *     the row queues nothing, and a posting queued earlier is cancelled with no
 *     Xero call. Every other case runs with the gate mocked open.
 * 12. The start date cleared between two claims of one pass: the next claim
 *     reads the switch again, rolls back and ends the pass (PR 2b review).
 * 13. The preview's way of reading fees (it counts and writes nothing) pages
 *     past a row the class leaves, never re-reading it (PR 2b review).
 *
 * Ordinary Vitest runs skip the file. Sekreton's `kept-change-realdb` check
 * runs it against a disposable loopback PostgreSQL; it cleans its own rows.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { XeroClient } from "xero-node";
import { requireCalendarDate } from "@/lib/club-time";
import { StripeFake } from "@/test/providers/stripe-fake";
import { stripeTransport } from "@/test/providers/stripe-transport";
import { XeroFake } from "@/test/providers/xero-fake";
import { xeroTransport } from "@/test/providers/xero-transport";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";

vi.mock("@/lib/xero-api-usage", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-usage")),
  recordXeroApiUsage: async () => undefined,
  xeroDailyBudgetAllowsDeferrableCall: async () => true,
}));

// The capture gate is open for these cases, so the poster runs; case 11 closes it.
const gate = vi.hoisted(() => ({ released: true }));
vi.mock("@/lib/stripe-xero-posting-release", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/stripe-xero-posting-release")),
  stripeXeroPostingReleased: () => gate.released,
}));

// Cases 12 and 13 reach into the pass: a save landing between two claims, and a fee only the class leaves out (the
// SQL already drops every dispute the class would name, so no stored row can show the skip on its own).
const hooks = vi.hoisted(() => ({ afterOperationStarted: null as null | (() => Promise<void>), skipFeeCents: null as number | null }));
vi.mock("@/lib/xero-sync", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-sync");
  return {
    ...actual,
    startXeroSyncOperation: async (...args: Parameters<typeof actual.startXeroSyncOperation>) => {
      const started = await actual.startXeroSyncOperation(...args);
      const hook = hooks.afterOperationStarted;
      hooks.afterOperationStarted = null;
      if (hook) await hook();
      return started;
    },
  };
});
vi.mock("@/lib/stripe-xero-posting-plan", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/stripe-xero-posting-plan");
  return {
    ...actual,
    stripeFeeEligibility: (input: Parameters<typeof actual.stripeFeeEligibility>[0]) =>
      input.feeCents === hooks.skipFeeCents ? { eligible: false as const, reason: "left by the class (test)" } : actual.stripeFeeEligibility(input),
  };
});

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const P = "race-4997-";
const NOW = new Date("2026-07-01T00:00:00.000Z");
// The frozen instant is noon on 1 July in New Zealand; the fake's payouts arrive two UTC days after they are made.
const TODAY = "2026-07-01";
const ARRIVAL = "2026-07-03";
const STRIPE_BANK = "606";
const PAYOUT_BANK = "090";
const FEES = "404";
const TENANT = "test-tenant";

let prisma: PrismaClient;
let sweep: typeof import("@/lib/stripe-balance-evidence-sync");
let poster: typeof import("@/lib/xero-stripe-provider-postings");
let eligibility: typeof import("@/lib/stripe-xero-posting-eligibility");
let plan: typeof import("@/lib/stripe-xero-posting-plan");
let report: typeof import("@/lib/stripe-clearing-report");
let outbox: typeof import("@/lib/xero-operation-outbox");
let retry: typeof import("@/lib/xero-operation-retry");
let organisation: typeof import("@/lib/xero-organisation");
let taxRates: typeof import("@/lib/xero-tax-rates");
let bank: typeof import("@/lib/xero-bank-transactions");
let stripeOverride: typeof import("@/lib/stripe-test-client-override");
let xeroOverride: typeof import("@/lib/xero-test-client-override");
let resetRateLimits: () => void;
let role: SuiteEnvironmentRoleDeclaration | undefined;

(RUN ? describe : describe.skip)("the Stripe fee and payout poster, against PostgreSQL and the Xero fake (#4997)", { timeout: 60_000 }, () => {
  let stripe: StripeFake;
  let xero: XeroFake;
  let session: ReturnType<typeof xeroTransport>;
  let contactId: string;

  const ours = { id: { startsWith: P } };
  const postingOperations = { localModel: "StripeXeroPosting" };

  async function clean(): Promise<void> {
    await prisma.xeroObjectLink.deleteMany({ where: postingOperations });
    await prisma.xeroSyncOperation.deleteMany({ where: postingOperations });
    await prisma.stripeXeroPosting.deleteMany({ where: { stripeId: { startsWith: P } } });
    await prisma.stripeXeroPostingSettings.deleteMany({});
    await prisma.stripeProviderPostingSettings.deleteMany({});
    await prisma.stripeBalanceTransactionEvidence.deleteMany({ where: ours });
    await prisma.stripePayout.deleteMany({ where: ours });
    await prisma.unrecognisedStripePayment.deleteMany({ where: { stripePaymentIntentId: { startsWith: P } } });
    await prisma.xeroAccountMapping.deleteMany({ where: { key: { in: ["stripeFees", "memberReceiptsBankAccount"] } } });
    await prisma.xeroTaxCategoryMapping.deleteMany({});
    await prisma.xeroConnection.deleteMany({});
  }

  async function seed(postFrom = TODAY): Promise<void> {
    await clean();
    contactId = xero.createContact(`${P}contact`, "Stripe").contactID;
    await prisma.xeroAccountMapping.createMany({ data: [{ key: "stripeFees", code: FEES }, { key: "memberReceiptsBankAccount", code: PAYOUT_BANK }] });
    await prisma.xeroConnection.create({ data: { id: "default", tenantId: TENANT, expiresAt: new Date(NOW.getTime() + 86_400_000) } });
    await prisma.xeroTaxCategoryMapping.createMany({ data: [
      { category: "EXEMPT", taxType: "NONE", xeroTenantId: TENANT },
      { category: "SALES_TAX_ON_EXPENSES", taxType: "INPUT2", xeroTenantId: TENANT },
    ] });
    await prisma.stripeXeroPostingSettings.create({ data: { id: "default", postFrom: new Date(`${postFrom}T00:00:00.000Z`), stripeContactId: contactId } });
  }

  const evidence = () => sweep.syncStripeBalanceEvidence({ now: NOW, since: new Date(NOW.getTime() - 2 * 86_400_000) });
  /** One pass of the real outbox, as the cron's kick runs it. */
  const send = () => outbox.processQueuedXeroOutboxOperations({ limit: 50 });
  const operationOf = async (stripeId: string) => {
    const posting = await prisma.stripeXeroPosting.findFirstOrThrow({ where: { stripeId } });
    return prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: posting.operationId } });
  };
  const spends = () => xero.snapshot().spendReceiveTransactions;
  const transfers = () => xero.snapshot().bankTransfers;

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Stripe fee and payout poster");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = (await import("@/lib/prisma")) as unknown as { prisma: PrismaClient });
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    sweep = await import("@/lib/stripe-balance-evidence-sync");
    poster = await import("@/lib/xero-stripe-provider-postings");
    eligibility = await import("@/lib/stripe-xero-posting-eligibility");
    plan = await import("@/lib/stripe-xero-posting-plan");
    report = await import("@/lib/stripe-clearing-report");
    outbox = await import("@/lib/xero-operation-outbox");
    retry = await import("@/lib/xero-operation-retry");
    organisation = await import("@/lib/xero-organisation");
    taxRates = await import("@/lib/xero-tax-rates");
    bank = await import("@/lib/xero-bank-transactions");
    stripeOverride = await import("@/lib/stripe-test-client-override");
    xeroOverride = await import("@/lib/xero-test-client-override");
    ({ resetXeroRateLimitStateForTests: resetRateLimits } = await import("@/lib/xero-api-client"));
  }, 60_000);

  beforeEach(async () => {
    stripe = new StripeFake(P);
    stripeOverride.setStripeClientForTests(stripeTransport(stripe).client);
    xero = new XeroFake(P);
    session = xeroTransport(xero);
    xeroOverride.setXeroClientForTests({ tenantId: session.tenantId, xero: session.xero as XeroClient });
    gate.released = true;
    hooks.afterOperationStarted = null;
    hooks.skipFeeCents = null;
    organisation.resetXeroLockDatesCacheForTests();
    taxRates.resetXeroTaxRatesCacheForTests();
    await seed();
  }, 60_000);

  afterEach(() => {
    stripeOverride.resetStripeClientForTests();
    xeroOverride.resetXeroClientForTests();
    resetRateLimits();
  });

  afterAll(async () => {
    try {
      if (prisma) await clean();
    } finally {
      role?.restore();
    }
  }, 60_000);

  it("posts each fee and the payout once, referenced by Stripe's id and date; a dispute and a second pass add nothing", async () => {
    const member = stripe.createIntent("member", "member-a", 20_000);
    stripe.capture("member-capture", member.id, 20_000);
    const stranger = stripe.createIntent("stranger", "nobody", 3_000);
    stripe.capture("stranger-capture", stranger.id, 3_000);
    const standAlone = stripe.stripeFee(500);
    stripe.dispute(member.id, 2_000);
    const payout = stripe.payout("payout", { automatic: true });
    stripe.settlePayout(payout.id, "paid");
    await evidence();
    await prisma.unrecognisedStripePayment.create({ data: { stripePaymentIntentId: stranger.id, amountCents: 3_000, currency: "nzd", stripeCreatedAt: NOW, stripeEventId: `${P}event` } });

    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({ outcome: "queued", queued: { fees: 3, payouts: 1, payoutReturns: 0 } });
    await send();

    const memberTxn = await prisma.stripeBalanceTransactionEvidence.findFirstOrThrow({ where: { ...ours, type: "charge", paymentIntentId: member.id } });
    const strangerTxn = await prisma.stripeBalanceTransactionEvidence.findFirstOrThrow({ where: { ...ours, type: "charge", paymentIntentId: stranger.id } });
    expect(spends().map((t) => [t.type, t.reference, t.totalCents, t.date, t.bankAccountCode, t.contactID]).sort()).toEqual([
      ["SPEND", `${memberTxn.id} ${TODAY}`, 656, TODAY, STRIPE_BANK, contactId],
      ["SPEND", `${standAlone.id} ${TODAY}`, 500, TODAY, STRIPE_BANK, contactId],
      ["SPEND", `${strangerTxn.id} ${TODAY}`, strangerTxn.feeCents, TODAY, STRIPE_BANK, contactId],
    ].sort());
    // The whole payout, from the Stripe account to the bank, on Stripe's arrival date.
    expect(transfers()).toEqual([expect.objectContaining({
      fromBankAccountCode: STRIPE_BANK, toBankAccountCode: PAYOUT_BANK, amountCents: payout.amount, date: ARRIVAL, reference: `${payout.id} ${ARRIVAL}`,
    })]);
    const link = await prisma.xeroObjectLink.findFirstOrThrow({ where: { localModel: "StripeXeroPosting", role: "STRIPE_PAYOUT_TRANSFER" } });
    expect(link.metadata).toMatchObject({ stripeId: payout.id, stripeDate: ARRIVAL, documentDate: ARRIVAL, amountCents: payout.amount });

    // A second pass and a second worker create nothing.
    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({ queued: { fees: 0, payouts: 0, payoutReturns: 0 } });
    await send();
    expect(spends()).toHaveLength(3);
    expect(transfers()).toHaveLength(1);
    expect(await prisma.stripeXeroPosting.count({ where: { stripeId: { startsWith: P } } })).toBe(4);
  });

  it("queues each fact once when two enqueue passes race", async () => {
    const intent = stripe.createIntent("intent", "member-a", 8_000);
    stripe.capture("capture", intent.id, 8_000);
    const payout = stripe.payout("payout", { automatic: true });
    stripe.settlePayout(payout.id, "paid");
    await evidence();
    const [first, second] = await Promise.all([poster.enqueueStripeXeroPostings(), poster.enqueueStripeXeroPostings()]);
    const queued = (run: typeof first) => (run.outcome === "queued" ? run.queued.fees + run.queued.payouts : 0);
    expect(queued(first) + queued(second)).toBe(2);
    expect(await prisma.stripeXeroPosting.count({ where: { stripeId: { startsWith: P } } })).toBe(2);
    expect(await prisma.xeroSyncOperation.count({ where: postingOperations })).toBe(2);
  });

  it("re-dates a locked fee to the first open day and holds a locked payout until Retry finds the period open", async () => {
    const intent = stripe.createIntent("intent", "member-a", 20_000);
    stripe.capture("capture", intent.id, 20_000);
    const payout = stripe.payout("payout", { automatic: true });
    stripe.settlePayout(payout.id, "paid");
    await evidence();
    xero.setLockDate("2026-07-04");
    const transferCalls = vi.spyOn(session.xero.accountingApi, "createBankTransfer");

    await poster.enqueueStripeXeroPostings();
    await send();

    const txn = await prisma.stripeBalanceTransactionEvidence.findFirstOrThrow({ where: { ...ours, type: "charge" } });
    expect(spends()).toEqual([expect.objectContaining({ date: "2026-07-05", reference: `${txn.id} ${TODAY}`, totalCents: 656 })]);
    const feeLink = await prisma.xeroObjectLink.findFirstOrThrow({ where: { localModel: "StripeXeroPosting", role: "STRIPE_FEE_SPEND_MONEY" } });
    expect(feeLink.metadata).toMatchObject({ stripeDate: TODAY, documentDate: "2026-07-05", redated: true, lockDay: "2026-07-04" });
    const [fromXero] = await bank.findXeroSpendReceiveByReference(`${txn.id} ${TODAY}`, { workflow: "test" });
    expect(fromXero).toMatchObject({ date: "2026-07-05" });

    // The payout reached Xero not at all: no transfer was even asked for.
    expect(transferCalls).not.toHaveBeenCalled();
    expect(transfers()).toEqual([]);
    const held = await operationOf(payout.id);
    expect(held).toMatchObject({ status: "FAILED", lastErrorCode: "XERO_PERIOD_LOCKED" });
    expect(held.lastErrorMessage).toContain("Period locked");

    // The clearing report's two Xero sections, read from what the poster stored: the fee in one, the payout in the other.
    const day = 86_400_000;
    const range = { from: new Date(NOW.getTime() - day), to: new Date(NOW.getTime() + day) };
    const lockedReport = (await report.readStripeClearingReport(range)).xero;
    expect(lockedReport.redatedFees.rows).toEqual([{ stripeId: txn.id, stripeDate: TODAY, amountCents: 656, lockDate: "2026-07-04", sentDated: "2026-07-05" }]);
    expect(lockedReport.heldTransfers.rows).toEqual([{ kind: "PAYOUT", stripeId: payout.id, stripeDate: ARRIVAL, amountCents: payout.amount, lockDate: "2026-07-04" }]);
    expect(lockedReport.items.filter((item) => item.stripeId.startsWith(P)).map((item) => [item.kind, item.state]).sort()).toEqual([["FEE", "POSTED_REDATED"], ["PAYOUT", "HELD_PERIOD_LOCKED"]]);

    // Retry while still locked: held again, still no call that creates anything.
    await retry.retryXeroSyncOperation(held.id, CLUB_FORMAT_TEST);
    await send();
    expect(await operationOf(payout.id)).toMatchObject({ status: "FAILED", lastErrorCode: "XERO_PERIOD_LOCKED" });
    expect(transferCalls).not.toHaveBeenCalled();

    // Unlocked in Xero (the five-minute cache is still warm): Retry sends it once, on its own date.
    xero.setLockDate("2026-06-30");
    await retry.retryXeroSyncOperation(held.id, CLUB_FORMAT_TEST);
    await send();
    expect(await operationOf(payout.id)).toMatchObject({ status: "SUCCEEDED" });
    expect(transfers()).toEqual([expect.objectContaining({ date: ARRIVAL, reference: `${payout.id} ${ARRIVAL}` })]);
    const sentReport = (await report.readStripeClearingReport(range)).xero;
    expect(sentReport.heldTransfers.rows).toEqual([]);
    expect(sentReport.items.find((item) => item.stripeId === payout.id)).toMatchObject({ state: "POSTED" });
  });

  it("re-dates a fee once after Xero refuses a lock its cached read did not see", async () => {
    const intent = stripe.createIntent("intent", "member-a", 10_000);
    stripe.capture("capture", intent.id, 10_000);
    await evidence();
    await organisation.getXeroLockDates(); // cached: no lock
    xero.setLockDate(TODAY);

    await poster.enqueueStripeXeroPostings();
    await send();

    const txn = await prisma.stripeBalanceTransactionEvidence.findFirstOrThrow({ where: { ...ours, type: "charge" } });
    expect(spends()).toEqual([expect.objectContaining({ date: "2026-07-02", reference: `${txn.id} ${TODAY}` })]);
    expect(await operationOf(txn.id)).toMatchObject({ status: "SUCCEEDED", requestPayload: { queueType: "STRIPE_FEE_POSTING", sentDocumentDate: "2026-07-02" } });
  });

  it("adopts a fee Xero created when its reply was lost past the key window, and sends nothing more", async () => {
    const intent = stripe.createIntent("intent", "member-a", 10_000);
    stripe.capture("capture", intent.id, 10_000);
    await evidence();
    await poster.enqueueStripeXeroPostings();
    session.failAfterApply("createBankTransactions", { transportError: "ECONNRESET" });
    await send();
    const txn = await prisma.stripeBalanceTransactionEvidence.findFirstOrThrow({ where: { ...ours, type: "charge" } });
    expect(await operationOf(txn.id)).toMatchObject({ status: "FAILED" });
    expect(spends()).toHaveLength(1);

    xero.expireIdempotencyKeys();
    await retry.retryXeroSyncOperation((await operationOf(txn.id)).id, CLUB_FORMAT_TEST);
    await send();

    expect(spends()).toHaveLength(1);
    const operation = await operationOf(txn.id);
    expect(operation).toMatchObject({ status: "SUCCEEDED", xeroObjectId: spends()[0]!.bankTransactionID });
    expect(operation.responsePayload).toMatchObject({ adopted: true });
  });

  it("adopts a transfer whose reply was lost even after its period is locked, rather than holding it as unsent", async () => {
    const intent = stripe.createIntent("intent", "member-a", 10_000);
    stripe.capture("capture", intent.id, 10_000);
    const payout = stripe.payout("payout", { automatic: true });
    stripe.settlePayout(payout.id, "paid");
    await evidence();
    await poster.enqueueStripeXeroPostings();
    session.failAfterApply("createBankTransfer", { transportError: "ECONNRESET" });
    await send();
    expect(await operationOf(payout.id)).toMatchObject({ status: "FAILED" });
    expect(transfers()).toHaveLength(1);

    // The treasurer then closes the month; Retry finds the transfer by its reference and records it.
    xero.setLockDate("2026-07-31");
    await retry.retryXeroSyncOperation((await operationOf(payout.id)).id, CLUB_FORMAT_TEST);
    await send();
    expect(await operationOf(payout.id)).toMatchObject({ status: "SUCCEEDED", xeroObjectId: transfers()[0]!.bankTransferID });
    expect(transfers()).toHaveLength(1);
  });

  it("cancels a payout Stripe failed before its transfer, and returns one failed after it exactly once", async () => {
    const intent = stripe.createIntent("intent", "member-a", 10_000);
    stripe.capture("capture", intent.id, 10_000);
    const early = stripe.payout("early", { automatic: false, amount: 1_000 });
    const sent = stripe.payout("sent", { automatic: true });
    stripe.settlePayout(early.id, "paid");
    stripe.settlePayout(sent.id, "paid");
    await evidence();
    // A manual payout is never posted, so mark the early one automatic in the stored head to reach the failure path.
    await prisma.stripePayout.update({ where: { id: early.id }, data: { automatic: true } });
    await poster.enqueueStripeXeroPostings();
    stripe.failPayout(early.id);
    await evidence();
    await send();
    expect(await operationOf(early.id)).toMatchObject({ status: "CANCELLED", lastErrorCode: "PAYOUT_FAILED_BEFORE_SEND" });
    expect(transfers().map((t) => t.reference)).toEqual([`${sent.id} ${ARRIVAL}`]);

    const returned = stripe.failPayout(sent.id);
    await evidence();
    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({ queued: { payoutReturns: 1 } });
    await send();
    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({ queued: { payoutReturns: 0 } });
    await send();
    expect(transfers()).toHaveLength(2);
    expect(transfers()[1]).toMatchObject({ fromBankAccountCode: PAYOUT_BANK, toBankAccountCode: STRIPE_BANK, amountCents: sent.amount, reference: `${returned.id} ${TODAY}` });
    // The early payout's transfer was never made, so it gets no return.
    expect(await prisma.stripeXeroPosting.count({ where: { kind: "PAYOUT_RETURN", stripeId: { startsWith: P } } })).toBe(1);
  });

  it("claims Stripe's tax component as input GST when the club chose it", async () => {
    await prisma.stripeProviderPostingSettings.create({ data: { id: "default", enabled: false, feeTaxTreatment: "INPUT_GST" } });
    const intent = stripe.createIntent("intent", "member-a", 20_000);
    stripe.capture("capture", intent.id, 20_000);
    await evidence();
    await poster.enqueueStripeXeroPostings();
    await send();
    const txn = await prisma.stripeBalanceTransactionEvidence.findFirstOrThrow({ where: { ...ours, type: "charge" } });
    const [document] = await bank.findXeroSpendReceiveByReference(`${txn.id} ${TODAY}`, { workflow: "test" });
    expect(document).toMatchObject({ totalCents: 656, totalTaxCents: 86 });
    const link = await prisma.xeroObjectLink.findFirstOrThrow({ where: { localModel: "StripeXeroPosting" } });
    expect(link.metadata).toMatchObject({ taxCategory: "SALES_TAX_ON_EXPENSES", taxType: "INPUT2", taxAmountCents: 86, claimsInputGst: true });
  });

  it("cancels a queued posting when the poster is switched off, and never posts evidence before the start date", async () => {
    const intent = stripe.createIntent("intent", "member-a", 10_000);
    stripe.capture("capture", intent.id, 10_000);
    await evidence();
    await poster.enqueueStripeXeroPostings();
    await prisma.stripeXeroPostingSettings.update({ where: { id: "default" }, data: { postFrom: null } });
    await send();
    const txn = await prisma.stripeBalanceTransactionEvidence.findFirstOrThrow({ where: { ...ours, type: "charge" } });
    expect(await operationOf(txn.id)).toMatchObject({ status: "CANCELLED", lastErrorCode: "POSTING_SWITCHED_OFF" });
    expect(spends()).toEqual([]);
    expect(await poster.enqueueStripeXeroPostings()).toEqual({ outcome: "disabled" });

    // A queued fee whose day the start date has since moved past is cancelled, not sent.
    const third = stripe.createIntent("third", "member-a", 4_000);
    stripe.capture("third-capture", third.id, 4_000);
    await evidence();
    await prisma.stripeXeroPostingSettings.update({ where: { id: "default" }, data: { postFrom: new Date(`${TODAY}T00:00:00.000Z`) } });
    await poster.enqueueStripeXeroPostings();
    await prisma.stripeXeroPostingSettings.update({ where: { id: "default" }, data: { postFrom: new Date("2026-07-02T00:00:00.000Z") } });
    await send();
    const thirdTxn = await prisma.stripeBalanceTransactionEvidence.findFirstOrThrow({ where: { ...ours, type: "charge", paymentIntentId: third.id } });
    expect(await operationOf(thirdTxn.id)).toMatchObject({ status: "CANCELLED", lastErrorCode: "BEFORE_POSTING_START_DATE" });
    expect(spends()).toEqual([]);

    // Switched on again from the next day: the earlier fee is history, and nothing new posts.
    await prisma.stripeXeroPostingSettings.update({ where: { id: "default" }, data: { postFrom: new Date("2026-07-02T00:00:00.000Z") } });
    const second = stripe.createIntent("second", "member-a", 5_000);
    stripe.capture("second-capture", second.id, 5_000);
    await evidence();
    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({ queued: { fees: 0, payouts: 0, payoutReturns: 0 } });
    expect(await prisma.stripeXeroPosting.count({ where: { stripeId: { startsWith: P } } })).toBe(2);
  });

  it("posts nothing while the capture gate is closed: a start date in the row queues nothing, and a queued posting is cancelled with no Xero call", async () => {
    const intent = stripe.createIntent("intent", "member-a", 10_000);
    stripe.capture("capture", intent.id, 10_000);
    await evidence();
    // Queued while open, as a row a released build left behind would be.
    await poster.enqueueStripeXeroPostings();
    const txn = await prisma.stripeBalanceTransactionEvidence.findFirstOrThrow({ where: { ...ours, type: "charge" } });
    expect(await operationOf(txn.id)).toMatchObject({ status: "PENDING" });

    gate.released = false;
    const api = session.xero.accountingApi;
    const calls = [vi.spyOn(api, "getOrganisations"), vi.spyOn(api, "getBankTransactions"), vi.spyOn(api, "createBankTransactions")];
    await send();
    expect(await operationOf(txn.id)).toMatchObject({ status: "CANCELLED", lastErrorCode: "POSTING_SWITCHED_OFF" });
    for (const call of calls) expect(call).not.toHaveBeenCalled();
    expect(spends()).toEqual([]);

    // The row still names a start date and a contact; the next pass queues nothing all the same.
    const second = stripe.createIntent("second", "member-a", 5_000);
    stripe.capture("second-capture", second.id, 5_000);
    await evidence();
    expect(await prisma.stripeXeroPostingSettings.findUniqueOrThrow({ where: { id: "default" } })).toMatchObject({ postFrom: new Date(`${TODAY}T00:00:00.000Z`) });
    expect(await poster.enqueueStripeXeroPostings()).toEqual({ outcome: "disabled" });
    expect(await prisma.stripeXeroPosting.count({ where: { stripeId: { startsWith: P } } })).toBe(1);
  });

  it("claims nothing more once the start date is cleared between two claims of one pass", async () => {
    for (const cents of [501, 502, 503]) stripe.stripeFee(cents);
    await evidence();
    // The first claim's operation is in its transaction when the treasurer's switch-off commits on another connection.
    hooks.afterOperationStarted = async () => {
      await prisma.stripeXeroPostingSettings.update({ where: { id: "default" }, data: { postFrom: null } });
    };
    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({ outcome: "queued", queued: { fees: 1, payouts: 0, payoutReturns: 0 }, stoppedBySwitch: true });
    // Only the claim that read the switch before the save stands: no record or operation for the other two.
    expect(await prisma.stripeXeroPosting.count({ where: { stripeId: { startsWith: P } } })).toBe(1);
    expect(await prisma.xeroSyncOperation.count({ where: postingOperations })).toBe(1);
  });

  it("pages the preview's fee read past a row the class leaves, never reading it twice", async () => {
    for (const cents of [501, 502, 503, 504]) stripe.stripeFee(cents);
    await evidence();
    const rows = await prisma.stripeBalanceTransactionEvidence.findMany({ where: ours, orderBy: [{ stripeCreatedAt: "asc" }, { id: "asc" }] });
    expect(rows).toHaveLength(4);
    // The first row in the read's order is the one left, so the first page counts one fee and a second page is needed.
    hooks.skipFeeCents = plan.stripeFeeCentsOf(rows[0]!);
    const counted: string[] = [];
    const skipped: string[] = [];
    // As the preview reads: `take` counts and writes no posting record, so only the excluded list keeps a row from coming back.
    const { truncated } = await eligibility.readEligibleStripeXeroFacts({
      postFrom: requireCalendarDate(TODAY),
      transfers: false,
      fees: true,
      room: () => 2 - counted.length,
      take: async (fact) => {
        counted.push(fact.stripeId);
      },
      skip: (id) => {
        skipped.push(id);
        if (skipped.length > 3) throw new Error(`the fee read handed ${id} back again`);
      },
    });
    expect(skipped).toEqual([rows[0]!.id]);
    expect(counted).toEqual([rows[1]!.id, rows[2]!.id]);
    expect(truncated).toBe(true);
    expect(await prisma.stripeXeroPosting.count({ where: { stripeId: { startsWith: P } } })).toBe(0);
  });

  it("adopts a transfer whose reply was lost though Stripe failed the payout since, and returns it exactly once", async () => {
    const intent = stripe.createIntent("intent", "member-a", 10_000);
    stripe.capture("capture", intent.id, 10_000);
    const payout = stripe.payout("payout", { automatic: true });
    stripe.settlePayout(payout.id, "paid");
    await evidence();
    await poster.enqueueStripeXeroPostings();
    session.failAfterApply("createBankTransfer", { transportError: "ECONNRESET" });
    await send();
    expect(await operationOf(payout.id)).toMatchObject({ status: "FAILED", requestPayload: { sentDocumentDate: ARRIVAL } });
    expect(transfers()).toHaveLength(1);

    // The bank returns the payout; the treasurer presses Retry on the failed transfer.
    const returned = stripe.failPayout(payout.id);
    await evidence();
    expect(await prisma.stripePayout.findUniqueOrThrow({ where: { id: payout.id } })).toMatchObject({ status: "FAILED" });
    await retry.retryXeroSyncOperation((await operationOf(payout.id)).id, CLUB_FORMAT_TEST);
    await send();
    const adopted = await operationOf(payout.id);
    expect(adopted).toMatchObject({ status: "SUCCEEDED", xeroObjectId: transfers()[0]!.bankTransferID });
    expect(adopted.responsePayload).toMatchObject({ adopted: true });

    // So the return is queued and sent once: Xero's payout bank is not left overstated by the whole payout.
    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({ queued: { payoutReturns: 1 } });
    await send();
    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({ queued: { payoutReturns: 0 } });
    await send();
    expect(transfers()).toHaveLength(2);
    expect(transfers()[1]).toMatchObject({ fromBankAccountCode: PAYOUT_BANK, toBankAccountCode: STRIPE_BANK, amountCents: payout.amount, reference: `${returned.id} ${TODAY}` });
  });

  it("adopts a fee whose reply was lost though posting was switched off since, rather than cancel it", async () => {
    const intent = stripe.createIntent("intent", "member-a", 10_000);
    stripe.capture("capture", intent.id, 10_000);
    await evidence();
    await poster.enqueueStripeXeroPostings();
    session.failAfterApply("createBankTransactions", { transportError: "ECONNRESET" });
    await send();
    const txn = await prisma.stripeBalanceTransactionEvidence.findFirstOrThrow({ where: { ...ours, type: "charge" } });
    expect(await operationOf(txn.id)).toMatchObject({ status: "FAILED" });

    await prisma.stripeXeroPostingSettings.update({ where: { id: "default" }, data: { postFrom: null } });
    await retry.retryXeroSyncOperation((await operationOf(txn.id)).id, CLUB_FORMAT_TEST);
    await send();
    const operation = await operationOf(txn.id);
    expect(operation).toMatchObject({ status: "SUCCEEDED", lastErrorCode: null, xeroObjectId: spends()[0]!.bankTransactionID });
    expect(operation.responsePayload).toMatchObject({ adopted: true });
    expect(spends()).toHaveLength(1);
  });

  it("queues no fee while the Stripe Fees account is unset, and queues it once it is set", async () => {
    await prisma.xeroAccountMapping.deleteMany({ where: { key: "stripeFees" } });
    const intent = stripe.createIntent("intent", "member-a", 10_000);
    stripe.capture("capture", intent.id, 10_000);
    await evidence();
    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({ queued: { fees: 0 }, waiting: [{ kind: "fees" }] });
    expect(await prisma.xeroSyncOperation.count({ where: postingOperations })).toBe(0);

    await prisma.xeroAccountMapping.create({ data: { key: "stripeFees", code: FEES } });
    expect(await poster.enqueueStripeXeroPostings()).toMatchObject({ queued: { fees: 1 }, waiting: [] });
  });
});
