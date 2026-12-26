/**
 * Real-PostgreSQL proofs of a bank transfer that arrives on a cancelled booking's
 * invoice when an EARLIER one was paid before the cancel (ALP-1131): through the
 * REAL inbound settle, the REAL cancel under its policy, and the REAL task door.
 *
 * Case 1 is a booking paid in full and then cancelled. Case 2 is one half paid,
 * which the cancel records as a part payment (#3643) and settles under policy.
 * In both, the money that comes in after the cancel is owed back once, and what
 * the policy kept stays kept. Where the app cannot tell what was held before the
 * cancel, the officers are told once and nothing is owed.
 *
 * Every overlap here is proven: one side is held on a row or an advisory key, and
 * the other is seen queued behind it (`pg_blocking_pids`) before the first goes on.
 *
 * No provider is called: the alerts are spied on, and the cancel's reading of the
 * invoice is given. Ordinary Vitest runs skip the whole file. The race harness
 * (`concurrency-lock-races.realdb.test.ts`) imports it and runs it against a
 * disposable loopback PostgreSQL; it cleans its own `race-1131-` fixtures.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { assertSafeKeptSettleRaceDbUrl, keptBankSettleFixture } from "./support/kept-bank-settle-fixture";
import { organisationLateCash } from "./support/organisation-late-cash";

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-1131";
const OFFICER_ID = `${PREFIX}-officer`;
const fixture = keptBankSettleFixture(PREFIX);
const { MEMBER_ID, BOOKING_ID, PAYMENT_ID, clean, bookInvoicedAndCutTo, paymentFigures } = fixture;

let prisma: PrismaClient;
const { ORGANISATION_ID, deliverCash, closeHandBackTask } = organisationLateCash(PREFIX, fixture, () => prisma);

const tasksNow = () =>
  prisma.manualRefundTask.findMany({
    where: { bookingId: BOOKING_ID },
    orderBy: [{ occurrenceKey: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }],
    select: { id: true, paymentId: true, kind: true, status: true, amountCents: true, raisedAmountCents: true, occurrenceKey: true, reason: true },
  });

const receiptsNow = () =>
  prisma.paymentTransaction.findMany({ where: { paymentId: PAYMENT_ID }, orderBy: { amountCents: "asc" }, select: { kind: true, source: true, amountCents: true, reason: true } });

const creditsNow = async () =>
  (await prisma.memberCredit.findMany({ where: { memberId: MEMBER_ID }, orderBy: { amountCents: "asc" }, select: { amountCents: true } })).map((credit) => credit.amountCents);

/** The booking's charge on the journal: only then do the journal's censuses check it. */
async function chargedOnTheJournal(): Promise<void> {
  const { resolveBookingMoneyPostingContext } = await import("@/lib/member-money/doors");
  const { postStoredBookingConfirmationLedgerLines } = await import("@/lib/booking-ledger-confirmation-sync");
  const journal = await resolveBookingMoneyPostingContext();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await postStoredBookingConfirmationLedgerLines(tx, BOOKING_ID, journal);
  });
}

/** What the finance screens call Net Collected for the booking's payment. */
async function netCollectedCents(): Promise<number> {
  const { netCollectedPaymentSelect } = await import("@/lib/additional-ledger-gap");
  const { getNetCollectedPaymentParts } = await import("@/lib/payment-net-collected");
  const payment = await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: netCollectedPaymentSelect });
  const parts = getNetCollectedPaymentParts(payment);
  return parts.heldCashCents + parts.keptCreditCents;
}

/**
 * Net Collected, the refunded total and both journal censuses, which have to agree.
 * A cancel that gave account credit leaves the receipt it collected standing against
 * the smaller charge, so the receipt census lists that credit (`OVER_COLLECTED`, as
 * docs/MAINTENANCE.md says it does): `cancelCreditCents` and no other finding, before
 * the late money and after it.
 */
