/**
 * Real-PostgreSQL proof of #5268 (`INV-PAY-169`): the developer's repair of a
 * dead card refund no Stuck States button can settle
 * (`card-refund-dead-row-repair.ts`), through the real locks, the real owed
 * figure and the real "Paid another way" close.
 *
 * - Procedure A lowers a superseded payment's refund to what its charge still
 *   holds; the close that was refused then records exactly that, in the
 *   booking ledger and in Xero, and card refunds plus the bank payment never
 *   add up to more than the charge took.
 * - A refuses a gap Stripe and the app do not both explain.
 * - Procedure B closes a row that owes nothing, and refuses while anything is
 *   owed, a Stripe refund is matched, Stripe and the app disagree, or the Xero
 *   dry run has a finding.
 * - Procedure C, and every dry run and refusal, writes nothing.
 * - A second apply writes nothing.
 * - Against "Paid another way" on the same row, whichever lands first is the
 *   row's one close; and a row that moved while a procedure waited for the
 *   Payment row is not claimed.
 * - Every write names the member who applied it and why.
 * No procedure asks Stripe for a refund, posts to the ledger or queues Xero.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions
 * (#1881), which imports this file so CI reaches it; it owns and cleans its own
 * `race-5268-` fixtures. Stripe is the harness's one shared double.
 */
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { releaseOnDisconnect } from "./support/release-on-disconnect";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const MEMBER_ID = "race-5268-member";
const LODGE_ID = "race-5268-lodge";
const BOOKING_ID = "race-5268-booking";
const PAYMENT_ID = "race-5268-payment";
const PRIMARY_TXN = "race-5268-txn-primary";
const SUPERSEDED_TXN = "race-5268-txn-superseded";
const PRIMARY_INTENT = "pi_race_5268_primary";
const SUPERSEDED_INTENT = "pi_race_5268_superseded";
const OTHER_DOOR_REFUND = "re_race_5268_other_door";
const CHECK_IN = new Date("2026-08-01T00:00:00.000Z");
const CHECK_OUT = new Date("2026-08-03T00:00:00.000Z");
const PRIMARY_CENTS = 13_000;
const SUPERSEDED_CENTS = 6_500;
const OTHER_DOOR_CENTS = 2_000;
const HELD_CENTS = SUPERSEDED_CENTS - OTHER_DOOR_CENTS;
const NOTE = "Checked in the Stripe dashboard with the treasurer";

const LEDGER_MIGRATION = "20260509090000_enrich_payment_refund_ledger";
const CUTOFF_MIGRATION = "20261115010000_card_refund_failed_later_cutoff";
const LOWERED = "booking-payment.card-refund.developer-repair-owed-lowered";
const CLOSED = "booking-payment.card-refund.developer-repair-closed";
const LOCK_POLL_TIMEOUT_MS = 5_000;

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let repairDeadCardRefund: (typeof import("@/lib/card-refund-dead-row-repair"))["repairDeadCardRefund"];
let givenUpCardRefundsOfBooking: (typeof import("@/lib/card-refund-dead-row-repair"))["givenUpCardRefundsOfBooking"];
let copy: typeof import("@/lib/card-refund-repair-copy");
let recordStripeRefundsAgainstTransaction: (typeof import("@/lib/payment-transactions"))["recordStripeRefundsAgainstTransaction"];
let listDeadCardRefunds: (typeof import("@/lib/card-refund-paid-another-way"))["listDeadCardRefunds"];
let closeCardRefundPaidAnotherWay: (typeof import("@/lib/card-refund-paid-another-way"))["closeCardRefundPaidAnotherWay"];
let PAID_ANOTHER_WAY_MARKER: string;
let DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING: string;
let realElapsedMs: (typeof import("@/lib/__tests__/helpers/clock"))["realElapsedMs"];
/** Its own connection, so it can hold a lock open while the repair waits on it; and one to watch the wait. */
let lockHolderClient: import("@prisma/client").PrismaClient;
let observerClient: import("@prisma/client").PrismaClient;
let keys: typeof import("@/lib/payment-recovery-keys");
let MAX_PAYMENT_RECOVERY_ATTEMPTS: number;
let harnessRole: { restore: () => void } | undefined;
let memberMoney: typeof import("@/lib/member-money");
let doors: typeof import("@/lib/member-money/doors");
let journalComparison: (typeof import("@/lib/booking-ledger-projection-census-journal"))["journalRefundPayableComparison"];
let journalFixtures: typeof import("./support/member-money-fixtures");
/** Whole seconds after the refund ledger and the failed-later cutoff arrived on this database: when the row was raised. */
let raisedSeconds = 0;

