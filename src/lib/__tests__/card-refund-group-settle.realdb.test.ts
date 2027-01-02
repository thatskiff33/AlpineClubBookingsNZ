/**
 * Real-PostgreSQL proof of Stuck States' settlement of a dead refund out of the
 * group organiser's card (#4851, owner decision 10 Nov 2026; `INV-PAY-153`).
 *
 * Driven through the real close (`closeGroupCardRefundPaidAnotherWay`), the real
 * re-arm (`tryOrganiserChildCardRefundAgain`), the shared lock and claim
 * (`lockDeadCardRefundRow`, `deadRowClaimWhere`), the executor's record step and
 * the real mirrors, against the migrated schema. Stripe is the harness's one
 * shared double; nothing reaches a live provider.
 *
 * - PER-JOINER, STRIPE ALREADY HAS IT. A live refund under the row's key is
 *   recorded (its `PaymentRefund`, the mirror) and nobody is paid again: no
 *   refund is sent and no bank hand-back is written.
 * - PER-JOINER, BANK. With no such refund the whole amount is a bank payment:
 *   the child's mirror, a COMPLETED hand-back and its `BANK_REFUND` line, no
 *   `PaymentRefund`; the combined settlement is untouched. #5267: the record
 *   is keyed `now` and the joiner's invoice gets its bank-transfer refund note
 *   in the same transaction, which the nightly card note never answers; a
 *   joiner with no invoice in Xero gets `:no-xero-note` and no note.
 * - ONE ROW, ONE WINNER. A bank close and a re-arm of the same dead row, queued
 *   behind a held `lock(1)`: one commits, the other is refused and writes
 *   nothing.
 * - A RE-ARM'S FIRST ATTEMPT READS STRIPE. Re-armed (attempts 0), claimed by the
 *   runner (attempt 1), the executor finds the refund Stripe already holds under
 *   the key and records it without sending another.
 * - OLD WHOLE-GROUP. The plan's one unkeyed refund flips the settlement and
 *   raises every child's mirror; with no refund, the same flip and mirrors are
 *   recorded as a bank payment, and (#5267) each joiner's share gets its own
 *   record and bank-transfer refund note, the notes adding up to the plan.
 * - DIVIDED AFRESH (#5631). A saved split that no longer fits its bookings is
 *   divided by current booking value, with each joiner's record, ledger line
 *   and note for its share; what cannot be divided is refused, nothing written.
 *
 * The group, its settlement and bookings are seeded rows, as the #4368 suite
 * seeds its payment. A per-joiner debt is written by the real reservation
 * (`reserveOrganiserChildModificationRefund`) and then given up (attempts
 * spent). A pre-#3653 whole-group row cannot be written by today's code, so it
 * is seeded as such a row stood.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL the shard provisions; it owns and cleans its own
 * `race-4851-` fixtures.
 */
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";
import { lookAtGroup } from "@/lib/__tests__/support/member-money-group-trial";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { releaseOnDisconnect } from "./support/release-on-disconnect";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const P = "race-4851";
const MEMBER_ID = `${P}-member`;
const OFFICER_ID = `${P}-officer`;
const LODGE_ID = `${P}-lodge`;
const CHECK_IN = new Date("2027-08-01T00:00:00.000Z");
const CHECK_OUT = new Date("2027-08-03T00:00:00.000Z");
const COMBINED_CENTS = 9_000;
const CHILD_CENTS = 4_500;
const REFUND_CENTS = 2_000;
const LOCK_POLL_TIMEOUT_MS = 5_000;

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let groupClose: typeof import("@/lib/card-refund-group-paid-another-way");
let groupTryAgain: typeof import("@/lib/card-refund-group-try-again");
let core: typeof import("@/lib/organiser-child-refund");
let marks: typeof import("@/lib/organiser-child-refund-rearm");
let executor: typeof import("@/lib/organiser-child-refund-executor");
let mirrorHandBack: typeof import("@/lib/group-settlement-mirror-hand-back");
let MAX_ATTEMPTS: number;
let PAID_ANOTHER_WAY_MARKER: string;
let LEGACY_GROUP_REFUND_PAID_BY_BANK_NOTE: string;
let groupPosting: typeof import("@/lib/booking-ledger-group-settlement-posting");
let ledgerWrite: typeof import("@/lib/booking-ledger-write");
let censusStore: typeof import("@/lib/booking-ledger-projection-census-store");
let census: typeof import("@/lib/booking-ledger-projection-census");
let refundNoteGap: typeof import("@/lib/xero-refund-credit-note-gap");
let xeroRetry: typeof import("@/lib/xero-operation-retry");
let paidTwice: typeof import("@/lib/card-refund-paid-twice");
let lateCaptureCloses: typeof import("@/lib/late-capture-paid-another-way");
let voidScan: typeof import("@/lib/bank-refund-void-scan");
let legacyKey: (settlementId: string) => string;
let CLUB_FORMAT_TEST: (typeof import("@/lib/__tests__/support/club-format-fixture"))["CLUB_FORMAT_TEST"];
let realElapsedMs: (typeof import("@/lib/__tests__/helpers/clock"))["realElapsedMs"];
let lockHolderClient: import("@prisma/client").PrismaClient;
let observerClient: import("@prisma/client").PrismaClient;

/** One organiser-pays group settled by one combined card payment. Every id is the case's own. */
function groupIds(tag: string) {
  return {
    organiser: `${P}-${tag}-organiser`,
    organiserPayment: `${P}-${tag}-org-pay`,
    group: `${P}-${tag}-group`,
    settlement: `${P}-${tag}-settlement`,
    children: [`${P}-${tag}-child-1`, `${P}-${tag}-child-2`],
    payments: [`${P}-${tag}-pay-1`, `${P}-${tag}-pay-2`],
    intent: `pi_${P.replace("-", "_")}_${tag}`,
  };
}
type Group = ReturnType<typeof groupIds>;

function stripeRefund(input: { id: string; intent: string; amount: number; key?: string }): Stripe.Refund {
  return {
    id: input.id,
    object: "refund",
    amount: input.amount,
    currency: "nzd",
    status: "succeeded",
    reason: null,
    created: Math.floor(new Date("2026-06-30T00:00:00.000Z").getTime() / 1000),
    charge: `ch_${input.intent}`,
    payment_intent: input.intent,
    metadata: input.key ? { organiserChildRefundKey: input.key } : {},
  } as unknown as Stripe.Refund;
}