async function expectBooksAgree({ cancelCreditCents, ...figures }: { netCents: number; refundedCents: number; cancelCreditCents: number }): Promise<void> {
  const { readBookingReceiptCensus, readBookingHandBackJournal, classifyHandBacks } = await import("@/lib/member-money");
  expect({ netCents: await netCollectedCents(), refundedCents: (await paymentFigures()).refundedAmountCents }).toEqual(figures);
  expect(await prisma.$transaction((tx) => readBookingReceiptCensus(tx, PAYMENT_ID))).toMatchObject(
    cancelCreditCents > 0 ? [{ kind: "OVER_COLLECTED", cents: cancelCreditCents }] : [],
  );
  const facts = (await readBookingHandBackJournal(prisma, [BOOKING_ID])).get(BOOKING_ID);
  expect(facts).toBeDefined();
  expect(classifyHandBacks(BOOKING_ID, facts!)).toEqual([]);
}

/** The REAL cancel where the club's policy gives `percentage` back, whatever the notice. Answers what it credited. */
async function cancelledAtPolicy(percentage: number): Promise<number> {
  const cancellation = await import("@/lib/cancellation");
  const policy = vi.spyOn(cancellation, "loadCancellationPolicy").mockResolvedValue([{ daysBeforeStay: 0, refundPercentage: percentage, creditRefundPercentage: percentage }]);
  try {
    return await fixture.cancelCredits();
  } finally {
    policy.mockRestore();
  }
}

/** What Xero tells the cancel of the invoice: this much of the $300 paid so far. */
async function withInvoicePartPaid<Result>(paidCents: number, run: () => Promise<Result>): Promise<Result> {
  const evidence = await import("@/lib/internet-banking-hold-payment-evidence");
  const read = vi.spyOn(evidence, "readHoldPaymentEvidence").mockResolvedValue({
    kind: "paid", readStartedAt: new Date(), invoices: [], fromRecordedLinkOnly: false, paidCents, cashComplete: true, amountDueCents: 30_000 - paidCents, paidInFull: false,
  } as never);
  try {
    return await run();
  } finally {
    read.mockRestore();
  }
}

/** Case 1: $300 paid, then cancelled. */
async function paidThenCancelled(percentage: number): Promise<void> {
  await bookInvoicedAndCutTo(30_000);
  await chargedOnTheJournal();
  await deliverCash(30_000);
  expect(await paymentFigures()).toMatchObject({ amountCents: 30_000, status: "SUCCEEDED" });
  expect(await cancelledAtPolicy(percentage)).toBe((30_000 * percentage) / 100);
}

/** Case 2: $150 of the $300 paid when the cancel reads the invoice. */
async function halfPaidThenCancelled(percentage: number): Promise<void> {
  await bookInvoicedAndCutTo(30_000);
  await chargedOnTheJournal();
  expect(await withInvoicePartPaid(15_000, () => cancelledAtPolicy(percentage))).toBe((15_000 * percentage) / 100);
  expect(await receiptsNow()).toMatchObject([{ amountCents: 15_000, reason: "xero_part_payment_recognised_at_cancel" }]);
}

/** An officer put the late money right by hand before the app knew of it: account credit, which no late-cash words mark. */
const creditedByHand = (cents: number) =>
  prisma.memberCredit.create({ data: { memberId: MEMBER_ID, amountCents: cents, type: "ADMIN_ADJUSTMENT", description: "race-1131: extra bank transfer credited by hand" } });

const CASES = [
  { name: "paid 300, then 400 in all", percentage: 50, held: 30_000, before: () => paidThenCancelled(50), cashCents: 40_000, owedCents: 10_000, keptCents: 15_000, refundedCents: 15_000 },
  { name: "paid 300, then 400 in all", percentage: 100, held: 30_000, before: () => paidThenCancelled(100), cashCents: 40_000, owedCents: 10_000, keptCents: 0, refundedCents: 30_000 },
  { name: "paid 300, then 400 in all", percentage: 0, held: 30_000, before: () => paidThenCancelled(0), cashCents: 40_000, owedCents: 10_000, keptCents: 30_000, refundedCents: 0 },
  { name: "half paid, then 300 in all", percentage: 50, held: 15_000, before: () => halfPaidThenCancelled(50), cashCents: 30_000, owedCents: 15_000, keptCents: 7_500, refundedCents: 7_500 },
  { name: "half paid, then 300 in all", percentage: 100, held: 15_000, before: () => halfPaidThenCancelled(100), cashCents: 30_000, owedCents: 15_000, keptCents: 0, refundedCents: 15_000 },
];