(RUN ? describe : describe.skip)(
  "the developer's repair of a dead card refund no button can settle - real PostgreSQL (#5268)",
  { timeout: 60_000 },
  () => {
    /** Every Stripe refund anything asked for. The repair must ask for none. */
    let asked: number[] = [];
    /** What Stripe lists on the superseded charge. */
    let onStripe: Stripe.Refund[] = [];
    let operationId = "";

    async function deleteBookingRows() {
      await prisma.emailLog.deleteMany({ where: { bookingId: BOOKING_ID } });
      const operations = await prisma.paymentRecoveryOperation.findMany({ where: { bookingId: BOOKING_ID }, select: { id: true } });
      await prisma.auditLog.deleteMany({
        where: {
          OR: [
            { targetId: { in: [BOOKING_ID, PAYMENT_ID] } },
            { entityId: { in: [BOOKING_ID, PAYMENT_ID, ...operations.map((row) => row.id)] } },
          ],
        },
      });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [BOOKING_ID, PAYMENT_ID] } } });
      await prisma.xeroObjectLink.deleteMany({ where: { localId: { in: [BOOKING_ID, PAYMENT_ID] } } });
      await releaseBookingFinancialHistoryForTeardown(prisma, [BOOKING_ID]);
      await prisma.manualRefundTask.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.paymentRefund.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.payment.updateMany({ where: { id: PAYMENT_ID }, data: { settledByTransactionId: null } });
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.payment.deleteMany({ where: { id: PAYMENT_ID } });
      await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
    }

    async function deleteFixtures() {
      await deleteBookingRows();
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: MEMBER_ID } });
    }

    /** A paid, invoiced booking whose superseded ask was captured anyway; its refund, with no stored plan, given up on. */
    async function seedDeadSupersededRefund(): Promise<string> {
      await prisma.booking.create({
        data: { id: BOOKING_ID, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, status: "PAID", totalPriceCents: PRIMARY_CENTS, finalPriceCents: PRIMARY_CENTS },
      });
      await prisma.payment.create({
        data: { id: PAYMENT_ID, bookingId: BOOKING_ID, amountCents: PRIMARY_CENTS + SUPERSEDED_CENTS, source: "STRIPE", status: "SUCCEEDED", xeroInvoiceId: "inv_race_5268" },
      });
      await prisma.paymentTransaction.create({
        data: { id: PRIMARY_TXN, paymentId: PAYMENT_ID, kind: "PRIMARY", source: "STRIPE", stripePaymentIntentId: PRIMARY_INTENT, amountCents: PRIMARY_CENTS, status: "SUCCEEDED" },
      });
      await prisma.paymentTransaction.create({
        data: { id: SUPERSEDED_TXN, paymentId: PAYMENT_ID, kind: "ADDITIONAL", source: "STRIPE", stripePaymentIntentId: SUPERSEDED_INTENT, amountCents: SUPERSEDED_CENTS, status: "SUCCEEDED" },
      });
      const row = await prisma.paymentRecoveryOperation.create({
        data: {
          type: "REFUND_SUPERSEDED_PAYMENT",
          status: "FAILED",
          attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS,
          bookingId: BOOKING_ID,
          paymentId: PAYMENT_ID,
          paymentTransactionId: SUPERSEDED_TXN,
          paymentIntentId: SUPERSEDED_INTENT,
          amountCents: SUPERSEDED_CENTS,
          idempotencyKey: keys.buildSupersededPaymentRefundRecoveryIdempotencyKey(SUPERSEDED_TXN, SUPERSEDED_INTENT),
          nextRetryAt: null,
          lastError: "Your card does not support this type of refund.",
          createdAt: new Date(raisedSeconds * 1000),
        },
      });
      return row.id;
    }

    /** A card refund another door made on the superseded charge. */
    const stripeRefund = (id: string, cents: number, status: string, createdSeconds: number) =>
      ({
        id,
        object: "refund",
        amount: cents,
        currency: "nzd",
        status,
        reason: "requested_by_customer",
        created: createdSeconds,
        charge: "ch_race_5268_superseded",
        payment_intent: SUPERSEDED_INTENT,
        metadata: keys.buildBookingModificationRefundMetadata(BOOKING_ID, "date_change_price_decrease"),
      }) as unknown as Stripe.Refund;

    /** Recorded by the ledger writer `charge.refunded` and the doors share, and listed by Stripe. */
    async function recordOnCharge(refund: Stripe.Refund) {
      await recordStripeRefundsAgainstTransaction({
        paymentId: PAYMENT_ID,
        paymentTransactionId: SUPERSEDED_TXN,
        refunds: [refund] as never,
        fallbackPaymentIntentId: SUPERSEDED_INTENT,
      });
      onStripe = [...onStripe.filter((each) => each.id !== refund.id), refund];
    }

    /** The issue's state: part of the superseded charge went back by another door before its refund was raised. */
    const seedGap = (cents = OTHER_DOOR_CENTS) => recordOnCharge(stripeRefund(OTHER_DOOR_REFUND, cents, "succeeded", raisedSeconds - 60));

    const rowNow = (id = operationId) => prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id } });
    /**
     * The repair's audit rows, by action name. Under the frozen test clock every
     * row carries one `createdAt`, so the time they were written is no order at
     * all: the order here is the action's name, and each step is asserted as it
     * is taken.
     */
    const repairAudits = () =>
      prisma.auditLog.findMany({
        where: { entityId: operationId, action: { in: [LOWERED, CLOSED] } },
        orderBy: [{ action: "asc" }, { id: "asc" }],
        select: { action: true, details: true, category: true, severity: true, memberId: true, actorMemberId: true },
      });
    const repairAuditActions = async () => (await repairAudits()).map((row) => row.action);

    /**
     * Review finding 1: the booking in the member-money journal, as the row's first attempt left it. Its R01, then
     * the superseded charge's refund debt (R05, capture-return) at `debtCents`, as the reservation step posts it at
     * the row's face before Stripe gave up.
     */
    async function seedJournal(debtCents = SUPERSEDED_CENTS) {
      const context = journalFixtures.memberMoneyTestContext();
      const where = { bookingId: BOOKING_ID, lodgeId: LODGE_ID };
      const debtor = { kind: "MEMBER" as const, memberId: MEMBER_ID };
      const chargeKey = memberMoney.memberMoneyEventKeys.bookingCharge(BOOKING_ID);
      await prisma.$transaction((tx) => memberMoney.postMemberMoneyEvent(tx, context, {
        kind: "CHARGE", eventKey: chargeKey, origin: "APP", source: { kind: "BOOKING", id: BOOKING_ID, version: "1" }, reason: "Synthetic R01",
        obligations: [{ key: chargeKey, kind: "CHARGE", debtor, faceCents: PRIMARY_CENTS, evidence: {} }],
        legs: [
          { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: PRIMARY_CENTS, booking: where, debtor, obligationKey: chargeKey, evidence: {} },
          { type: "revenue", account: "BOOKING_REVENUE", side: "CREDIT", grossCents: PRIMARY_CENTS, booking: where, chargeIdentity: `booking:${BOOKING_ID}:test`,
            taxAnchorDate: journalFixtures.MEMBER_MONEY_TEST_TAX_ANCHOR, evidence: {} },
        ] }));
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        await doors.postRefundObligation(tx, context, { bookingId: BOOKING_ID, scope: "capture-return", id: SUPERSEDED_INTENT, amountCents: debtCents, origin: "APP", debtorRead: "booking-row" });
      });
    }

    /** Report v3 (`JOURNAL_REFUND_PAYABLE`) for the booking, as the nightly money check reads it: the journal's open refund payable against the open rows. */
    async function refundPayable() {
      const facts = (await prisma.$transaction((tx) => memberMoney.readBookingHandBackJournal(tx, [BOOKING_ID]))).get(BOOKING_ID);
      const recoveryOperations = await prisma.paymentRecoveryOperation.findMany({ where: { bookingId: BOOKING_ID } });
      const { identity } = journalComparison({ booking: { id: BOOKING_ID }, journal: { charged: true }, handBacks: facts, recoveryOperations } as never);
      return { status: identity.status, journal: identity.columnCents, rows: identity.ledgerCents };
    }
    /** What every repair audit row carries: who applied it, why, and that it is a critical payment entry. */
    const audited = (action: string) => ({ action, details: NOTE, category: "payment", severity: "critical", memberId: MEMBER_ID, actorMemberId: MEMBER_ID });
    const repair = (procedure: "A" | "B" | "C", apply = false, xero: string[] = []) =>
      repairDeadCardRefund({ operationId, procedure, apply, note: apply ? NOTE : null, actorMemberId: apply ? MEMBER_ID : null, dependencies: { readXeroFindings: async () => xero } });
    const bankClose = (cents: number) =>
      closeCardRefundPaidAnotherWay({ operationId, amountCents: cents, expectedOwedCents: cents, paidBack: "full", note: "Bank transfer", actingMemberId: MEMBER_ID });

    /** Nothing a settlement or a refund writes: no bank record, no ledger line, no Xero row, no Stripe request. */
    async function expectNoMoneyMoved(refundedCents: number) {
      expect(asked).toEqual([]);
      expect(await prisma.manualRefundTask.count({ where: { bookingId: BOOKING_ID } })).toBe(0);
      expect(await prisma.bookingLedgerLine.count({ where: { bookingId: BOOKING_ID, kind: "BANK_REFUND" } })).toBe(0);
      expect(await prisma.xeroSyncOperation.count({ where: { localId: { in: [BOOKING_ID, PAYMENT_ID] } } })).toBe(0);
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } })).refundedAmountCents).toBe(refundedCents);
      expect((await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: SUPERSEDED_TXN } })).refundedAmountCents).toBe(refundedCents);
    }

    async function waitForBlockedBy(blockerPid: number) {
      const startedAt = process.hrtime.bigint();
      while (realElapsedMs(startedAt) < LOCK_POLL_TIMEOUT_MS) {
        const rows = await observerClient.$queryRaw<Array<{ count: number }>>`
          SELECT COUNT(*)::int AS "count" FROM pg_stat_activity
          WHERE datname = current_database() AND ${blockerPid}::int = ANY(pg_blocking_pids(pid))
        `;
        if ((rows[0]?.count ?? 0) >= 1) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`Timed out waiting for the repair to queue behind pid ${blockerPid}.`);
    }

    /**
     * A writer WITHOUT `lock(1)` - the shape of every Stripe refund recorder and
     * the failed-later writer - that takes the Payment row, changes the dead row
     * and holds until released. The repair started meanwhile has already re-read
     * the row under `lock(1)` and waits for the Payment row, so only its claim
     * can see the change. Resolves once the change is made (uncommitted).
     */
    async function movedUnderThePaymentRow(data: Parameters<typeof prisma.paymentRecoveryOperation.update>[0]["data"]) {
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let ready!: (pid: number) => void;
      const started = new Promise<number>((resolve) => {
        ready = resolve;
      });
      const done = lockHolderClient.$transaction(
        async (tx) => {
          const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
          await tx.$executeRaw`SELECT 1 FROM "Payment" WHERE "id" = ${PAYMENT_ID} FOR NO KEY UPDATE`;
          await tx.paymentRecoveryOperation.update({ where: { id: operationId }, data });
          ready(pid);
          await released;
        },
        { timeout: 20_000 },
      );
      return { pid: await started, release, done };
    }

    /** One procedure applied while the row moves under the Payment row: what the procedure answered once the mover committed. */
    async function repairedWhileMoved(procedure: "A" | "B", data: Parameters<typeof movedUnderThePaymentRow>[0]) {
      const holder = await movedUnderThePaymentRow(data);
      // Settled into a value at once, so nothing is reported unhandled while the wait is watched.
      const repairing = repair(procedure, true).then((report) => ({ report }), (error: unknown) => ({ error }));
      await waitForBlockedBy(holder.pid);
      holder.release();
      await holder.done;
      const settled = await repairing;
      if ("error" in settled) throw settled.error;
      return settled.report;
    }

    /** Refused or reported: the row exactly as it was, and no repair audit row. */
    async function expectUnwritten(before: Awaited<ReturnType<typeof rowNow>>) {
      expect(await rowNow()).toEqual(before);
      expect(await repairAudits()).toEqual([]);
    }

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "#5268 dead card refund repair");
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
      harnessRole = declareEnvironmentRoleForSuite("non-production");
      ({ repairDeadCardRefund, givenUpCardRefundsOfBooking } = await import("@/lib/card-refund-dead-row-repair"));
      copy = await import("@/lib/card-refund-repair-copy");
      ({ recordStripeRefundsAgainstTransaction } = await import("@/lib/payment-transactions"));
      ({ listDeadCardRefunds, closeCardRefundPaidAnotherWay, PAID_ANOTHER_WAY_MARKER } = await import("@/lib/card-refund-paid-another-way"));
      ({ DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING } = await import("@/lib/card-refund-dead-row"));
      ({ realElapsedMs } = await import("@/lib/__tests__/helpers/clock"));
      const [{ PrismaClient: SeparatePrismaClient }, { createPrismaPgAdapter }] = await Promise.all([import("@prisma/client"), import("@/lib/prisma-adapter")]);
      const separate = (applicationName: string) => {
        const url = new URL(RACE_DB_URL);
        url.searchParams.set("connection_limit", "1");
        url.searchParams.set("application_name", applicationName);
        return releaseOnDisconnect(new SeparatePrismaClient<import("@prisma/client").Prisma.PrismaClientOptions>({ adapter: createPrismaPgAdapter(url.toString()) }));
      };
      lockHolderClient = separate("race-5268-holder");
      observerClient = separate("race-5268-observer");
      await Promise.all([lockHolderClient.$connect(), observerClient.$connect()]);
      keys = await import("@/lib/payment-recovery-keys");
      ({ MAX_PAYMENT_RECOVERY_ATTEMPTS } = await import("@/lib/payment-recovery-constants"));
      memberMoney = await import("@/lib/member-money");
      doors = await import("@/lib/member-money/doors");
      ({ journalRefundPayableComparison: journalComparison } = await import("@/lib/booking-ledger-projection-census-journal"));
      journalFixtures = await import("./support/member-money-fixtures");

      // Refunds made on this install since the refund ledger and the failed-later cutoff arrived. Read, never rewritten.
      const rows = await prisma.$queryRaw<Array<{ finished_at: Date | null }>>`
        SELECT "finished_at" FROM "_prisma_migrations" WHERE "migration_name" IN (${LEDGER_MIGRATION}, ${CUTOFF_MIGRATION})`;
      if (rows.length !== 2 || rows.some((row) => row.finished_at === null)) {
        throw new Error("The race database lacks the refund ledger migrations: run prisma migrate deploy against it first.");
      }
      raisedSeconds = Math.max(...rows.map((row) => Math.floor(row.finished_at!.getTime() / 1000))) + 7_200;

      await deleteFixtures();
      await prisma.member.create({
        data: { id: MEMBER_ID, email: `${MEMBER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Ada", lastName: "Proof", ageTier: "ADULT" },
      });
      await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 5268 Lodge", slug: "race-5268" } });
    }, 60_000);

    beforeEach(async () => {
      await deleteBookingRows();
      resetStripeRaceHooks();
      asked = [];
      onStripe = [];
      stripeRaceHooks.refund = async (args) => {
        asked.push(args.amountCents);
        throw new Error("The repair must never ask Stripe for a refund.");
      };
      stripeRaceHooks.listRefunds = async (intentId) => (intentId === SUPERSEDED_INTENT ? onStripe : []);
      operationId = await seedDeadSupersededRefund();
    });

    afterEach(() => {
      resetStripeRaceHooks();
    });

    afterAll(async () => {
      try {
        resetStripeRaceHooks();
        await Promise.all([lockHolderClient, observerClient].map((client) => (client ? client.$disconnect().catch(() => {}) : Promise.resolve())));
        if (typeof prisma !== "undefined") await deleteFixtures();
      } finally {
        harnessRole?.restore();
      }
    });

    it("procedure A lowers the refund to what its charge holds, Paid another way then closes it with matching ledger and Xero amounts, and the member is never paid more than the charge took", async () => {
      await seedGap();
      // The state: the close is refused, and its refusal names procedure A.
      const stuck = (await listDeadCardRefunds()).find((row) => row.operationId === operationId);
      expect(stuck).toMatchObject({ owedCents: SUPERSEDED_CENTS, paidAnotherWayRefusal: null });
      // The screen names the booking; the developer finds the refund's id from it.
      expect(await givenUpCardRefundsOfBooking(stuck?.bookingId ?? "")).toEqual([
        expect.objectContaining({ operationId, type: "REFUND_SUPERSEDED_PAYMENT", amountCents: SUPERSEDED_CENTS }),
      ]);
      await expect(bankClose(SUPERSEDED_CENTS)).rejects.toMatchObject({ status: 409, message: copy.SUPERSEDED_CHARGE_GAP_CLOSE_REFUSAL });
      const before = await rowNow();

      // Dry run first: it says what it would write, and writes nothing.
      const dryRun = await repair("A");
      expect(dryRun).toMatchObject({
        mode: "dry-run",
        outcome: "would-write",
        change: { kind: "owed-lowered", fromAmountCents: SUPERSEDED_CENTS, toAmountCents: HELD_CENTS, gapCents: OTHER_DOOR_CENTS, explainedByStripeRefundIds: [OTHER_DOOR_REFUND] },
        owed: { ownUnsentCents: SUPERSEDED_CENTS, owedCents: SUPERSEDED_CENTS },
      });
      await expectUnwritten(before);

      const applied = await repair("A", true);
      expect(applied).toMatchObject({ mode: "apply", outcome: "written", change: { kind: "owed-lowered", toAmountCents: HELD_CENTS } });
      expect(applied.next).toContain("Paid another way");
      // What A cannot decide is said in the dry run, before anything is applied: the money already back may have been another debt's.
      expect(dryRun.messages.join(" ")).toContain("Before applying, check the 20.00");
      expect(dryRun.messages.join(" ")).toContain(`Given to no card refund (a Stripe dashboard refund, or one older than the refund records): ${OTHER_DOOR_REFUND} 20.00`);
      // No journal debt on this booking: nothing is posted there.
      expect(applied.messages.join(" ")).toContain("this refund's debt is not in the journal");
      // Only the amount moved: the row is still given up on, on the same plan and error.
      expect(await rowNow()).toEqual({ ...before, amountCents: HELD_CENTS, updatedAt: expect.any(Date) });
      // The audit row names who applied it and why.
      expect(await repairAudits()).toEqual([audited(LOWERED)]);
      await expectNoMoneyMoved(OTHER_DOOR_CENTS);

      // A second apply finds nothing to write.
      expect(await repair("A", true)).toMatchObject({ outcome: "nothing-to-do", change: null });
      expect((await rowNow()).amountCents).toBe(HELD_CENTS);
      expect(await repairAudits()).toHaveLength(1);

      // The button that was refused now closes it, for exactly what the charge held.
      const listed = (await listDeadCardRefunds()).find((row) => row.operationId === operationId);
      expect(listed).toMatchObject({ owedCents: HELD_CENTS, paidAnotherWayRefusal: null });
      await expect(bankClose(SUPERSEDED_CENTS)).rejects.toMatchObject({ status: 409 });
      const closed = await bankClose(HELD_CENTS);
      expect(closed).toMatchObject({ amountCents: HELD_CENTS, owedCents: HELD_CENTS });
      expect(await rowNow()).toMatchObject({ status: "SUCCEEDED", amountCents: HELD_CENTS });
      const records = await prisma.manualRefundTask.findMany({ where: { bookingId: BOOKING_ID } });
      expect(records.map((record) => record.amountCents)).toEqual([HELD_CENTS]);
      const lines = await prisma.bookingLedgerLine.findMany({ where: { bookingId: BOOKING_ID, kind: "BANK_REFUND" } });
      expect(lines.map((line) => line.amountCents)).toEqual([-HELD_CENTS]);
      // Xero is told the bank amount, never the row's first amount.
      const xero = await prisma.xeroSyncOperation.findMany({ where: { localModel: "Payment", localId: PAYMENT_ID } });
      const xeroAmounts = xero.flatMap((row) => {
        const cents = (row.requestPayload as { refundAmountCents?: number } | null)?.refundAmountCents;
        return cents === undefined ? [] : [cents];
      });
      expect(closed.xeroQueued).not.toBe("none");
      expect(xeroAmounts).toEqual([HELD_CENTS]);
      expect(xero.map((row) => (row.requestPayload as { refundMethod?: string } | null)?.refundMethod)).toEqual(["internet-banking"]);

      // Paid twice? Card refunds on the charge plus the bank payment are exactly what the charge took.
      const cardCents = (await prisma.paymentRefund.findMany({ where: { paymentTransactionId: SUPERSEDED_TXN } })).reduce((sum, refund) => sum + refund.amountCents, 0);
      expect(cardCents + records.reduce((sum, record) => sum + (record.amountCents ?? 0), 0)).toBe(SUPERSEDED_CENTS);
      expect((await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: SUPERSEDED_TXN } })).refundedAmountCents).toBe(SUPERSEDED_CENTS);
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } })).refundedAmountCents).toBe(SUPERSEDED_CENTS);
      expect(asked).toEqual([]);
      // Nothing is left to repair or close.
      expect(await repair("A", true)).toMatchObject({ outcome: "nothing-to-do" });
      expect(await repair("B", true)).toMatchObject({ outcome: "nothing-to-do" });
    });

    it("procedure A refuses a gap Stripe and the app do not both explain, and writes nothing", async () => {
      await seedGap();
      const before = await rowNow();

      // Stripe holds a refund on the charge the app has not recorded.
      const recorded = onStripe;
      onStripe = [...recorded, stripeRefund("re_race_5268_unrecorded", 1_000, "succeeded", raisedSeconds - 30)];
      const unrecorded = await repair("A", true);
      expect(unrecorded.outcome).toBe("refused");
      expect(unrecorded.messages.join(" ")).toContain("re_race_5268_unrecorded");
      expect(unrecorded.messages.join(" ")).toContain("the app has not recorded it");
      await expectUnwritten(before);

      // Stripe says the refund the app counts did not go back.
      onStripe = [stripeRefund(OTHER_DOOR_REFUND, OTHER_DOOR_CENTS, "failed", raisedSeconds - 60)];
      const notHeld = await repair("A", true);
      expect(notHeld.outcome).toBe("refused");
      expect(notHeld.messages.join(" ")).toContain("Stripe does not hold it as a refund that went back");
      await expectUnwritten(before);

      // Stripe cannot be read.
      stripeRaceHooks.listRefunds = async () => {
        throw new Error("Stripe is down");
      };
      const unreadable = await repair("A", true);
      expect(unreadable.outcome).toBe("refused");
      expect(unreadable.messages.join(" ")).toContain("could not be read");
      await expectUnwritten(before);
      stripeRaceHooks.listRefunds = async (intentId) => (intentId === SUPERSEDED_INTENT ? onStripe : []);
      onStripe = recorded;

      // Part of the charge went back another way than the card: the refunded total is more than its card refunds.
      await prisma.paymentTransaction.update({ where: { id: SUPERSEDED_TXN }, data: { refundedAmountCents: OTHER_DOOR_CENTS + 500 } });
      const byHand = await repair("A", true);
      expect(byHand.outcome).toBe("refused");
      expect(byHand.messages.join(" ")).toContain("went back another way than the card");
      await expectUnwritten(before);
      await prisma.paymentTransaction.update({ where: { id: SUPERSEDED_TXN }, data: { refundedAmountCents: OTHER_DOOR_CENTS } });

      // A stored plan the repair cannot lower exactly (two unsent slices) is never edited (review finding 2(a) lowers only one).
      await prisma.paymentRecoveryOperation.update({
        where: { id: operationId },
        data: { allocationPlan: [{ paymentTransactionId: SUPERSEDED_TXN, amountCents: 4_000 }, { paymentTransactionId: SUPERSEDED_TXN, amountCents: 2_500 }] },
      });
      const planned = await rowNow();
      const stored = await repair("A", true);
      expect(stored.outcome).toBe("refused");
      expect(stored.messages.join(" ")).toContain("not one unsent slice on its own charge");
      await expectUnwritten(planned);
      await expectNoMoneyMoved(OTHER_DOOR_CENTS);
    });

    it("procedure A refuses a row it was not written for: another kind of refund, another card payment, more than the charge took, a short payment, or a refund that failed later", async () => {
      await seedGap();
      const before = await rowNow();
      const refusal = async (expected: string, unchanged = before) => {
        const report = await repair("A", true);
        expect(report.outcome).toBe("refused");
        expect(report.messages.join(" ")).toContain(expected);
        expect(report.change).toBeNull();
        expect(await rowNow()).toEqual(unchanged);
        expect(await repairAudits()).toEqual([]);
      };
      const restore = () => prisma.paymentRecoveryOperation.update({ where: { id: operationId }, data: { type: before.type, amountCents: before.amountCents, updatedAt: before.updatedAt } });

      // The row asks for more than its charge ever took.
      await prisma.paymentRecoveryOperation.update({ where: { id: operationId }, data: { amountCents: SUPERSEDED_CENTS + 500 } });
      await refusal("more than the 65.00 its charge took", await rowNow());
      await restore();

      // Not a superseded payment's refund.
      await prisma.paymentRecoveryOperation.update({ where: { id: operationId }, data: { type: "REFUND_BOOKING_MODIFICATION" } });
      await refusal("only for a superseded payment's refund", await rowNow());
      await restore();

      // The charge on the row's payment is not the card payment the row names.
      await prisma.paymentTransaction.update({ where: { id: SUPERSEDED_TXN }, data: { stripePaymentIntentId: "pi_race_5268_renamed" } });
      await refusal("is not the card payment the refund names");
      await prisma.paymentTransaction.update({ where: { id: SUPERSEDED_TXN }, data: { stripePaymentIntentId: SUPERSEDED_INTENT } });

      // The payment as a whole holds less than the charge does: lowering the row would still not let the close through,
      // so it is C's (delta review 1: `supersededCloseShortfall`, `payment-short`), as Paid another way's refusal says.
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: PRIMARY_CENTS + SUPERSEDED_CENTS - HELD_CENTS + 1_000 } });
      await refusal("lowering the refund to that would still not let Paid another way close it");
      await expect(bankClose(HELD_CENTS - 1_000)).rejects.toMatchObject({ status: 409, message: copy.SUPERSEDED_PAYMENT_GAP_CLOSE_REFUSAL });
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: OTHER_DOOR_CENTS } });

      // Another refund on the charge failed later and has still to go back to the card.
      const failedLaterKey = keys.buildCardRefundFailedLaterRecoveryKey("re_race_5268_failed_later");
      await prisma.paymentRecoveryOperation.create({
        data: {
          type: "REFUND_BOOKING_MODIFICATION",
          status: "PENDING",
          attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS,
          bookingId: BOOKING_ID,
          paymentId: PAYMENT_ID,
          paymentIntentId: SUPERSEDED_INTENT,
          amountCents: 500,
          idempotencyKey: failedLaterKey,
          stripeKeyPrefix: failedLaterKey,
          allocationPlan: [{ paymentTransactionId: SUPERSEDED_TXN, amountCents: 500 }],
          nextRetryAt: new Date(raisedSeconds * 1000),
          createdAt: new Date((raisedSeconds + 10) * 1000),
        },
      });
      await refusal("failed later and has not gone back to the card yet");
      await expectNoMoneyMoved(OTHER_DOOR_CENTS);
    });

    it("procedure A leaves a row alone whose charge is not what stops the close: the payment is short, not the charge", async () => {
      // Nothing went back on the superseded charge; the payment's refunded total says most of it is gone.
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: PRIMARY_CENTS + 2_000 } });
      const before = await rowNow();
      const report = await repair("A", true);
      expect(report.outcome).toBe("refused");
      expect(report.messages.join(" ")).toContain("the charge is not what stops Paid another way");
      expect(report.messages.join(" ")).toContain("45.00 reads as owed");
      // Review finding 2(b): no procedure writes it; C reports it for the owner.
      expect(report.messages.join(" ")).toContain("run procedure C and take its report to the club's owner");
      await expectUnwritten(before);
    });

    it("review finding 1: with the row's debt in the member-money journal, procedure A then Paid another way leave the nightly money check agreeing at every step", async () => {
      await seedJournal();
      await seedGap();
      // The issue's state: the journal holds the row's whole first face, and the row asks for it.
      expect(await refundPayable()).toEqual({ status: "AGREE", journal: SUPERSEDED_CENTS, rows: SUPERSEDED_CENTS });

      const dryRun = await repair("A");
      expect(dryRun.outcome).toBe("would-write");
      expect(dryRun.messages.join(" ")).toContain("loses 20.00 with the row");
      const lowering = memberMoney.memberMoneyEventKeys.cardRefundRepairLowered(operationId, [OTHER_DOOR_REFUND]);
      expect(await prisma.memberMoneyEvent.findUnique({ where: { eventKey: lowering } })).toBeNull();

      expect((await repair("A", true)).outcome).toBe("written");
      expect(await prisma.memberMoneyEvent.findUnique({ where: { eventKey: lowering } })).not.toBeNull();
      expect(await refundPayable()).toEqual({ status: "AGREE", journal: HELD_CENTS, rows: HELD_CENTS });

      expect(await bankClose(HELD_CENTS)).toMatchObject({ amountCents: HELD_CENTS });
      // Closed, and the journal's debt is paid to nothing: no open refund payable is left behind for the nightly check.
      expect(await refundPayable()).toEqual({ status: "AGREE", journal: 0, rows: 0 });
      expect(asked).toEqual([]);
    });

    it("review finding 2(a): a row Stripe refused once keeps a one-slice plan; a later refund of another amount fills no slice, A lowers the row and its slice, and Paid another way then closes it", async () => {
      const plan = [{ paymentTransactionId: SUPERSEDED_TXN, amountCents: SUPERSEDED_CENTS, stripeKeySuffix: "refused1" }];
      await prisma.paymentRecoveryOperation.update({ where: { id: operationId }, data: { allocationPlan: plan } });
      // A $20.00 refund made in the Stripe dashboard after the row was raised: of another amount, so it fills no slice.
      await recordOnCharge(stripeRefund(OTHER_DOOR_REFUND, OTHER_DOOR_CENTS, "succeeded", raisedSeconds + 60));
      await expect(bankClose(SUPERSEDED_CENTS)).rejects.toMatchObject({ status: 409, message: copy.SUPERSEDED_CHARGE_GAP_CLOSE_REFUSAL });

      const applied = await repair("A", true);
      expect(applied).toMatchObject({ outcome: "written", change: { toAmountCents: HELD_CENTS, toAllocationPlan: [{ ...plan[0], amountCents: HELD_CENTS }] } });
      expect(await rowNow()).toMatchObject({ status: "FAILED", amountCents: HELD_CENTS, allocationPlan: [{ ...plan[0], amountCents: HELD_CENTS }] });
      expect(await bankClose(HELD_CENTS)).toMatchObject({ amountCents: HELD_CENTS });
      const cardCents = (await prisma.paymentRefund.findMany({ where: { paymentTransactionId: SUPERSEDED_TXN } })).reduce((sum, refund) => sum + refund.amountCents, 0);
      expect(cardCents + HELD_CENTS).toBe(SUPERSEDED_CENTS);
      expect(asked).toEqual([]);
    });

    it("review finding 3: a gap refund the app gives to another card refund is refused without --acknowledge-other-refunds, and written and audited with it", async () => {
      // An edit review's refund, raised after the superseded row with an exact $20.00 slice on the old charge, made and closed.
      const review = await prisma.paymentRecoveryOperation.create({
        data: {
          type: "REFUND_BOOKING_MODIFICATION", status: "SUCCEEDED", attempts: 1, bookingId: BOOKING_ID, paymentId: PAYMENT_ID, paymentTransactionId: SUPERSEDED_TXN,
          paymentIntentId: SUPERSEDED_INTENT, amountCents: OTHER_DOOR_CENTS, idempotencyKey: `${keys.EDIT_FINANCIAL_REVIEW_REFUND_RECOVERY_PREFIX}race-5268-review`,
          allocationPlan: [{ paymentTransactionId: SUPERSEDED_TXN, amountCents: OTHER_DOOR_CENTS }], nextRetryAt: null,
          createdAt: new Date((raisedSeconds + 30) * 1000), succeededAt: new Date((raisedSeconds + 120) * 1000),
        },
      });
      await recordOnCharge(stripeRefund(OTHER_DOOR_REFUND, OTHER_DOOR_CENTS, "succeeded", raisedSeconds + 60));
      const before = await rowNow();
      const refused = await repair("A", true);
      expect(refused.outcome).toBe("refused");
      expect(refused.messages.join(" ")).toContain(`${OTHER_DOOR_REFUND} 20.00 (card refund ${review.id})`);
      await expectUnwritten(before);

      expect(refused.messages.join(" ")).toContain(`--acknowledge-other-refunds ${OTHER_DOOR_CENTS}`);
      // Review item 3: an acknowledgement of another share than the one read under the locks writes nothing.
      const wrongShare = await repairDeadCardRefund({ operationId, procedure: "A", apply: true, note: NOTE, actorMemberId: MEMBER_ID, acknowledgeOtherRefundsCents: OTHER_DOOR_CENTS - 1,
        dependencies: { readXeroFindings: async () => [] } });
      expect(wrongShare.outcome).toBe("refused");
      await expectUnwritten(before);

      const applied = await repairDeadCardRefund({ operationId, procedure: "A", apply: true, note: NOTE, actorMemberId: MEMBER_ID, acknowledgeOtherRefundsCents: OTHER_DOOR_CENTS,
        dependencies: { readXeroFindings: async () => [] } });
      expect(applied).toMatchObject({ outcome: "written", change: { toAmountCents: HELD_CENTS, acknowledgedOwedElsewhereCents: OTHER_DOOR_CENTS } });
      const [audit] = await prisma.auditLog.findMany({ where: { entityId: operationId, action: LOWERED }, select: { metadata: true } });
      expect(audit?.metadata).toMatchObject({ acknowledgedOtherRefundsCents: OTHER_DOOR_CENTS, change: { acknowledgedOwedElsewhereCents: OTHER_DOOR_CENTS } });
    });

    it("review finding 1: a charge that holds nothing, with the row's debt in the journal: A takes the whole debt with the row, and B then closes it agreeing", async () => {
      await seedJournal();
      await seedGap(SUPERSEDED_CENTS);
      expect((await repair("A", true)).outcome).toBe("written");
      expect(await refundPayable()).toEqual({ status: "AGREE", journal: 0, rows: 0 });
      expect((await repair("B", true)).outcome).toBe("written");
      expect(await refundPayable()).toEqual({ status: "AGREE", journal: 0, rows: 0 });
    });

    it("review item 4: procedure B on its own takes the row's whole unsent debt out of the journal: a row with 65.00 of its own unsent on a payment holding nothing, closed by B, leaves the nightly money check agreeing", async () => {
      await seedJournal();
      // Both charges went back to the card before the refund was raised, so neither refund is matched to the row:
      // it still has its whole 65.00 unsent, and the payment holds nothing.
      await seedGap(SUPERSEDED_CENTS);
      const primaryBack = { ...stripeRefund("re_race_5268_primary_back", PRIMARY_CENTS, "succeeded", raisedSeconds - 30), charge: "ch_race_5268_primary", payment_intent: PRIMARY_INTENT } as unknown as Stripe.Refund;
      await recordStripeRefundsAgainstTransaction({ paymentId: PAYMENT_ID, paymentTransactionId: PRIMARY_TXN, refunds: [primaryBack] as never, fallbackPaymentIntentId: PRIMARY_INTENT });
      stripeRaceHooks.listRefunds = async (intentId) => (intentId === SUPERSEDED_INTENT ? onStripe : intentId === PRIMARY_INTENT ? [primaryBack] : []);
      expect(await refundPayable()).toEqual({ status: "AGREE", journal: SUPERSEDED_CENTS, rows: SUPERSEDED_CENTS });

      const dryRun = await repair("B");
      expect(dryRun).toMatchObject({ outcome: "would-write", change: { kind: "closed", journalCents: SUPERSEDED_CENTS }, owed: { ownUnsentCents: SUPERSEDED_CENTS, owedCents: 0 } });
      expect(dryRun.messages.join(" ")).toContain("loses 65.00 with the row");
      expect(await refundPayable()).toEqual({ status: "AGREE", journal: SUPERSEDED_CENTS, rows: SUPERSEDED_CENTS });

      expect((await repair("B", true)).outcome).toBe("written");
      expect(await rowNow()).toMatchObject({ status: "SUCCEEDED", lastError: copy.DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER });
      // MUTATION: B's journal cut at nothing would leave 65.00 of debt open against no row.
      expect(await refundPayable()).toEqual({ status: "AGREE", journal: 0, rows: 0 });
      expect(await prisma.memberMoneyEvent.findUnique({ where: { eventKey: memberMoney.memberMoneyEventKeys.cardRefundRepairLowered(operationId, ["closed"]) } })).not.toBeNull();
      expect(asked).toEqual([]);
    });

    it("delta review 2: an open hand-back on the booking puts a superseded row whose charge holds enough in the payment-short state: Paid another way and procedure A both send it to C (#5656), and nothing is written", async () => {
      // $150.00 owed back by hand is counted first: the payment holds $195.00, so only $45.00 reads as owed while the charge holds the row's whole $65.00.
      await prisma.manualRefundTask.create({
        data: { bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", amountCents: PRIMARY_CENTS + OTHER_DOOR_CENTS, reason: "Owed back by hand (race proof)" },
      });
      const before = await rowNow();
      await expect(bankClose(HELD_CENTS)).rejects.toMatchObject({ status: 409, message: copy.SUPERSEDED_PAYMENT_GAP_CLOSE_REFUSAL });
      const report = await repair("A", true);
      expect(report).toMatchObject({ outcome: "refused", owed: { ownUnsentCents: SUPERSEDED_CENTS, owedCents: HELD_CENTS } });
      expect(report.messages.join(" ")).toContain("the charge is not what stops Paid another way");
      expect(report.messages.join(" ")).toContain("issue #5656");
      await expectUnwritten(before);
      // Nothing paid: no bank record beside the hand-back, no Stripe request, no refunded cent.
      expect(asked).toEqual([]);
      expect(await prisma.manualRefundTask.count({ where: { bookingId: BOOKING_ID } })).toBe(1);
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } })).refundedAmountCents).toBe(0);
    });

    it("review finding 1: where the journal already disagrees with the row, procedure A refuses and writes nothing", async () => {
      // The debt was posted at less than the row asks for, so the nightly check already reports this booking.
      await seedJournal(SUPERSEDED_CENTS - 1_000);
      await seedGap();
      expect((await refundPayable()).status).toBe("DISAGREE");
      const before = await rowNow();
      const report = await repair("A", true);
      expect(report.outcome).toBe("refused");
      expect(report.messages.join(" ")).toContain("the journal already disagrees with them");
      await expectUnwritten(before);
      expect(await prisma.memberMoneyEvent.findUnique({ where: { eventKey: memberMoney.memberMoneyEventKeys.cardRefundRepairLowered(operationId, [OTHER_DOOR_REFUND]) } })).toBeNull();
    });

    it("a charge that holds nothing: procedure A lowers the refund to nothing, then procedure B closes it; a second apply of either writes nothing", async () => {
      await seedGap(SUPERSEDED_CENTS);
      await expect(bankClose(SUPERSEDED_CENTS)).rejects.toMatchObject({ status: 409 });

      // B first is refused: the row still reads as owed.
      const tooSoon = await repair("B", true);
      expect(tooSoon.outcome).toBe("refused");
      expect(tooSoon.messages.join(" ")).toContain("still owed");

      const lowered = await repair("A", true);
      expect(lowered).toMatchObject({ outcome: "written", change: { kind: "owed-lowered", fromAmountCents: SUPERSEDED_CENTS, toAmountCents: 0, gapCents: SUPERSEDED_CENTS } });
      expect(lowered.next).toContain(copy.deadCardRefundRepairPointer("B"));
      // Asserted step by step: A has written its one row before B writes anything.
      expect(await repairAudits()).toEqual([audited(LOWERED)]);
      // Nothing is owed and no Stripe refund is matched to it: Stuck States no longer lists it, and no button closes it.
      expect((await listDeadCardRefunds()).find((row) => row.operationId === operationId)).toBeUndefined();
      const open = await rowNow();
      expect(open).toMatchObject({ status: "FAILED", amountCents: 0 });

      expect(await repair("B")).toMatchObject({ mode: "dry-run", outcome: "would-write", change: { kind: "closed" } });
      expect(await rowNow()).toEqual(open);

      expect(await repair("B", true)).toMatchObject({ outcome: "written", change: { kind: "closed" } });
      expect(await rowNow()).toMatchObject({ status: "SUCCEEDED", lastError: copy.DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER, nextRetryAt: null, amountCents: 0 });
      expect((await rowNow()).succeededAt).not.toBeNull();
      // One row each, whichever the database returns first: both share the frozen clock's timestamp.
      expect(await repairAudits()).toEqual([audited(CLOSED), audited(LOWERED)]);

      expect(await repair("B", true)).toMatchObject({ outcome: "nothing-to-do" });
      expect(await repair("A", true)).toMatchObject({ outcome: "nothing-to-do" });
      expect(await repairAudits()).toHaveLength(2);
      // The member has the charge back once, by card; nothing else was recorded.
      await expectNoMoneyMoved(SUPERSEDED_CENTS);
    });

    it("procedure B refuses while Stripe and the app disagree, the Xero dry run has a finding, or a Stripe refund is matched to the row", async () => {
      await seedGap(SUPERSEDED_CENTS);
      expect(await repair("A", true)).toMatchObject({ outcome: "written" });
      const before = await rowNow();
      const audits = await repairAudits();
      const expectStillOpen = async () => {
        expect(await rowNow()).toEqual(before);
        expect(await repairAudits()).toEqual(audits);
      };

      const xero = await repair("B", true, ["CANCELLED_BOOKING_OPEN_INVOICE (critical): a refund credit note is missing."]);
      expect(xero.outcome).toBe("refused");
      expect(xero.messages.join(" ")).toContain("Xero dry run: CANCELLED_BOOKING_OPEN_INVOICE");
      await expectStillOpen();

      // A refund on the booking's other charge that the app has not recorded.
      stripeRaceHooks.listRefunds = async (intentId) =>
        intentId === SUPERSEDED_INTENT ? onStripe : [{ ...stripeRefund("re_race_5268_primary_unrecorded", 700, "succeeded", raisedSeconds + 5), payment_intent: PRIMARY_INTENT } as Stripe.Refund];
      const stripe = await repair("B", true);
      expect(stripe.outcome).toBe("refused");
      expect(stripe.messages.join(" ")).toContain("re_race_5268_primary_unrecorded");
      await expectStillOpen();

      stripeRaceHooks.listRefunds = async () => {
        throw new Error("Stripe is down");
      };
      const unreadable = await repair("B", true);
      expect(unreadable.outcome).toBe("refused");
      expect(unreadable.messages.join(" ")).toContain("could not be read");
      await expectStillOpen();
      stripeRaceHooks.listRefunds = async (intentId) => (intentId === SUPERSEDED_INTENT ? onStripe : []);

      // The Xero dry run itself fails: not read is not agreed.
      const unread = await repairDeadCardRefund({
        operationId,
        procedure: "B",
        apply: true,
        note: NOTE,
        actorMemberId: MEMBER_ID,
        dependencies: { readXeroFindings: async () => Promise.reject(new Error("Xero is not connected")) },
      });
      expect(unread.outcome).toBe("refused");
      expect(unread.messages.join(" ")).toContain("The Xero dry run could not be read (Xero is not connected)");
      await expectStillOpen();

      // The charge's refunded total is behind the card refunds recorded on it.
      await prisma.paymentTransaction.update({ where: { id: SUPERSEDED_TXN }, data: { refundedAmountCents: SUPERSEDED_CENTS - 500 } });
      const behind = await repair("B", true);
      expect(behind.outcome).toBe("refused");
      expect(behind.messages.join(" ")).toContain("reads 60.00 refunded, less than the 65.00 of card refunds recorded on it");
      await expectStillOpen();
      await prisma.paymentTransaction.update({ where: { id: SUPERSEDED_TXN }, data: { refundedAmountCents: SUPERSEDED_CENTS } });

      // A card refund recorded on the payment against no charge cannot be checked with Stripe.
      await prisma.paymentRefund.create({
        data: { paymentId: PAYMENT_ID, paymentTransactionId: null, stripeRefundId: "re_race_5268_unplaced", amountCents: 100, currency: "nzd", status: "succeeded" },
      });
      const unplaced = await repair("B", true);
      expect(unplaced.outcome).toBe("refused");
      expect(unplaced.messages.join(" ")).toContain("re_race_5268_unplaced is recorded on this payment against no charge");
      await expectStillOpen();
      await prisma.paymentRefund.deleteMany({ where: { stripeRefundId: "re_race_5268_unplaced" } });

      // With every disagreement gone, the same row closes: the refusals above were the checks, not the fixture.
      expect(await repair("B", true)).toMatchObject({ outcome: "written", change: { kind: "closed" } });
      await expectNoMoneyMoved(SUPERSEDED_CENTS);
    });

    it("procedure B refuses a row that reads as nothing owed only because money owed back by hand is counted first", async () => {
      // An open hand-back for everything the payment holds: the card refund's own 65.00 is still unsent.
      await prisma.manualRefundTask.create({
        data: { bookingId: BOOKING_ID, paymentId: PAYMENT_ID, kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", amountCents: PRIMARY_CENTS + SUPERSEDED_CENTS, reason: "Owed back by hand (race proof)" },
      });
      const before = await rowNow();
      const report = await repair("B", true);
      expect(report).toMatchObject({ outcome: "refused", owed: { ownUnsentCents: SUPERSEDED_CENTS, owedCents: 0 } });
      expect(report.messages.join(" ")).toContain("only because money owed back by hand on the booking is counted first");
      await expectUnwritten(before);
    });

    it("procedure B refuses a row with its own amount unsent whose payment reads as holding nothing while a charge still holds money", async () => {
      // The payment's refunded total has drifted above its charges': the payment reads $0 held, the superseded charge still holds 65.00.
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: PRIMARY_CENTS + SUPERSEDED_CENTS } });
      const before = await rowNow();
      const report = await repair("B", true);
      expect(report).toMatchObject({ outcome: "refused", owed: { ownUnsentCents: SUPERSEDED_CENTS, owedCents: 0 } });
      expect(report.messages.join(" ")).toContain(`charge ${SUPERSEDED_TXN} holds 65.00`);
      await expectUnwritten(before);
    });

    it("a row a Stripe refund is matched to is the button's, not the repair's: A has nothing to lower and B refuses", async () => {
      // The whole charge went back by another door AFTER the refund was raised: the owed figure gives it to this row.
      await recordOnCharge(stripeRefund(OTHER_DOOR_REFUND, SUPERSEDED_CENTS, "succeeded", raisedSeconds + 60));
      const before = await rowNow();
      const listed = (await listDeadCardRefunds()).find((row) => row.operationId === operationId);
      expect(listed).toMatchObject({ owedCents: 0, laterStripeRefunds: [expect.objectContaining({ stripeRefundId: OTHER_DOOR_REFUND })] });

      const lower = await repair("A", true);
      expect(lower).toMatchObject({ outcome: "nothing-to-do" });
      expect(lower.next).toContain("Nothing left owed");
      const close = await repair("B", true);
      expect(close.outcome).toBe("refused");
      expect(close.messages.join(" ")).toContain("Nothing left owed");
      await expectUnwritten(before);
    });

    it("procedure C only reports: it never writes, whatever the row, and takes no --apply", async () => {
      await seedGap();
      const before = await rowNow();
      const report = await repair("C");
      expect(report).toMatchObject({
        outcome: "report-only",
        change: null,
        row: { kind: "charge-backed", givenUp: true, amountCents: SUPERSEDED_CENTS, hasStoredPlan: false },
        owed: { ownUnsentCents: SUPERSEDED_CENTS, owedCents: SUPERSEDED_CENTS },
      });
      expect(report.charges.find((charge) => charge.paymentTransactionId === SUPERSEDED_TXN)).toMatchObject({
        heldCents: HELD_CENTS,
        appRefunds: [{ stripeRefundId: OTHER_DOOR_REFUND, amountCents: OTHER_DOOR_CENTS }],
        stripeRefunds: [{ stripeRefundId: OTHER_DOOR_REFUND, amountCents: OTHER_DOOR_CENTS }],
        differences: [],
      });
      expect(report.messages.join(" ")).toContain("Procedure A would: Lower this refund from 65.00 to 45.00");
      expect(report.messages.join(" ")).toContain("Procedure B (before its Xero dry run) would refuse");
      await expectUnwritten(before);
      await expect(repairDeadCardRefund({ operationId, procedure: "C", apply: true, note: NOTE, actorMemberId: MEMBER_ID })).rejects.toThrow(/only reports/);
      // An apply with no reason given is not run.
      await expect(repairDeadCardRefund({ operationId, procedure: "A", apply: true, note: "  ", actorMemberId: MEMBER_ID })).rejects.toThrow(/--note is required/);
      // Nor one that does not say who is applying it, or names somebody who is not a member.
      await expect(repairDeadCardRefund({ operationId, procedure: "A", apply: true, note: NOTE })).rejects.toThrow(/--actor <member id> is required/);
      await expect(repairDeadCardRefund({ operationId, procedure: "A", apply: true, note: NOTE, actorMemberId: "  " })).rejects.toThrow(/--actor <member id> is required/);
      await expect(repairDeadCardRefund({ operationId, procedure: "A", apply: true, note: NOTE, actorMemberId: "race-5268-nobody" })).rejects.toThrow(/No member has id race-5268-nobody/);
      await expectUnwritten(before);

      // A row that is not given up on is reported and not written by A or B.
      await prisma.paymentRecoveryOperation.update({ where: { id: operationId }, data: { status: "PENDING", attempts: 0, nextRetryAt: new Date(0) } });
      const retrying = await rowNow();
      expect((await repair("C")).messages.join(" ")).toContain("has not been given up on");
      expect(await repair("A", true)).toMatchObject({ outcome: "refused" });
      expect(await repair("B", true)).toMatchObject({ outcome: "refused" });
      await expectUnwritten(retrying);
      expect(await repairDeadCardRefund({ operationId: "race-5268-no-such-row", procedure: "C" })).toMatchObject({ outcome: "refused", messages: ["Card refund not found."] });
      await expectNoMoneyMoved(OTHER_DOOR_CENTS);
    });

    it("procedure B reads the booking's real Xero dry run where none is handed in, and a finding there keeps the row open", async () => {
      await seedGap(SUPERSEDED_CENTS);
      expect(await repair("A", true)).toMatchObject({ outcome: "written" });
      const before = await rowNow();
      // The fixture's payment names a Xero invoice the app holds no link for: the dry run's own finding, not a handed-in one.
      const real = await repairDeadCardRefund({ operationId, procedure: "B", apply: true, note: NOTE, actorMemberId: MEMBER_ID });
      expect(real).toMatchObject({ mode: "apply", outcome: "refused", change: null });
      expect(real.messages.join(" ")).not.toContain("could not be read");
      expect(real.messages.join(" ")).toContain("Xero dry run: XERO_LINK_MISMATCH (warning)");
      expect(await rowNow()).toEqual(before);
      expect(await repairAuditActions()).toEqual([LOWERED]);
      // The dry run itself wrote nothing to the Xero queue.
      await expectNoMoneyMoved(SUPERSEDED_CENTS);
    });

    it("RACE: Paid another way closes the row while procedure B is reading Stripe: B writes nothing, and the member is paid once", async () => {
      await seedGap();
      expect(await repair("A", true)).toMatchObject({ outcome: "written", change: { toAmountCents: HELD_CENTS } });
      // The treasurer's close lands after B has read the row as dead and before B takes its locks: inside B's own Stripe read.
      let bankClosed: Awaited<ReturnType<typeof bankClose>> | undefined;
      stripeRaceHooks.listRefunds = async (intentId) => {
        bankClosed ??= await bankClose(HELD_CENTS);
        return intentId === SUPERSEDED_INTENT ? onStripe : [];
      };

      const late = await repair("B", true);
      expect(bankClosed).toMatchObject({ amountCents: HELD_CENTS, owedCents: HELD_CENTS });
      // B re-read the row under lock(1): closed, so nothing to write. The close is the treasurer's, not the repair's.
      expect(late).toMatchObject({ mode: "apply", outcome: "nothing-to-do", change: null });
      expect(await rowNow()).toMatchObject({ status: "SUCCEEDED", amountCents: HELD_CENTS, lastError: PAID_ANOTHER_WAY_MARKER });
      expect(await repairAuditActions()).toEqual([LOWERED]);
      // One bank payment, for what the charge held; card refunds plus it are exactly what the charge took.
      const records = await prisma.manualRefundTask.findMany({ where: { bookingId: BOOKING_ID } });
      expect(records.map((record) => record.amountCents)).toEqual([HELD_CENTS]);
      expect((await prisma.bookingLedgerLine.findMany({ where: { bookingId: BOOKING_ID, kind: "BANK_REFUND" } })).map((line) => line.amountCents)).toEqual([-HELD_CENTS]);
      const cardCents = (await prisma.paymentRefund.findMany({ where: { paymentTransactionId: SUPERSEDED_TXN } })).reduce((sum, refund) => sum + refund.amountCents, 0);
      expect(cardCents + HELD_CENTS).toBe(SUPERSEDED_CENTS);
      expect((await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: SUPERSEDED_TXN } })).refundedAmountCents).toBe(SUPERSEDED_CENTS);
      expect(asked).toEqual([]);
      // Neither can take the row again.
      await expect(bankClose(HELD_CENTS)).rejects.toMatchObject({ status: 409 });
      expect(await repair("B", true)).toMatchObject({ outcome: "nothing-to-do" });
      expect(await prisma.manualRefundTask.count({ where: { bookingId: BOOKING_ID } })).toBe(1);
    });

    it("RACE: procedure B closes a row owing nothing while a Paid another way from a stale screen is submitted: no bank payment is recorded, before or after", async () => {
      await seedGap(SUPERSEDED_CENTS);
      expect(await repair("A", true)).toMatchObject({ outcome: "written", change: { toAmountCents: 0 } });
      // A screen loaded before the repair still offers the close for the row's first amount; it is sent while B reads Stripe.
      const staleCloses: unknown[] = [];
      stripeRaceHooks.listRefunds = async (intentId) => {
        if (staleCloses.length === 0) staleCloses.push(await bankClose(SUPERSEDED_CENTS).catch((error: unknown) => error));
        return intentId === SUPERSEDED_INTENT ? onStripe : [];
      };

      expect(await repair("B", true)).toMatchObject({ outcome: "written", change: { kind: "closed" } });
      expect(staleCloses).toEqual([expect.objectContaining({ status: 409 })]);
      expect(await rowNow()).toMatchObject({ status: "SUCCEEDED", amountCents: 0, lastError: copy.DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER });
      expect(await repairAudits()).toEqual([audited(CLOSED), audited(LOWERED)]);
      // The same close after B: the row is closed, and it records nothing.
      await expect(bankClose(SUPERSEDED_CENTS)).rejects.toMatchObject({ status: 409 });
      // The member has the charge back once, by card: no bank record, ledger line or Xero row from either.
      await expectNoMoneyMoved(SUPERSEDED_CENTS);
    });

    it("MUTATION: the row moved off dead under the Payment row while procedure B waited: its claim matches nothing, and nothing is written", async () => {
      await seedGap(SUPERSEDED_CENTS);
      expect(await repair("A", true)).toMatchObject({ outcome: "written", change: { toAmountCents: 0 } });
      // Moved off "dead" while still open and still owing nothing, so every check B reads passes: only the claim's guard can refuse it.
      // (A row closed outright, or one moved by a writer holding lock(1), is refused at the re-read - the two RACE cases above.)
      const report = await repairedWhileMoved("B", { status: "PROCESSING", processingStartedAt: new Date() });
      expect(report).toMatchObject({ mode: "apply", outcome: "refused", change: null, messages: [DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING] });
      // The row is as the other writer left it: not closed, and no repair audit row beyond A's.
      expect(await rowNow()).toMatchObject({ status: "PROCESSING", succeededAt: null, lastError: "Your card does not support this type of refund." });
      expect(await repairAuditActions()).toEqual([LOWERED]);
      await expectNoMoneyMoved(SUPERSEDED_CENTS);
    });

    it("MUTATION: the row moved off dead, or its amount moved, under the Payment row while procedure A waited: nothing is lowered", async () => {
      await seedGap();
      const dead = await rowNow();
      // Off "dead", still asking its first amount: A's reads all pass on the row it re-read, and only its claim can refuse.
      const moved = await repairedWhileMoved("A", { status: "PROCESSING", processingStartedAt: new Date() });
      expect(moved).toMatchObject({ mode: "apply", outcome: "refused", change: null, messages: [DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING] });
      expect(await rowNow()).toMatchObject({ status: "PROCESSING", amountCents: SUPERSEDED_CENTS });
      expect(await repairAudits()).toEqual([]);

      // Dead again, and this time another writer changes what it asks: A does not write over an amount it did not read.
      await prisma.paymentRecoveryOperation.update({ where: { id: operationId }, data: { status: dead.status, processingStartedAt: null } });
      const resized = await repairedWhileMoved("A", { amountCents: SUPERSEDED_CENTS - 500 });
      expect(resized).toMatchObject({ mode: "apply", outcome: "refused", change: null });
      expect(await rowNow()).toMatchObject({ status: "FAILED", amountCents: SUPERSEDED_CENTS - 500 });
      expect(await repairAudits()).toEqual([]);
      await expectNoMoneyMoved(OTHER_DOOR_CENTS);
    });

    it("MUTATION: the row's amount moved under the Payment row while procedure A waited, and every check A reads still passes: its claim matches nothing", async () => {
      // The charge holds nothing: 63.00 went back by another door before the refund was raised, and 2.00 after, which is the row's own.
      const OWN_CENTS = 200;
      await seedGap(SUPERSEDED_CENTS - OWN_CENTS);
      await recordOnCharge(stripeRefund("re_race_5268_own", OWN_CENTS, "succeeded", raisedSeconds + 60));
      // Left alone, A would lower the row to the 2.00 already sent for it.
      expect(await repair("A")).toMatchObject({ outcome: "would-write", change: { fromAmountCents: SUPERSEDED_CENTS, toAmountCents: OWN_CENTS } });
      // The row asks 1.00 more by the time A holds the Payment row. A works out the same lowering from the amount it read
      // first, and nothing it checks refuses: only the claim's amount guard stops it writing a figure worked out from a stale amount.
      const report = await repairedWhileMoved("A", { amountCents: SUPERSEDED_CENTS + 100 });
      expect(report).toMatchObject({ mode: "apply", outcome: "refused", change: null, messages: [DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING] });
      expect(await rowNow()).toMatchObject({ status: "FAILED", amountCents: SUPERSEDED_CENTS + 100 });
      expect(await repairAudits()).toEqual([]);
      await expectNoMoneyMoved(SUPERSEDED_CENTS);
    });
  },
);