(RUN ? describe : describe.skip)(
  "a dead refund out of the group organiser's card, settled on Stuck States — real PostgreSQL (#4851)",
  { timeout: 60_000 },
  () => {
    let alertSpy: MockInstance<(typeof import("@/lib/group-settlement-mirror-hand-back"))["alertGroupMirrorRefundXeroByHand"]>;
    /** Every refund a door asked Stripe to make. None may be asked for here. */
    let sent: Array<{ idempotencyKey?: string; amountCents: number }> = [];
    /** What Stripe lists for each intent. */
    let listed: Map<string, Stripe.Refund[]>;

    async function deleteFixtures() {
      const bookings = await prisma.booking.findMany({ where: { id: { startsWith: P } }, select: { id: true } });
      const bookingIds = bookings.map((row) => row.id);
      const payments = await prisma.payment.findMany({ where: { id: { startsWith: P } }, select: { id: true } });
      const paymentIds = payments.map((row) => row.id);
      await prisma.xeroObjectLink.deleteMany({ where: { localModel: "Payment", localId: { in: paymentIds } } });
      await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [...paymentIds, ...bookingIds] } } });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: { in: bookingIds } } });
      // #4627: the doors post journal batches bridged to these lines; release them first.
      await releaseBookingJournalForTeardown(prisma, bookingIds);
      await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await prisma.auditLog.deleteMany({ where: { targetId: { in: bookingIds } } });
      await prisma.manualRefundTask.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await prisma.paymentRefund.deleteMany({ where: { paymentId: { in: paymentIds } } });
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: { in: paymentIds } } });
      await prisma.payment.deleteMany({ where: { id: { in: paymentIds } } });
      await prisma.groupBookingSettlement.deleteMany({ where: { id: { startsWith: P } } });
      await prisma.groupBooking.deleteMany({ where: { id: { startsWith: P } } });
      await prisma.booking.deleteMany({ where: { id: { in: bookingIds }, parentBookingId: { not: null } } });
      await prisma.booking.deleteMany({ where: { id: { in: bookingIds } } });
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: { in: [MEMBER_ID, OFFICER_ID] } } });
    }

    const bookingBase = {
      memberId: MEMBER_ID,
      lodgeId: LODGE_ID,
      checkIn: CHECK_IN,
      checkOut: CHECK_OUT,
      totalPriceCents: CHILD_CENTS,
      finalPriceCents: CHILD_CENTS,
    };

    /** The group, its combined card settlement, and two joiners the organiser paid for. */
    async function createGroup(
      group: Group,
      options: { childStatus: "PAID" | "CANCELLED"; refundPlan?: Record<string, number>; invoiced?: boolean },
    ) {
      await prisma.booking.create({
        data: { ...bookingBase, id: group.organiser, status: "PAID", totalPriceCents: COMBINED_CENTS, finalPriceCents: COMBINED_CENTS },
      });
      await prisma.payment.create({
        data: { id: group.organiserPayment, bookingId: group.organiser, amountCents: COMBINED_CENTS, source: "STRIPE", status: "SUCCEEDED", stripePaymentIntentId: group.intent },
      });
      await prisma.groupBooking.create({
        data: { id: group.group, organiserBookingId: group.organiser, organiserMemberId: MEMBER_ID, joinCode: group.group, paymentMode: "ORGANISER_PAYS" },
      });
      await prisma.groupBookingSettlement.create({
        data: {
          id: group.settlement,
          groupBookingId: group.group,
          stripePaymentIntentId: group.intent,
          source: "STRIPE",
          amountCents: COMBINED_CENTS,
          status: "SUCCEEDED",
          ...(options.refundPlan ? { refundPlan: options.refundPlan } : {}),
        },
      });
      for (const [index, childId] of group.children.entries()) {
        await prisma.booking.create({
          data: { ...bookingBase, id: childId, status: options.childStatus, parentBookingId: group.organiser, organiserSettled: true },
        });
        await prisma.payment.create({
          data: {
            id: group.payments[index]!,
            bookingId: childId,
            amountCents: CHILD_CENTS,
            source: "STRIPE",
            status: "SUCCEEDED",
            // #5267: a card-paid group has one Xero invoice per joiner (`settleConfirmedChildrenAndNotify`).
            ...(options.invoiced ? { xeroInvoiceId: `inv-${group.payments[index]!}` } : {}),
          },
        });
      }
    }

    /** A joiner's reduction refund, written by the real reservation, then given up with every attempt spent. */
    async function deadPerJoinerRow(group: Group, index = 0, amountCents = REFUND_CENTS) {
      const settlement = await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: group.settlement } });
      const journal = await (await import("@/lib/member-money/doors")).resolveBookingMoneyPostingContext();
      const row = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        const payment = await tx.payment.findUniqueOrThrow({ where: { id: group.payments[index]! } });
        return core.reserveOrganiserChildModificationRefund(tx, {
          plan: { settlement: { id: settlement.id, stripePaymentIntentId: group.intent, amountCents: settlement.amountCents }, amountCents },
          bookingId: group.children[index]!,
          payment,
          bookingModificationId: `${group.settlement}-modification${index || ""}`,
          journal,
          actorMemberId: null,
        });
      });
      if (!row) throw new Error("The reservation wrote no debt");
      return prisma.paymentRecoveryOperation.update({
        where: { id: row.id },
        data: { status: "FAILED", attempts: MAX_ATTEMPTS, nextRetryAt: null, lastError: "Stripe: card_declined" },
      });
    }

    /** A pre-#3653 whole-group refund row, as it stood: anchored on the organiser's payment, every attempt spent. */
    async function deadLegacyRow(group: Group, totalCents: number) {
      return prisma.paymentRecoveryOperation.create({
        data: {
          id: `${group.settlement}-op`,
          type: "REFUND_BOOKING_MODIFICATION",
          status: "FAILED",
          bookingId: group.organiser,
          paymentId: group.organiserPayment,
          paymentIntentId: group.intent,
          amountCents: totalCents,
          idempotencyKey: legacyKey(group.settlement),
          attempts: MAX_ATTEMPTS,
          nextRetryAt: null,
          lastError: "Stripe: card_declined",
        },
      });
    }

    /**
     * #4851 review: each child's share on the ledger, as #3583's back-post left
     * it, through the live share planner and writer. Without it the plan's
     * refund line has nothing to sit beside and posts nothing.
     */
    async function postShares(group: Group) {
      const plan = groupPosting.planGroupSettlementShareLines({
        settlement: { id: group.settlement, source: "STRIPE", amountCents: COMBINED_CENTS },
        children: group.children.map((bookingId) => ({ bookingId, lodgeId: LODGE_ID, shareCents: CHILD_CENTS })),
      });
      expect(plan.reconciles).toBe(true);
      await ledgerWrite.writeBookingLedgerRows(prisma, ledgerWrite.buildBookingLedgerRows(plan.postings));
    }

    /** The plan's refund line on each child, by kind and amount. */
    const planRefundLines = (group: Group) =>
      prisma.bookingLedgerLine.findMany({
        where: { bookingId: { in: group.children }, anchorKind: "GROUP_SETTLEMENT", sign: -1 },
        orderBy: { bookingId: "asc" },
        select: { bookingId: true, kind: true, settlementMethod: true, unitCents: true },
      });

    const childPaymentById = (id: string) => prisma.payment.findUniqueOrThrow({ where: { id } });
    const childPayment = (group: Group, index = 0) => childPaymentById(group.payments[index]!);
    const settlementNow = (group: Group) => prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: group.settlement } });
    /** #5267: the refund-note creates queued on a joiner's payment. */
    const noteRows = (paymentId: string) =>
      prisma.xeroSyncOperation.findMany({
        where: { localModel: "Payment", localId: paymentId, entityType: "CREDIT_NOTE", operationType: "CREATE" },
        select: { id: true, status: true, idempotencyKey: true, requestPayload: true },
      });
    const payloadOf = (row: { requestPayload: unknown }) => row.requestPayload as Record<string, unknown>;

    /**
     * #5267: what the nightly self-heal would ask a CARD note for on a joiner's
     * payment - the gap less the closes' own bank cash. Zero: only the close's
     * bank note answers its money.
     */
    async function expectBankOnlyGap(paymentId: string, cents: number) {
      const payment = await childPaymentById(paymentId);
      const gap = await refundNoteGap.readRefundCreditNoteGap(payment);
      expect(gap).toMatchObject({ uncoveredCents: cents, paidAnotherWayUncoveredCents: cents });
    }

    /**
     * #5267: the readers a close keyed `now` could newly reach, each leaving a
     * group close alone. The paid-back-twice list names no group row
     * (`INV-PAY-153`'s limit). The repair tool's close findings are a late
     * capture's, joined by its refund rows' keys, never the organiser's intent.
     * The bank-refund void scan reads bank-transfer payments only, in its
     * candidate list and again in its classifier, so a joiner's card payment
     * whose bank note was voided in Xero is undone by nobody.
     */
    async function expectOtherReadersLeaveCloseAlone(group: Group, operationId: string, paymentIds: readonly string[]) {
      expect((await paidTwice.listCardRefundsPaidTwice()).filter((row) => row.operationId === operationId)).toEqual([]);
      expect([...(await lateCaptureCloses.readLateCaptureRefundsPaidAnotherWay([group.intent], prisma)).keys()]).toEqual([]);
      for (const paymentId of paymentIds) {
        const voided = await prisma.xeroObjectLink.create({ data: {
          localModel: "Payment", localId: paymentId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: `cn_${paymentId}_voided`,
          role: "REFUND_CREDIT_NOTE", active: false, metadata: { status: "VOIDED" },
        } });
        expect(await voidScan.readVoidedBankRefundNoteLinkIds(prisma, { includeHandled: true })).not.toContain(voided.id);
        expect((await voidScan.classifyVoidedBankRefundNote(prisma, voided.id))?.classification).toEqual({ kind: "not-in-scope" });
      }
    }

    const closeAudits = (operationId: string) =>
      prisma.auditLog.findMany({ where: { entityId: operationId, action: "booking-payment.card-refund.paid-another-way" } });

    const closeInput = (operationId: string, cents: number) => ({
      operationId,
      amountCents: cents,
      expectedOwedCents: cents,
      paidBack: "full" as const,
      note: "Paid to the organiser by bank transfer.",
      actingMemberId: OFFICER_ID,
    });

    async function waitForBlockedBy(blockerPid: number, count: number) {
      const startedAt = process.hrtime.bigint();
      while (realElapsedMs(startedAt) < LOCK_POLL_TIMEOUT_MS) {
        const rows = await observerClient.$queryRaw<Array<{ count: number }>>`
          SELECT COUNT(*)::int AS "count" FROM pg_stat_activity
          WHERE datname = current_database() AND ${blockerPid}::int = ANY(pg_blocking_pids(pid))
        `;
        if ((rows[0]?.count ?? 0) >= count) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`Timed out waiting for ${count} transaction(s) to queue behind pid ${blockerPid}.`);
    }

    /** Hold `lock(1)` on the holder client until released. Resolves with the holder's pid once it holds it. */
    async function holdLockOne() {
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
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
          const rows = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS "pid"`;
          ready(rows[0]!.pid);
          await released;
        },
        { timeout: 20_000 },
      );
      return { pid: await started, release, done };
    }

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "#4851 group card refund settlements");
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      groupClose = await import("@/lib/card-refund-group-paid-another-way");
      groupTryAgain = await import("@/lib/card-refund-group-try-again");
      core = await import("@/lib/organiser-child-refund");
      marks = await import("@/lib/organiser-child-refund-rearm");
      executor = await import("@/lib/organiser-child-refund-executor");
      mirrorHandBack = await import("@/lib/group-settlement-mirror-hand-back");
      ({ MAX_PAYMENT_RECOVERY_ATTEMPTS: MAX_ATTEMPTS } = await import("@/lib/payment-recovery-constants"));
      ({ PAID_ANOTHER_WAY_MARKER } = await import("@/lib/card-refund-paid-another-way"));
      ({ LEGACY_GROUP_REFUND_PAID_BY_BANK_NOTE } = await import("@/lib/group-settlement-refund-plan"));
      groupPosting = await import("@/lib/booking-ledger-group-settlement-posting");
      ledgerWrite = await import("@/lib/booking-ledger-write");
      censusStore = await import("@/lib/booking-ledger-projection-census-store");
      census = await import("@/lib/booking-ledger-projection-census");
      refundNoteGap = await import("@/lib/xero-refund-credit-note-gap");
      xeroRetry = await import("@/lib/xero-operation-retry");
      paidTwice = await import("@/lib/card-refund-paid-twice");
      lateCaptureCloses = await import("@/lib/late-capture-paid-another-way");
      voidScan = await import("@/lib/bank-refund-void-scan");
      ({ buildGroupSettlementRefundRecoveryIdempotencyKey: legacyKey } = await import("@/lib/payment-recovery-keys"));
      ({ CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture"));
      ({ realElapsedMs } = await import("@/lib/__tests__/helpers/clock"));
      const [{ PrismaClient: SeparatePrismaClient }, { createPrismaPgAdapter }] = await Promise.all([
        import("@prisma/client"),
        import("@/lib/prisma-adapter"),
      ]);
      const separate = (applicationName: string) => {
        const url = new URL(RACE_DB_URL);
        url.searchParams.set("connection_limit", "1");
        url.searchParams.set("application_name", applicationName);
        return releaseOnDisconnect(new SeparatePrismaClient<import("@prisma/client").Prisma.PrismaClientOptions>({ adapter: createPrismaPgAdapter(url.toString()) }));
      };
      lockHolderClient = separate(`${P}-holder`);
      observerClient = separate(`${P}-observer`);
      await Promise.all([lockHolderClient.$connect(), observerClient.$connect()]);

      await deleteFixtures();
      for (const id of [MEMBER_ID, OFFICER_ID]) {
        await prisma.member.create({
          data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Group", lastName: "Proof", ageTier: "ADULT" },
        });
      }
      await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 4851 Lodge", slug: P } });
    }, 120_000);

    beforeEach(() => {
      sent = [];
      listed = new Map();
      stripeRaceHooks.listRefunds = async (intent: string) => listed.get(intent) ?? [];
      stripeRaceHooks.refund = async (args) => {
        sent.push({ idempotencyKey: args.idempotencyKey, amountCents: args.amountCents });
        throw new Error("No refund may be sent to Stripe in this suite");
      };
      alertSpy = vi.spyOn(mirrorHandBack, "alertGroupMirrorRefundXeroByHand").mockResolvedValue(undefined);
    });

    afterEach(() => {
      alertSpy.mockRestore();
      resetStripeRaceHooks();
    });

    afterAll(async () => {
      await Promise.all(
        [lockHolderClient, observerClient].map((client) => (client ? client.$disconnect().catch(() => {}) : Promise.resolve())),
      );
      if (!prisma) return;
      await deleteFixtures();
    });

    // ------------------------------------------------------------ per joiner

    it("records a refund Stripe already holds under the row's key, and pays nobody again", async () => {
      const group = groupIds("keyed");
      await createGroup(group, { childStatus: "PAID" });
      const row = await deadPerJoinerRow(group);
      listed.set(group.intent, [stripeRefund({ id: "re_race_4851_keyed", intent: group.intent, amount: REFUND_CENTS, key: row.idempotencyKey })]);

      const result = await groupClose.closeGroupCardRefundPaidAnotherWay(closeInput(row.id, REFUND_CENTS));

      expect(result.outcome).toBe("recorded-stripe");
      expect(sent).toEqual([]);
      const operation = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: row.id } });
      expect(operation).toMatchObject({ status: "SUCCEEDED", lastError: null });
      expect(await prisma.paymentRefund.findMany({ where: { paymentId: group.payments[0]! }, select: { stripeRefundId: true, amountCents: true } }))
        .toEqual([{ stripeRefundId: "re_race_4851_keyed", amountCents: REFUND_CENTS }]);
      expect((await childPayment(group)).refundedAmountCents).toBe(REFUND_CENTS);
      expect(await prisma.manualRefundTask.count({ where: { bookingId: group.children[0]! } })).toBe(0);
      expect(alertSpy).not.toHaveBeenCalled();
      expect(await closeAudits(row.id)).toHaveLength(1);
    });

    it("records a bank payment: the mirror, the hand-back, its ledger line and the joiner's bank refund note, no card refund", async () => {
      const group = groupIds("bank");
      await createGroup(group, { childStatus: "PAID", invoiced: true });
      const row = await deadPerJoinerRow(group);

      const result = await groupClose.closeGroupCardRefundPaidAnotherWay(closeInput(row.id, REFUND_CENTS));

      expect(result).toMatchObject({ outcome: "bank", xeroQueued: "refund-note" });
      expect(sent).toEqual([]);
      const operation = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: row.id } });
      expect(operation).toMatchObject({ status: "SUCCEEDED", lastError: PAID_ANOTHER_WAY_MARKER });
      expect((await childPayment(group)).refundedAmountCents).toBe(REFUND_CENTS);
      expect(await prisma.paymentRefund.count({ where: { paymentId: group.payments[0]! } })).toBe(0);
      const tasks = await prisma.manualRefundTask.findMany({ where: { bookingId: group.children[0]! } });
      expect(tasks).toEqual([
        expect.objectContaining({ status: "COMPLETED", amountCents: REFUND_CENTS, occurrenceKey: `card-refund-paid-another-way:${row.id}` }),
      ]);
      expect(
        await prisma.bookingLedgerLine.count({ where: { bookingId: group.children[0]!, kind: "BANK_REFUND", unitCents: REFUND_CENTS } }),
      ).toBe(1);
      expect((await settlementNow(group)).status).toBe("PARTIALLY_REFUNDED");
      // #5267: the joiner's invoice is credited by the app, for exactly what the bank paid, keyed on the close's record.
      const notes = await noteRows(group.payments[0]!);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({ status: "PENDING" });
      expect(payloadOf(notes[0]!)).toMatchObject({ refundAmountCents: REFUND_CENTS, refundMethod: "internet-banking", paidAnotherWayTaskId: tasks[0]!.id });
      expect(alertSpy).not.toHaveBeenCalled();
      expect(await closeAudits(row.id)).toEqual([
        expect.objectContaining({ metadata: expect.objectContaining({ xeroQueued: "refund-note", manualRefundTaskId: tasks[0]!.id }) }),
      ]);
      // The bank cash is the close's own: the nightly self-heal asks no card note for it, queued or failed.
      await expectBankOnlyGap(group.payments[0]!, REFUND_CENTS);
      await prisma.xeroSyncOperation.update({ where: { id: notes[0]!.id }, data: { status: "FAILED", lastErrorMessage: "Xero is down" } });
      await expectBankOnlyGap(group.payments[0]!, REFUND_CENTS);
      // A failed note is an officer's to retry, as its own row: the retry re-runs that row, never a second.
      const failed = await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: notes[0]!.id } });
      expect(xeroRetry.getXeroOperationRetryMeta(failed)).toEqual({ supported: true, reason: null });
      const { enqueueXeroSyncOperationRetry } = await import("@/lib/xero-operation-queue");
      const retry = await enqueueXeroSyncOperationRetry(failed.id);
      expect(await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: retry.queueOperationId } })).toMatchObject({
        requestPayload: { originalOperationId: failed.id },
      });
      await expect(enqueueXeroSyncOperationRetry(failed.id)).rejects.toMatchObject({ status: 409 });
      expect(await noteRows(group.payments[0]!)).toEqual([expect.objectContaining({ id: failed.id, idempotencyKey: notes[0]!.idempotencyKey })]);
      await expectOtherReadersLeaveCloseAlone(group, row.id, [group.payments[0]!]);
    });

    it("reverses a reopened joiner's existing card credit before crediting the bank refund", async () => {
      const group = groupIds("reopened");
      await createGroup(group, { childStatus: "PAID", invoiced: true });
      const row = await deadPerJoinerRow(group);
      await prisma.paymentRecoveryOperation.update({ where: { id: row.id }, data: {
        allocationPlan: marks.organiserChildRefundAllocationPlan(row.idempotencyKey, REFUND_CENTS, "re_failed"),
      } });
      const paymentId = group.payments[0]!;
      await prisma.xeroObjectLink.create({ data: {
        localModel: "Payment", localId: paymentId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_race_5267_card",
        role: "REFUND_CREDIT_NOTE", active: true, metadata: { amountCents: REFUND_CENTS },
      } });
      const result = await groupClose.closeGroupCardRefundPaidAnotherWay(closeInput(row.id, REFUND_CENTS));
      expect(result.xeroQueued).toBe("stripe-reversal-and-bank-note");
      const operations = await prisma.xeroSyncOperation.findMany({ where: { localModel: "Payment", localId: paymentId } });
      expect(operations).toHaveLength(2);
      expect(operations).toEqual(expect.arrayContaining([
        expect.objectContaining({ queueType: "CARD_REFUND_REVERSAL_INVOICE", requestPayload: expect.objectContaining({ amountCents: REFUND_CENTS }) }),
        expect.objectContaining({ queueType: "REFUND_CREDIT_NOTE", requestPayload: expect.objectContaining({ refundAmountCents: REFUND_CENTS, refundMethod: "internet-banking" }) }),
      ]));
    });

    it("a joiner with no Xero invoice gets a no-note record and no email, as an ordinary close does", async () => {
      const group = groupIds("bank-uninvoiced");
      await createGroup(group, { childStatus: "PAID" });
      const row = await deadPerJoinerRow(group);

      const result = await groupClose.closeGroupCardRefundPaidAnotherWay(closeInput(row.id, REFUND_CENTS));

      expect(result).toMatchObject({ outcome: "bank", xeroQueued: "nothing" });
      expect(await prisma.manualRefundTask.findMany({ where: { bookingId: group.children[0]! }, select: { occurrenceKey: true } })).toEqual([
        { occurrenceKey: `card-refund-paid-another-way:${row.id}:no-xero-note` },
      ]);
      expect(await noteRows(group.payments[0]!)).toEqual([]);
      expect(alertSpy).not.toHaveBeenCalled();
    });

    it("MUTATION: two officers closing two joiners' $45.00 at once both succeed, one transfer each, and the group is refunded (ALP-1454)", async () => {
      const group = groupIds("two-officers");
      await createGroup(group, { childStatus: "PAID" });
      const rows = [await deadPerJoinerRow(group, 0, CHILD_CENTS), await deadPerJoinerRow(group, 1, CHILD_CENTS)];
      // Both read the settlement as SUCCEEDED, then wait. The first to commit moves it before the second reads it again.
      const holder = await holdLockOne();
      const closes = Promise.allSettled(rows.map((row) => groupClose.closeGroupCardRefundPaidAnotherWay(closeInput(row.id, CHILD_CENTS))));
      try {
        await waitForBlockedBy(holder.pid, 2);
      } finally {
        holder.release();
        await holder.done;
      }

      expect(await closes).toMatchObject(rows.map(() => ({ status: "fulfilled", value: { outcome: "bank", amountCents: CHILD_CENTS } })));
      for (const [index, bookingId] of group.children.entries()) {
        expect(await prisma.manualRefundTask.findMany({ where: { bookingId }, select: { status: true, amountCents: true } })).toEqual([{ status: "COMPLETED", amountCents: CHILD_CENTS }]);
        expect(await prisma.bookingLedgerLine.count({ where: { bookingId, kind: "BANK_REFUND", unitCents: CHILD_CENTS } })).toBe(1);
        expect((await childPayment(group, index)).refundedAmountCents).toBe(CHILD_CENTS);
        expect(await closeAudits(rows[index]!.id)).toHaveLength(1);
      }
      expect(sent).toEqual([]);
      expect((await settlementNow(group)).status).toBe("REFUNDED");
    });

    it("one row, one winner: a bank close and a re-arm queued behind lock(1) - one commits, the other writes nothing", async () => {
      const group = groupIds("race");
      await createGroup(group, { childStatus: "PAID" });
      const row = await deadPerJoinerRow(group);

      const holder = await holdLockOne();
      const close = groupClose.closeGroupCardRefundPaidAnotherWay(closeInput(row.id, REFUND_CENTS));
      const rearm = groupTryAgain.tryOrganiserChildCardRefundAgain({ operationId: row.id, expectedOwedCents: REFUND_CENTS, actingMemberId: OFFICER_ID });
      await waitForBlockedBy(holder.pid, 2);
      holder.release();
      await holder.done;
      const [closed, rearmed] = await Promise.allSettled([close, rearm]);

      const winners = [closed, rearmed].filter((outcome) => outcome.status === "fulfilled");
      expect(winners).toHaveLength(1);
      const loser = [closed, rearmed].find((outcome) => outcome.status === "rejected") as PromiseRejectedResult;
      expect(loser.reason).toMatchObject({ status: 409 });

      const operation = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: row.id } });
      const tasks = await prisma.manualRefundTask.count({ where: { bookingId: group.children[0]! } });
      const tryAgainAudits = await prisma.auditLog.count({ where: { entityId: row.id, action: "booking-payment.card-refund.try-card-again" } });
      if (closed.status === "fulfilled") {
        expect(operation).toMatchObject({ status: "SUCCEEDED", lastError: PAID_ANOTHER_WAY_MARKER });
        expect(tasks).toBe(1);
        expect(tryAgainAudits).toBe(0);
        expect((await childPayment(group)).refundedAmountCents).toBe(REFUND_CENTS);
      } else {
        expect(operation).toMatchObject({ status: "PENDING", attempts: 0 });
        expect(tasks).toBe(0);
        expect(await closeAudits(row.id)).toHaveLength(0);
        expect((await childPayment(group)).refundedAmountCents).toBe(0);
      }
      expect(sent).toEqual([]);
    });

    it("a re-arm's first attempt finds the refund Stripe already holds under the key and records it, sending none", async () => {
      const group = groupIds("rearm");
      await createGroup(group, { childStatus: "PAID" });
      const row = await deadPerJoinerRow(group);

      const rearmed = await groupTryAgain.tryOrganiserChildCardRefundAgain({ operationId: row.id, expectedOwedCents: REFUND_CENTS, actingMemberId: OFFICER_ID });
      expect(rearmed.owedCents).toBe(REFUND_CENTS);
      expect(await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ status: "PENDING", attempts: 0 });

      // Between the re-arm and the runner, Stripe comes to hold the refund under this key (a lost answer, then made).
      const made = stripeRefund({ id: "re_race_4851_rearm", intent: group.intent, amount: REFUND_CENTS, key: row.idempotencyKey });
      let asked = 0;
      const claimed = await prisma.paymentRecoveryOperation.update({
        where: { id: row.id },
        data: { status: "PROCESSING", attempts: { increment: 1 } },
      });
      expect(claimed.attempts).toBe(1);
      const refundId = await executor.processOrganiserChildRefundOperation(claimed, CLUB_FORMAT_TEST, {
        getPaymentIntent: async () => {
          throw new Error("The settlement is on this payment, so Stripe's copy of it is not read");
        },
        listRefundsForPaymentIntent: async () => [made],
        processRefund: async () => {
          asked += 1;
          throw new Error("The runner must not send a refund Stripe already holds");
        },
      });

      expect(refundId).toBe("re_race_4851_rearm");
      expect(asked).toBe(0);
      expect(await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ status: "SUCCEEDED" });
      expect((await childPayment(group)).refundedAmountCents).toBe(REFUND_CENTS);
      expect(await prisma.paymentRefund.count({ where: { paymentId: group.payments[0]!, stripeRefundId: "re_race_4851_rearm" } })).toBe(1);
    });

    // --------------------------------------------------------- old whole group

    const LEGACY_PLAN_CENTS = [3_000, 2_000];

    it("an old whole-group refund Stripe made is recorded: the settlement flips and every child's mirror is raised", async () => {
      const group = groupIds("legacy-stripe");
      const plan = Object.fromEntries(group.children.map((id, index) => [id, LEGACY_PLAN_CENTS[index]!]));
      await createGroup(group, { childStatus: "CANCELLED", refundPlan: plan });
      const total = LEGACY_PLAN_CENTS[0]! + LEGACY_PLAN_CENTS[1]!;
      const row = await deadLegacyRow(group, total);
      await postShares(group);
      listed.set(group.intent, [stripeRefund({ id: "re_race_4851_legacy", intent: group.intent, amount: total })]);

      const result = await groupClose.closeGroupCardRefundPaidAnotherWay(closeInput(row.id, total));

      expect(result.outcome).toBe("recorded-stripe");
      expect(sent).toEqual([]);
      expect((await settlementNow(group)).status).toBe("PARTIALLY_REFUNDED");
      expect((await childPayment(group, 0)).refundedAmountCents).toBe(LEGACY_PLAN_CENTS[0]);
      expect((await childPayment(group, 1)).refundedAmountCents).toBe(LEGACY_PLAN_CENTS[1]);
      expect(await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ status: "SUCCEEDED", lastError: null });
      // The money went back to the card, so each child's plan refund is a card refund.
      expect((await planRefundLines(group)).map((line) => [line.kind, line.settlementMethod])).toEqual([
        ["CARD_REFUND", "CARD"],
        ["CARD_REFUND", "CARD"],
      ]);
      expect(alertSpy).not.toHaveBeenCalled();
      expect(await closeAudits(row.id)).toHaveLength(1);
    });

    it("with no such refund, the old whole-group close records the bank payment and credits each joiner's invoice for its share", async () => {
      const group = groupIds("legacy-bank");
      const plan = Object.fromEntries(group.children.map((id, index) => [id, LEGACY_PLAN_CENTS[index]!]));
      await createGroup(group, { childStatus: "CANCELLED", refundPlan: plan, invoiced: true });
      const total = LEGACY_PLAN_CENTS[0]! + LEGACY_PLAN_CENTS[1]!;
      const row = await deadLegacyRow(group, total);
      await postShares(group);

      const result = await groupClose.closeGroupCardRefundPaidAnotherWay(closeInput(row.id, total));

      expect(result).toMatchObject({ outcome: "bank", xeroQueued: "refund-note" });
      expect(sent).toEqual([]);
      expect((await settlementNow(group)).status).toBe("PARTIALLY_REFUNDED");
      expect((await childPayment(group, 0)).refundedAmountCents).toBe(LEGACY_PLAN_CENTS[0]);
      expect((await childPayment(group, 1)).refundedAmountCents).toBe(LEGACY_PLAN_CENTS[1]);
      expect(await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
        status: "SUCCEEDED",
        lastError: LEGACY_GROUP_REFUND_PAID_BY_BANK_NOTE,
      });
      // #4851 review (money M1): the organiser was paid by bank, so the plan's
      // refund on each child is a bank refund, never a card refund.
      const sorted = [...group.children].map((id, index) => ({ id, cents: LEGACY_PLAN_CENTS[index]! })).sort((a, b) => a.id.localeCompare(b.id));
      expect(await planRefundLines(group)).toEqual(
        sorted.map(({ id, cents }) => ({ bookingId: id, kind: "BANK_REFUND", settlementMethod: "INTERNET_BANKING", unitCents: cents })),
      );
      // #5267: one record per joiner, keyed on the row and the joiner, and one
      // bank-transfer note on each joiner's invoice for its share. The notes
      // add up to what the bank paid; no joiner gets a second ledger line.
      let notedCents = 0;
      for (const [index, childId] of group.children.entries()) {
        const tasks = await prisma.manualRefundTask.findMany({ where: { bookingId: childId } });
        expect(tasks).toEqual([
          expect.objectContaining({
            status: "COMPLETED",
            paymentId: group.payments[index]!,
            amountCents: LEGACY_PLAN_CENTS[index]!,
            occurrenceKey: `card-refund-paid-another-way:${row.id}:child:${childId}`,
          }),
        ]);
        const notes = await noteRows(group.payments[index]!);
        expect(notes).toHaveLength(1);
        expect(payloadOf(notes[0]!)).toMatchObject({ refundMethod: "internet-banking", paidAnotherWayTaskId: tasks[0]!.id });
        notedCents += payloadOf(notes[0]!).refundAmountCents as number;
        expect(await prisma.bookingLedgerLine.count({ where: { bookingId: childId, anchorKind: "REVIEW_TASK" } })).toBe(0);
        await expectBankOnlyGap(group.payments[index]!, LEGACY_PLAN_CENTS[index]!);
      }
      expect(notedCents).toBe(total);
      // The census reads the close's note from the row and takes those bank
      // lines as the plan's own; the joiner's record adds no line to explain.
      for (const childId of group.children) {
        const censusRow = (await censusStore.readBookingLedgerCensusRow(prisma, childId))!;
        expect(censusRow.groupSettlement).toMatchObject({ id: group.settlement, refundPaidByBank: true });
        const identities = census.evaluateBookingLedgerIdentities(censusRow);
        expect(identities.integrity.filter((finding) => finding.kind === "SOURCE_DRIFT")).toEqual([]);
      }
      expect(alertSpy).not.toHaveBeenCalled();
      expect(await closeAudits(row.id)).toHaveLength(1);
      // A second close finds the row closed and writes nothing.
      await expect(groupClose.closeGroupCardRefundPaidAnotherWay(closeInput(row.id, total))).rejects.toMatchObject({ status: 409 });
      expect(await closeAudits(row.id)).toHaveLength(1);
      expect(await prisma.manualRefundTask.count({ where: { bookingId: { in: group.children } } })).toBe(2);
      await expectOtherReadersLeaveCloseAlone(group, row.id, group.payments);
    });

    // ------------------------------------------ old whole group, divided afresh

    /**
     * #5631: two joiners the group's cancellation cancelled, worth $45.00 and
     * $22.50 now, and a third its own member had cancelled first, which gave nothing back. The saved
     * split still names all three, so it no longer fits.
     */
    async function createOutOfDateGroup(tag: string, options: { refundPlan?: (children: string[]) => Record<string, number> } = {}) {
      const base = groupIds(tag);
      const group: Group = { ...base, children: [...base.children, `${P}-${tag}-child-3`], payments: [...base.payments, `${P}-${tag}-pay-3`] };
      const savedPlan = options.refundPlan?.(group.children) ?? { [group.children[0]!]: 2_000, [group.children[1]!]: 1_500, [group.children[2]!]: 1_500 };
      await createGroup(group, { childStatus: "CANCELLED", refundPlan: savedPlan, invoiced: true });
      // The organiser paid for all three.
      await prisma.groupBookingSettlement.update({ where: { id: group.settlement }, data: { amountCents: CHILD_CENTS * 3 } });
      await prisma.booking.update({ where: { id: group.children[1]! }, data: { finalPriceCents: CHILD_CENTS / 2 } });
      await prisma.bookingEvent.create({
        data: { bookingId: group.children[2]!, type: "CANCELLED", snapshot: { refundMethod: "card", settledAmountCents: 0, retainedAmountCents: CHILD_CENTS } },
      });
      const total = Object.values(savedPlan).reduce((sum, cents) => sum + cents, 0);
      return { group, savedPlan, total, row: await deadLegacyRow(group, total) };
    }

    /** Everything a close may write, so a refusal can be shown to have written none of it. */
    async function writtenState(group: Group, operationId: string) {
      const bookingIds = group.children;
      const byId = { orderBy: { id: "asc" } } as const;
      return {
        settlement: await settlementNow(group),
        operation: await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: operationId } }),
        payments: await prisma.payment.findMany({ where: { id: { in: group.payments } }, ...byId }),
        tasks: await prisma.manualRefundTask.findMany({ where: { bookingId: { in: bookingIds } }, ...byId }),
        lines: await prisma.bookingLedgerLine.findMany({ where: { bookingId: { in: bookingIds } }, ...byId }),
        notes: await prisma.xeroSyncOperation.findMany({ where: { localId: { in: group.payments } }, ...byId }),
        events: await prisma.bookingEvent.findMany({ where: { bookingId: { in: bookingIds } }, ...byId }),
        audits: await closeAudits(operationId),
      };
    }

    it("#5631: a saved split that no longer fits is divided by current booking value: each joiner's record, line and note match its share", async () => {
      const { group, savedPlan, total, row } = await createOutOfDateGroup("divided");
      const plan = groupPosting.planGroupSettlementShareLines({
        settlement: { id: group.settlement, source: "STRIPE", amountCents: CHILD_CENTS * 3 },
        children: group.children.map((bookingId) => ({ bookingId, lodgeId: LODGE_ID, shareCents: CHILD_CENTS })),
      });
      await ledgerWrite.writeBookingLedgerRows(prisma, ledgerWrite.buildBookingLedgerRows(plan.postings));

      const result = await groupClose.closeGroupCardRefundPaidAnotherWay(closeInput(row.id, total));

      expect(result).toMatchObject({ outcome: "bank", amountCents: total, xeroQueued: "refund-note" });
      expect(sent).toEqual([]);
      // $50.00 over $45.00 and $22.50: two thirds and one third, the spare cent to the larger remainder.
      const shares = [3_333, 1_667];
      expect(shares[0]! + shares[1]!).toBe(total);
      for (const [index, cents] of shares.entries()) {
        const bookingId = group.children[index]!;
        expect((await childPayment(group, index)).refundedAmountCents).toBe(cents);
        const tasks = await prisma.manualRefundTask.findMany({ where: { bookingId } });
        expect(tasks).toEqual([expect.objectContaining({ status: "COMPLETED", amountCents: cents, occurrenceKey: `card-refund-paid-another-way:${row.id}:child:${bookingId}` })]);
        const notes = await noteRows(group.payments[index]!);
        expect(notes.map((note) => payloadOf(note))).toEqual([expect.objectContaining({ refundAmountCents: cents, refundMethod: "internet-banking", paidAnotherWayTaskId: tasks[0]!.id })]);
        await expectBankOnlyGap(group.payments[index]!, cents);
        // The census reads the divided split from the settlement, so the line is no drift from its source.
        const censusRow = (await censusStore.readBookingLedgerCensusRow(prisma, bookingId))!;
        expect(census.evaluateBookingLedgerIdentities(censusRow).integrity.filter((finding) => finding.kind === "SOURCE_DRIFT")).toEqual([]);
      }
      expect((await planRefundLines(group)).map((line) => [line.bookingId, line.kind, line.unitCents])).toEqual([
        [group.children[0], "BANK_REFUND", shares[0]],
        [group.children[1], "BANK_REFUND", shares[1]],
      ]);
      // The joiner who had cancelled their own booking is left exactly as they were.
      expect((await childPayment(group, 2)).refundedAmountCents).toBe(0);
      expect(await prisma.manualRefundTask.count({ where: { bookingId: group.children[2]! } })).toBe(0);
      expect(await noteRows(group.payments[2]!)).toEqual([]);

      const settlement = await settlementNow(group);
      expect(settlement.status).toBe("PARTIALLY_REFUNDED");
      expect(settlement.refundPlan).toEqual({ [group.children[0]!]: shares[0], [group.children[1]!]: shares[1], dividedFrom: savedPlan });
      expect(await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ status: "SUCCEEDED", lastError: LEGACY_GROUP_REFUND_PAID_BY_BANK_NOTE });
      expect(await closeAudits(row.id)).toEqual([
        expect.objectContaining({
          metadata: expect.objectContaining({
            division: {
              savedPlan,
              joiners: [
                { bookingId: group.children[0], valueCents: CHILD_CENTS, shareCents: shares[0] },
                { bookingId: group.children[1], valueCents: CHILD_CENTS / 2, shareCents: shares[1] },
              ],
              leftOut: [{ bookingId: group.children[2], savedCents: 1_500, reason: "own-cancellation" }],
            },
          }),
        }),
      ]);
      // #4521's trial run reads the divided plan as the one refund it was, never with the split it replaced added in.
      expect((await lookAtGroup(prisma, group.settlement)).outcome).toMatchObject({
        kind: "GROUP_LEFT_OUT", reason: "GROUP_REFUND_NOT_RECORDED", detail: expect.stringContaining("$50.00 went back in one old combined refund"),
      });
      // A second close writes nothing more.
      const after = await writtenState(group, row.id);
      await expect(groupClose.closeGroupCardRefundPaidAnotherWay(closeInput(row.id, total))).rejects.toMatchObject({ status: 409 });
      expect(await writtenState(group, row.id)).toEqual(after);
    });

    it("#5631: a joiner an edit already refunded takes its share on top of that refund", async () => {
      const { group, total, row } = await createOutOfDateGroup("divided-edit");
      await prisma.payment.update({ where: { id: group.payments[1]! }, data: { refundedAmountCents: 2_250, status: "PARTIALLY_REFUNDED" } });

      await groupClose.closeGroupCardRefundPaidAnotherWay(closeInput(row.id, total));

      expect((await childPayment(group, 0)).refundedAmountCents).toBe(3_333);
      expect((await childPayment(group, 1)).refundedAmountCents).toBe(2_250 + 1_667);
      expect(await noteRows(group.payments[1]!).then((notes) => notes.map((note) => payloadOf(note).refundAmountCents))).toEqual([1_667]);
    });

    it.each<[string, string, (group: Group) => Promise<unknown>]>([
      ["a share is more than a joiner's payment still holds", "room", (group) =>
        prisma.payment.update({ where: { id: group.payments[0]! }, data: { refundedAmountCents: CHILD_CENTS - 3_332 } })],
      ["the joiners left are worth nothing now", "worthless", (group) =>
        prisma.booking.updateMany({ where: { id: { in: group.children } }, data: { finalPriceCents: 0 } })],
      ["a joiner's own cancellation already gave money back", "own-refund", (group) =>
        prisma.payment.update({ where: { id: group.payments[2]! }, data: { refundedAmountCents: 1_500, status: "PARTIALLY_REFUNDED" } })],
      // Before #3653 such a cancellation told the member the money was refunded, and left nothing else behind.
      ["a joiner's own cancellation recorded a refund and nothing else shows it", "own-recorded", (group) =>
        prisma.bookingEvent.updateMany({ where: { bookingId: group.children[2]!, type: "CANCELLED" }, data: { snapshot: { refundMethod: "card", settledAmountCents: 1_500, retainedAmountCents: 3_000 } } })],
      ["a joiner's own cancellation has a hand-back still open, with no key", "own-hand-back", (group) =>
        prisma.manualRefundTask.create({ data: { bookingId: group.children[2]!, paymentId: group.payments[2]!, kind: "CANCELLED_BOOKING_HAND_BACK", amountCents: 1_500, raisedAmountCents: 1_500, reason: "Cancelled by its member" } })],
      ["a joiner's ledger already holds this payment's refund line", "posted", (group) =>
        ledgerWrite.writeBookingLedgerRows(prisma, ledgerWrite.buildBookingLedgerRows([
          groupPosting.planGroupSettlementRefundLine({ settlement: { id: group.settlement, source: "STRIPE", refundPaidByBank: false }, bookingId: group.children[0]!, lodgeId: LODGE_ID, refundCents: 2_000 })!,
        ]))],
      ["the group's cancellation has not finished with a joiner", "cancelling", async (group) => {
        await prisma.booking.update({ where: { id: group.children[1]! }, data: { status: "PAID" } });
        await prisma.groupBooking.update({ where: { id: group.group }, data: { status: "CANCELLED" } });
      }],
    ])("#5631: refuses and writes nothing where %s", async (_state, tag, arrange) => {
      const { group, total, row } = await createOutOfDateGroup(`refused-${tag}`);
      await arrange(group);
      const before = await writtenState(group, row.id);
      await expect(groupClose.closeGroupCardRefundPaidAnotherWay(closeInput(row.id, total))).rejects.toMatchObject({
        status: 409,
        message: tag === "cancelling" ? mirrorHandBack.GROUP_CANCEL_IN_PROGRESS_MESSAGE : expect.stringContaining("cannot be divided between them"),
      });
      expect(await writtenState(group, row.id)).toEqual(before);
    });
  },
);