(RUN ? describe : describe.skip)("a bank transfer after a cancel, when an earlier one was paid before it, against PostgreSQL (ALP-1131)", { timeout: 60_000 }, () => {
  let alert: ReturnType<typeof vi.spyOn>;
  let cancelledEmail: ReturnType<typeof vi.spyOn>;
  const DELIVERED = { deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0, failedBeforeLogged: 0 };
  const alertsNow = () => (alert.mock.calls as unknown[][]).map((call) => call[0] as { amountCents: number; errorMessage: string; paymentIntentId: string; memberName: string });

  beforeAll(async () => {
    assertSafeKeptSettleRaceDbUrl(RACE_DB_URL);
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await fixture.open());
    await prisma.member.upsert({
      where: { id: OFFICER_ID },
      create: { id: OFFICER_ID, email: `${OFFICER_ID}@example.invalid`, firstName: "Race", lastName: "Officer", passwordHash: "x" },
      update: {},
    });
  }, 60_000);

  beforeEach(async () => {
    await clean();
    const email = await import("@/lib/email");
    alert = vi.spyOn(email, "sendAdminPaymentFailureAlert").mockResolvedValue(DELIVERED as never);
    cancelledEmail = vi.spyOn(email, "sendBookingCancelledEmail").mockResolvedValue(undefined as never);
  });

  afterEach(() => {
    alert.mockRestore();
    cancelledEmail.mockRestore();
  });

  afterAll(async () => {
    await fixture.removeAll();
    await prisma?.organisation.deleteMany({ where: { id: ORGANISATION_ID } });
    await prisma?.member.deleteMany({ where: { id: OFFICER_ID } });
  });

  describe("the money that came in after the cancel is owed back once", () => {
    it.each(CASES)("MUTATION LATER TRANSFER, $name at $percentage% back: one task, one receipt and one email, and the same report again adds nothing", async ({ before, held, cashCents, owedCents, keptCents, refundedCents }) => {
      await before();
      const credits = await creditsNow();
      await expectBooksAgree({ netCents: keptCents, refundedCents, cancelCreditCents: refundedCents });

      await deliverCash(cashCents);
      expect(await tasksNow()).toMatchObject([
        { paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", amountCents: owedCents, raisedAmountCents: owedCents, occurrenceKey: `later-cash-hand-back:${PAYMENT_ID}:${cashCents}` },
      ]);
      expect((await receiptsNow()).map((row) => row.amountCents)).toEqual([held, owedCents].sort((a, b) => a - b));
      expect((await paymentFigures()).amountCents).toBe(cashCents);
      expect(alertsNow()).toMatchObject([{ amountCents: owedCents }]);
      // What the policy kept stays kept, and the refunded total waits for the task.
      expect(await creditsNow()).toEqual(credits);
      await expectBooksAgree({ netCents: keptCents, refundedCents, cancelCreditCents: refundedCents });

      const settled = [await tasksNow(), await receiptsNow(), await paymentFigures()];
      await deliverCash(cashCents);
      await deliverCash(cashCents);
      expect([await tasksNow(), await receiptsNow(), await paymentFigures()]).toEqual(settled);
      expect(alertsNow()).toHaveLength(1);
    });

    it.each(CASES)("HAND-CREDITED TWIN, $name at $percentage% back: at most one task, which says to check first and how to close it", async ({ before, cashCents, owedCents, keptCents, refundedCents }) => {
      await before();
      await creditedByHand(owedCents);
      await deliverCash(cashCents);
      await deliverCash(cashCents);
      const tasks = await tasksNow();
      expect(tasks).toMatchObject([{ amountCents: owedCents }]);
      expect(tasks[0].reason).toContain("Check the invoice in Xero and the bank statement first.");
      expect(tasks[0].reason).toContain('if it was already added as account credit by hand, as "Raised in error"');
      expect(alertsNow()).toHaveLength(1);
      await expectBooksAgree({ netCents: keptCents, refundedCents, cancelCreditCents: refundedCents });
    });

    it.each(CASES)("PAID BACK, $name at $percentage% back: marking the task paid moves the refunded total by the task alone", async ({ before, cashCents, owedCents, keptCents, refundedCents }) => {
      await before();
      await deliverCash(cashCents);
      await closeHandBackTask(owedCents);
      await expectBooksAgree({ netCents: keptCents, refundedCents: refundedCents + owedCents, cancelCreditCents: refundedCents });
      await deliverCash(cashCents);
      expect(await tasksNow()).toHaveLength(1);
    });
  });
});
