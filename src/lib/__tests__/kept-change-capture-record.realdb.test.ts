/**
 * Real-PostgreSQL proof for #4324 (owner decision 25 Oct 2026; `INV-PAY-144`,
 * `INV-PAY-139`): a late card payment for a booking change that a treasurer
 * KEPT on a cancelled booking whose primary invoice bills the change is
 * recorded by ONE document, decided once under the approval task's row lock
 * and then the change's supplementary-invoice anchor lock.
 *
 *  1. The keep (the dismissal's status-fenced claim, then its plan on the same
 *     transaction) racing the repair tool's supplementary invoice for the same
 *     change, both queued on a session holding the change's anchor lock: the
 *     capture ends with one recorder, whichever wins. And where the change's
 *     own ask was withdrawn, the repair tool re-raising its invoice ahead of
 *     the keep on that anchor: the keep decides after it, so no kept-capture
 *     invoice is raised beside it (what the anchor lock alone prevents).
 *  2. The repair tool's kept-capture action racing a keep of the same task,
 *     both queued on a session holding the task row: one receipt row, which
 *     the loser finds.
 *  3. A webhook replay of the capture after the keep (twice at once) goes
 *     through the REAL late-success release and answers `already-released`;
 *     no second record is queued.
 *  4. An approval after a reopen, committed while the receipt's worker is
 *     between its claim and its locked decision: the worker reads the task
 *     again under the anchor lock and stands down - no payment reaches Xero.
 *  5. (Review C1.) A re-keep after a reopen racing the receipt's worker, the
 *     worker first on the change's anchor while the re-keep's claim is still
 *     uncommitted: the worker closes its row in the transaction that read
 *     "not kept", so the re-keep queues a fresh receipt - one live recorder.
 *  6. (Item 11.) The keep raising the kept-capture invoice for a change whose
 *     own invoice was withdrawn, then the repair tool's supplementary enqueue
 *     for that change: no second invoice, paid or unpaid.
 *  7. (Review CONC-1.) A treasurer's paid-another-way close of the capture's
 *     approved refund racing the repair tool's supplementary invoice for the
 *     change, the invoice first on the change's anchor: the close reads its
 *     plan under that anchor, so it finds the invoice and queues no
 *     kept-capture invoice beside it - one recorder.
 *  8. (#3403 LANE-SYNC.) The change's waiting invoice moved off the
 *     capture's intent onto a carrier (#4406): the keep reads it as the
 *     change's invoice answering the capture, and the real release takes it
 *     back and pays it - no receipt and no kept-capture invoice beside it.
 *  9. (#5220.) A reaper-retired change invoice the keep revives: raised
 *     unpaid, its capture's receipt commits with the keep (d); refused
 *     (short of the ask, already linked, another queued), its captured stamp
 *     commits with the keep and only that claim carries the officer's email;
 *     a rolled-back keep writes neither. The keep's decision racing the
 *     webhook's release, both orders forced on the anchor, revives once and
 *     queues one receipt (c); a reopen then approval withdraws the revived
 *     row and its receipt (e).
 *
 * 10. (#5312.) The keep through the REAL dismissal door: it waits on the
 *     change's anchor holding lock(1), the booking row and the Payment row,
 *     then revives the retired change invoice and commits its receipt.
 *
 * Elsewhere the dismissal is driven as `resolveManualRefundTask` drives it -
 * the `OPEN -> DISMISSED` guarded `updateMany`, then
 * `planKeptLateCaptureXeroRecord` on the same transaction - rather than through
 * the whole door, whose other arms (settlement routes, audits) are those
 * proofs' noise. Case 10 runs the door itself, so the receipt's enqueue is
 * exercised inside the door's real lock order.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL the shard provisions (#1881); it cleans its own
 * uniquely-namespaced `race-4324-` fixtures.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { CREDIT_RELEASE_ASK_REASON } from "@/lib/credit-release-ask-keys";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";
import { releaseOnDisconnect } from "./support/release-on-disconnect";

import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { realElapsedMs } from "@/lib/__tests__/helpers/clock";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const OWNER_ID = "race-4324-owner";
const LODGE_ID = "race-4324-lodge";
const BOOKING_ID = "race-4324-booking";
const PAYMENT_ID = "race-4324-payment";
const PRIMARY_TX_ID = "race-4324-primary-capture";
const CHANGE_TX_ID = "race-4324-change-capture";
const MODIFICATION_ID = "race-4324-modification";
/** 4384-R2: a second marked edit that raced the primary, made after the first - the gap's first anchor. */
const FIRST_ANCHOR_ID = "race-4324-modification-first";
const TASK_ID = "race-4324-approval-task";
const PRIMARY_INTENT = "pi_race_4324_primary";
const CHANGE_INTENT = "pi_race_4324_change";
/** #3403: the later request a superseded ask's invoice was moved onto. */
const CARRIER_INTENT = "pi_race_4324_carrier";
const INVOICE_ID = "race-4324-xero-invoice";
const ZONE = "Pacific/Auckland";
const LOCK_POLL_TIMEOUT_MS = 5_000;
const REFUND_OPERATION_ID = "race-4324-approval-refund";
/** #5220: the outbox label of another ask's invoice queued on the same change. */
const OTHER_ASK_LABEL = "race-4324-other-ask";

let prisma: PrismaClient;
let observerClient: PrismaClient;
let keep: typeof import("@/lib/late-capture-kept-xero");
let release: typeof import("@/lib/xero-supplementary-invoice-late-capture");
let supplementary: typeof import("@/lib/xero-supplementary-invoice-enqueue");
let kept: typeof import("@/lib/xero-kept-late-capture-invoice");
let recorder: typeof import("@/lib/additional-capture-recorder");
let worker: typeof import("@/lib/additional-capture-xero-receipt");
let claim: typeof import("@/lib/xero-operation-claim");
let withdraw: typeof import("@/lib/additional-payment-withdraw");
let paidAnotherWay: typeof import("@/lib/card-refund-paid-another-way");
let gapCheck: typeof import("@/lib/xero-primary-invoice-fee-gap");
let invoiceKey: typeof import("@/lib/xero-booking-invoice-key");
let refundNote: typeof import("@/lib/late-capture-refund-credit-note");
let door: typeof import("@/lib/manual-refund-task-resolution");
let receiptVerdict: typeof import("@/lib/late-capture-xero-receipt");
let receiptNote: typeof import("@/lib/paid-another-way-receipt-note");
let snapshotLoader: typeof import("@/lib/xero-booking-repair-kept-change-evidence");
let eligibleCash: typeof import("@/lib/refund-note-eligible-cash");
let CLUB_FORMAT_TEST: (typeof import("@/lib/__tests__/support/club-format-fixture"))["CLUB_FORMAT_TEST"];

async function clean(): Promise<void> {
  await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { in: [REFUND_OPERATION_ID, TASK_ID] } }, { targetId: BOOKING_ID }] } });
  // #5312: the real dismissal door records the booking's event.
  await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID } });
  // #4627: the doors post journal batches bridged to these lines; release them first.
  await releaseBookingJournalForTeardown(prisma, [BOOKING_ID]);
  await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.paymentRecoveryOperation.deleteMany({ where: { id: REFUND_OPERATION_ID } });
  await prisma.xeroSyncOperation.deleteMany({
    where: { localId: { in: [CHANGE_TX_ID, PRIMARY_TX_ID, PAYMENT_ID, BOOKING_ID, MODIFICATION_ID, FIRST_ANCHOR_ID, TASK_ID] } },
  });
  await prisma.xeroObjectLink.deleteMany({ where: { localModel: "BookingModification", localId: MODIFICATION_ID } });
  // #4383: the receipt's payment links, on the capture and the payment.
  await prisma.xeroObjectLink.deleteMany({ where: { localId: { in: [CHANGE_TX_ID, PAYMENT_ID] } } });
  // #4380: the credit-release sweep's link, on its ask row.
  await prisma.xeroObjectLink.deleteMany({ where: { role: "CREDIT_RELEASE_PAYMENT", metadata: { path: ["paymentIntentId"], equals: CHANGE_INTENT } } });
  await prisma.manualRefundTask.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.paymentRefund.deleteMany({ where: { paymentId: PAYMENT_ID } });
  await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID } });
  await prisma.bookingModification.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.payment.deleteMany({ where: { id: PAYMENT_ID } });
  await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
}

/**
 * A paid-cancelled card booking: its primary invoice ($380, raised after a $80
 * edit settled against it) linked, $300 paid; the change's $80 card ask
 * captured after the cancel, its approval task open.
 */
async function seed(taskStatus: "OPEN" | "DISMISSED" | "COMPLETED" = "OPEN", options: { marked?: boolean } = {}): Promise<void> {
  await prisma.booking.create({
    data: {
      id: BOOKING_ID,
      memberId: OWNER_ID,
      lodgeId: LODGE_ID,
      checkIn: new Date("2026-09-10T00:00:00.000Z"),
      checkOut: new Date("2026-09-12T00:00:00.000Z"),
      status: "CANCELLED",
      totalPriceCents: 38_000,
      finalPriceCents: 38_000,
    },
  });
  await prisma.bookingModification.create({
    data: {
      id: MODIFICATION_ID,
      bookingId: BOOKING_ID,
      memberId: OWNER_ID,
      modificationType: "GUEST_ADD",
      previousData: {},
      newData: options.marked === false ? {} : { primaryInvoiceSettlement: { settledAgainstPrimaryInvoice: true } },
      priceDiffCents: 8_000,
    },
  });
  await prisma.payment.create({
    data: {
      id: PAYMENT_ID,
      bookingId: BOOKING_ID,
      amountCents: 30_000,
      source: "STRIPE",
      status: "SUCCEEDED",
      stripePaymentIntentId: PRIMARY_INTENT,
      xeroInvoiceId: INVOICE_ID,
    },
  });
  await prisma.paymentTransaction.create({
    data: {
      id: PRIMARY_TX_ID,
      paymentId: PAYMENT_ID,
      kind: "PRIMARY",
      source: "STRIPE",
      stripePaymentIntentId: PRIMARY_INTENT,
      amountCents: 30_000,
      status: "SUCCEEDED",
    },
  });
  await prisma.paymentTransaction.create({
    data: {
      id: CHANGE_TX_ID,
      paymentId: PAYMENT_ID,
      kind: "ADDITIONAL",
      source: "STRIPE",
      stripePaymentIntentId: CHANGE_INTENT,
      amountCents: 8_000,
      status: "SUCCEEDED",
      hadIssuedXeroInvoice: false,
      bookingModificationId: MODIFICATION_ID,
    },
  });
  await prisma.manualRefundTask.create({
    data: {
      id: TASK_ID,
      bookingId: BOOKING_ID,
      paymentId: PAYMENT_ID,
      kind: "DELETED_BOOKING_LATE_CAPTURE",
      status: taskStatus,
      lateCaptureApprovalIntentId: CHANGE_INTENT,
      amountCents: 8_000,
      reason: "Late capture held for a treasurer (race proof)",
      ...(taskStatus !== "OPEN" ? { completedAt: new Date("2026-06-20T00:00:00.000Z"), note: taskStatus === "DISMISSED" ? "kept" : "refund approved" } : {}),
    },
  });
}

const receiptRows = () =>
  prisma.xeroSyncOperation.findMany({
    where: { localModel: "PaymentTransaction", localId: CHANGE_TX_ID, queueType: "ADDITIONAL_CAPTURE_RECEIPT" },
    select: { id: true, status: true, lastErrorCode: true, requestPayload: true },
  });

const supplementaryRows = () =>
  prisma.xeroSyncOperation.findMany({
    where: { localModel: "BookingModification", localId: MODIFICATION_ID, queueType: "SUPPLEMENTARY_INVOICE" },
    select: { id: true, status: true, requestPayload: true },
  });

/** The keep, as `resolveManualRefundTask` runs it: the status-fenced claim, then the plan, on one transaction. */
function dismiss() {
  return prisma.$transaction(
    async (tx) => {
      const claimed = await tx.manualRefundTask.updateMany({
        where: { id: TASK_ID, status: "OPEN" },
        data: { status: "DISMISSED", completedAt: new Date(), note: "kept (race proof)" },
      });
      if (claimed.count === 0) return { kind: "lost-claim" as const };
      return keep.planKeptLateCaptureXeroRecord({
        manualRefundTaskId: TASK_ID,
        bookingId: BOOKING_ID,
        paymentIntentId: CHANGE_INTENT,
        clubZone: ZONE as never,
        store: tx,
      });
    },
    { timeout: 20_000 },
  );
}

/** The repair tool's kept-capture action: the same decision on a transaction of its own. */
function repairRecord() {
  return prisma.$transaction(
    (tx) =>
      keep.planKeptLateCaptureXeroRecord({
        manualRefundTaskId: TASK_ID,
        bookingId: BOOKING_ID,
        paymentIntentId: CHANGE_INTENT,
        clubZone: ZONE as never,
        store: tx,
      }),
    { timeout: 20_000 },
  );
}

/** How many sessions are queued behind this backend (`pg_blocking_pids`). */
async function untilQueuedBehind(blockerPid: number, target = 1): Promise<number> {
  const startedAt = process.hrtime.bigint();
  let queued = 0;
  while (realElapsedMs(startedAt) < LOCK_POLL_TIMEOUT_MS) {
    const rows = await observerClient.$queryRaw<Array<{ count: number }>>`
      SELECT COUNT(*)::int AS "count" FROM pg_stat_activity
      WHERE datname = current_database() AND ${blockerPid}::int = ANY(pg_blocking_pids(pid))
    `;
    queued = rows[0]?.count ?? 0;
    if (queued >= target) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return queued;
}

/**
 * How many sessions in this database are waiting on a lock at all. Row locks
 * queue their waiters behind one another (the second waits on the first's
 * tuple lock), so a row-lock barrier counts waiters, not the holder's.
 */
async function untilWaiting(target: number): Promise<number> {
  const startedAt = process.hrtime.bigint();
  let waiting = 0;
  while (realElapsedMs(startedAt) < LOCK_POLL_TIMEOUT_MS) {
    const rows = await observerClient.$queryRaw<Array<{ count: number }>>`
      SELECT COUNT(*)::int AS "count" FROM pg_stat_activity
      WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0
    `;
    waiting = rows[0]?.count ?? 0;
    if (waiting >= target) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return waiting;
}

/** A session that takes `lock` and holds it until released; resolves its pid once held. */
async function holdLock(lock: (tx: Prisma.TransactionClient) => Promise<unknown>) {
  let releaseHolder!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseHolder = resolve;
  });
  let pid = 0;
  let locked!: () => void;
  const lockTaken = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const holder = prisma.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
      pid = rows[0]?.pid ?? 0;
      await lock(tx);
      locked();
      await held;
    },
    { timeout: 20_000 },
  );
  await lockTaken;
  return { pid, release: releaseHolder, done: holder };
}

(RUN ? describe : describe.skip)("a kept change capture is recorded once, on PostgreSQL (#4324)", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Kept change capture record");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = (await import("@/lib/prisma")) as unknown as { prisma: PrismaClient });
    keep = await import("@/lib/late-capture-kept-xero");
    release = await import("@/lib/xero-supplementary-invoice-late-capture");
    supplementary = await import("@/lib/xero-supplementary-invoice-enqueue");
    kept = await import("@/lib/xero-kept-late-capture-invoice");
    recorder = await import("@/lib/additional-capture-recorder");
    worker = await import("@/lib/additional-capture-xero-receipt");
    claim = await import("@/lib/xero-operation-claim");
    withdraw = await import("@/lib/additional-payment-withdraw");
    paidAnotherWay = await import("@/lib/card-refund-paid-another-way");
    gapCheck = await import("@/lib/xero-primary-invoice-fee-gap");
    invoiceKey = await import("@/lib/xero-booking-invoice-key");
    refundNote = await import("@/lib/late-capture-refund-credit-note");
    door = await import("@/lib/manual-refund-task-resolution");
    receiptVerdict = await import("@/lib/late-capture-xero-receipt");
    receiptNote = await import("@/lib/paid-another-way-receipt-note");
    snapshotLoader = await import("@/lib/xero-booking-repair-kept-change-evidence");
    eligibleCash = await import("@/lib/refund-note-eligible-cash");
    ({ CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture"));
    const [{ PrismaClient: SeparatePrismaClient }, { createPrismaPgAdapter }] = await Promise.all([
      import("@prisma/client"),
      import("@/lib/prisma-adapter"),
    ]);
    const observerUrl = new URL(RACE_DB_URL);
    observerUrl.searchParams.set("connection_limit", "1");
    observerUrl.searchParams.set("application_name", "race-4324-observer");
    observerClient = releaseOnDisconnect(new SeparatePrismaClient<Prisma.PrismaClientOptions>({ adapter: createPrismaPgAdapter(observerUrl.toString()) }));
    await observerClient.$connect();

    await clean();
    await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
    await prisma.member.deleteMany({ where: { id: OWNER_ID } });
    await prisma.member.create({
      data: {
        id: OWNER_ID,
        email: `${OWNER_ID}@example.invalid`,
        passwordHash: "not-a-real-password",
        firstName: "Owner",
        lastName: "Proof",
        ageTier: "ADULT",
        canLogin: true,
      },
    });
    await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 4324 Lodge", slug: "race-4324" } });
  }, 120_000);

  beforeEach(async () => {
    await clean();
  });

  afterAll(async () => {
    if (!prisma) return;
    try {
      await clean();
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: OWNER_ID } });
    } finally {
      await observerClient?.$disconnect();
    }
  });

  it("the keep and the repair tool's supplementary invoice for the change, at once: one recorder", { timeout: 30_000 }, async () => {
    // A change that never had a supplementary invoice, which the repair tool now raises.
    await seed("OPEN", { marked: false });
    const holder = await holdLock((tx) => supplementary.lockSupplementaryInvoiceAnchor(tx, MODIFICATION_ID));
    const both = Promise.allSettled([
      dismiss(),
      supplementary.enqueueXeroSupplementaryInvoiceOperation({
        bookingId: BOOKING_ID,
        bookingModificationId: MODIFICATION_ID,
        priceDiffCents: 8_000,
        changeFeeCents: 0,
      }),
    ]);
    expect(await untilQueuedBehind(holder.pid, 2)).toBe(2);
    holder.release();
    await holder.done;
    const [keepOutcome, invoiceOutcome] = await both;
    expect(keepOutcome.status).toBe("fulfilled");
    expect(invoiceOutcome.status).toBe("fulfilled");

    const receipts = (await receiptRows()).filter((row) => row.status !== "CANCELLED");
    const invoices = (await supplementaryRows()).filter((row) => row.status !== "CANCELLED");
    expect(invoices).toHaveLength(1);
    // Whichever won, the capture's recorder is one document: the change's own
    // invoice where it records the payment (a queued receipt then stands down
    // at its worker), else the receipt.
    const now = await recorder.readCaptureRecorder({
      bookingId: BOOKING_ID,
      primaryInvoiceId: INVOICE_ID,
      paymentIntentId: CHANGE_INTENT,
      bookingModificationId: MODIFICATION_ID,
    });
    const invoicePays = (invoices[0]!.requestPayload as { recordPayment?: boolean }).recordPayment !== false;
    if (invoicePays) {
      expect(now.kind).toBe("supplementary-invoice");
    } else {
      expect(receipts).toHaveLength(1);
      expect(now.kind).toBe("receipt");
    }
    expect(receipts.length).toBeLessThanOrEqual(1);
  });

  it("MUTATION (anchor lock): the repair tool re-raises a withdrawn change's invoice ahead of the keep - the keep decides after it, so no kept invoice is raised beside it", { timeout: 30_000 }, async () => {
    // The change's own ask was withdrawn (the real enqueue, then the write
    // `withdrawAdditionalPaymentAsk` makes), so on its own the keep reads
    // "nothing bills the change" and would raise the kept-capture invoice.
    await seed("OPEN", { marked: false });
    const withdrawnAsk = await supplementary.enqueueXeroSupplementaryInvoiceOperation(
      { bookingId: BOOKING_ID, bookingModificationId: MODIFICATION_ID, priceDiffCents: 8_000, changeFeeCents: 0 },
      { paymentIntentId: "pi_race_4324_superseded", waitForConfirmedAdditionalPayment: true },
    );
    expect(withdrawnAsk.queueOperationId).toBeTruthy();
    await prisma.xeroSyncOperation.updateMany({
      where: { id: withdrawnAsk.queueOperationId!, status: "WAITING_PAYMENT" },
      data: { status: "CANCELLED", completedAt: new Date(), lastErrorCode: withdraw.ADDITIONAL_ASK_WITHDRAWN_XERO_ERROR_CODE },
    });

    // The repair tool's supplementary invoice for the change queues first on
    // the change's anchor; the keep starts only once it is queued there. The
    // keep's decision serialises on that anchor and NOT on anything the repair
    // enqueue holds, so only the anchor lock puts it behind the invoice.
    const holder = await holdLock((tx) => supplementary.lockSupplementaryInvoiceAnchor(tx, MODIFICATION_ID));
    let queuedBehind = 0;
    let keepOutcome: PromiseSettledResult<Awaited<ReturnType<typeof dismiss>>> | undefined;
    let invoiceOutcome: PromiseSettledResult<unknown> | undefined;
    try {
      const reRaise = supplementary.enqueueXeroSupplementaryInvoiceOperation({
        bookingId: BOOKING_ID,
        bookingModificationId: MODIFICATION_ID,
        priceDiffCents: 8_000,
        changeFeeCents: 0,
      });
      const reRaiseSettled = reRaise.then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      );
      expect(await untilQueuedBehind(holder.pid, 1)).toBe(1);
      const keepRun = dismiss();
      const keepSettled = keepRun.then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      );
      // Under the lock the keep queues behind the holder too; without it the
      // keep decides at once, and this stops waiting when it has.
      queuedBehind = await Promise.race([untilQueuedBehind(holder.pid, 2), keepSettled.then(() => -1)]);
      holder.release();
      await holder.done;
      [keepOutcome, invoiceOutcome] = await Promise.all([keepSettled, reRaiseSettled]);
    } finally {
      holder.release();
      await holder.done.catch(() => undefined);
    }

    expect(invoiceOutcome?.status).toBe("fulfilled");
    expect(keepOutcome?.status).toBe("fulfilled");
    const keptInvoices = await prisma.xeroSyncOperation.findMany({
      where: { localModel: "ManualRefundTask", localId: TASK_ID, queueType: "KEPT_LATE_CAPTURE_INVOICE" },
      select: { id: true, status: true },
    });
    const invoices = (await supplementaryRows()).filter((row) => row.status !== "CANCELLED");
    expect(keptInvoices).toEqual([]);
    expect(invoices).toHaveLength(1);
    expect((invoices[0]!.requestPayload as { recordPayment?: boolean }).recordPayment).toBe(true);
    expect((await receiptRows()).filter((row) => row.status !== "CANCELLED")).toEqual([]);
    // One recorder: the change's re-raised invoice records the $80.
    await expect(
      recorder.readCaptureRecorder({
        bookingId: BOOKING_ID,
        primaryInvoiceId: INVOICE_ID,
        paymentIntentId: CHANGE_INTENT,
        bookingModificationId: MODIFICATION_ID,
      }),
    ).resolves.toMatchObject({ kind: "supplementary-invoice" });
    expect(keepOutcome).toEqual({ status: "fulfilled", value: { kind: "none" } });
    // The keep waited on the change's anchor, behind the repair tool's invoice.
    expect(queuedBehind).toBe(2);
  });

  it("the repair tool's action and a re-keep of the same task, at once: one receipt, which the loser finds", { timeout: 30_000 }, async () => {
    await seed("DISMISSED");
    const holder = await holdLock((tx) => kept.lockKeptLateCaptureTask(tx, TASK_ID));
    const both = Promise.all([repairRecord(), repairRecord()]);
    expect(await untilWaiting(2)).toBe(2);
    holder.release();
    await holder.done;
    const outcomes = await both;

    const rows = await receiptRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "PENDING" });
    expect(outcomes).toEqual([
      { kind: "receipt-queued", queueOperationId: rows[0]!.id },
      { kind: "receipt-queued", queueOperationId: rows[0]!.id },
    ]);
    const keptInvoices = await prisma.xeroSyncOperation.count({
      where: { localModel: "ManualRefundTask", localId: TASK_ID, queueType: "KEPT_LATE_CAPTURE_INVOICE" },
    });
    expect(keptInvoices).toBe(0);
  });

  it("the keep against the repair tool's action on a task still OPEN: one receipt, whichever commits first", { timeout: 30_000 }, async () => {
    await seed("OPEN");
    const holder = await holdLock((tx) => kept.lockKeptLateCaptureTask(tx, TASK_ID));
    const both = Promise.all([dismiss(), repairRecord()]);
    expect(await untilWaiting(2)).toBe(2);
    holder.release();
    await holder.done;
    await both;
    expect(await receiptRows()).toHaveLength(1);
  });

  it("a webhook replay after the keep, twice at once, answers already-released and queues no second record", async () => {
    await seed("OPEN");
    const plan = await dismiss();
    expect(plan).toMatchObject({ kind: "receipt-queued" });
    const replays = await Promise.all([
      release.releaseXeroSupplementaryInvoiceForCapturedPaymentIntent(CHANGE_INTENT),
      release.releaseXeroSupplementaryInvoiceForCapturedPaymentIntent(CHANGE_INTENT),
    ]);
    expect(replays.map((result) => result.outcome)).toEqual(["already-released", "already-released"]);
    expect(replays.every((result) => result.released === 0)).toBe(true);
    expect(await receiptRows()).toHaveLength(1);
  });

  it("MUTATION #3403 LANE-SYNC: the change's invoice moved off the capture's intent onto a carrier answers the keep - the release takes it back and pays it, and nothing else records the capture", async () => {
    await seed("OPEN", { marked: false });
    // The change's invoice, parked on its ask (the real enqueue) ...
    const parked = await supplementary.enqueueXeroSupplementaryInvoiceOperation(
      { bookingId: BOOKING_ID, bookingModificationId: MODIFICATION_ID, priceDiffCents: 8_000, changeFeeCents: 0 },
      { paymentIntentId: CHANGE_INTENT, waitForConfirmedAdditionalPayment: true },
    );
    const parkedRow = await prisma.xeroSyncOperation.findUniqueOrThrow({
      where: { id: parked.queueOperationId! },
      select: { status: true, requestPayload: true },
    });
    expect(parkedRow.status).toBe("WAITING_PAYMENT");
    // ... then moved by #4406's supersede onto the request carrying its
    // balance, written as `followSupersededAskInvoicesToCarrier` writes it.
    await prisma.xeroSyncOperation.update({
      where: { id: parked.queueOperationId! },
      data: {
        requestPayload: {
          ...(parkedRow.requestPayload as Prisma.JsonObject),
          paymentIntentId: CARRIER_INTENT,
          parkedFromPaymentIntentId: CHANGE_INTENT,
        },
      },
    });

    // The keep reads the moved invoice as the change's, answering this capture.
    const plan = await dismiss();
    expect(plan).toEqual({ kind: "change-payment", paymentIntentId: CHANGE_INTENT });
    expect(await receiptRows()).toEqual([]);

    // The real release takes it back to this capture's intent and releases it, paid.
    const released = await release.releaseXeroSupplementaryInvoiceForCapturedPaymentIntent(CHANGE_INTENT);
    expect(released.released).toBe(1);
    const invoices = await supplementaryRows();
    expect(invoices).toHaveLength(1);
    const payload = invoices[0]!.requestPayload as Record<string, unknown>;
    expect(invoices[0]!.status).not.toBe("WAITING_PAYMENT");
    expect(invoices[0]!.status).not.toBe("CANCELLED");
    expect(payload).toMatchObject({ paymentIntentId: CHANGE_INTENT, takenBackFromPaymentIntentId: CARRIER_INTENT });
    expect(payload.parkedFromPaymentIntentId).toBeUndefined();
    expect(payload.recordPayment).not.toBe(false);

    // One recorder: the change's invoice. No receipt, no kept-capture invoice.
    expect(await receiptRows()).toEqual([]);
    expect(
      await prisma.xeroSyncOperation.count({ where: { localModel: "ManualRefundTask", localId: TASK_ID, queueType: "KEPT_LATE_CAPTURE_INVOICE" } }),
    ).toBe(0);
    await expect(
      recorder.readCaptureRecorder({
        bookingId: BOOKING_ID,
        primaryInvoiceId: INVOICE_ID,
        paymentIntentId: CHANGE_INTENT,
        bookingModificationId: MODIFICATION_ID,
      }),
    ).resolves.toEqual({ kind: "supplementary-invoice", operationId: parked.queueOperationId });
  });

  it("a re-kept capture whose named invoice was issued unpaid gets a receipt, not a second invoice", async () => {
    await seed("OPEN", { marked: false });
    const invoice = await supplementary.enqueueXeroSupplementaryInvoiceOperation(
      { bookingId: BOOKING_ID, bookingModificationId: MODIFICATION_ID, priceDiffCents: 8_000, changeFeeCents: 0 },
      { paymentIntentId: CHANGE_INTENT, recordPayment: false },
    );
    await prisma.xeroSyncOperation.updateMany({
      where: { id: invoice.queueOperationId!, status: "PENDING" },
      data: { status: "SUCCEEDED", completedAt: new Date() },
    });
    await prisma.xeroObjectLink.create({
      data: { localModel: "BookingModification", localId: MODIFICATION_ID, xeroObjectType: "INVOICE", xeroObjectId: "race-4324-unpaid-invoice", role: "SUPPLEMENTARY_INVOICE", active: true },
    });
    await expect(dismiss()).resolves.toMatchObject({ kind: "receipt-queued" });
    const rows = await receiptRows();
    expect(rows).toHaveLength(1);
    const replay = await repairRecord();
    expect(replay).toEqual({ kind: "receipt-queued", queueOperationId: rows[0]!.id });
    await expect(recorder.readCaptureRecorder({
      bookingId: BOOKING_ID, primaryInvoiceId: INVOICE_ID,
      paymentIntentId: CHANGE_INTENT, bookingModificationId: MODIFICATION_ID,
    })).resolves.toMatchObject({
      kind: "receipt",
      targets: [
        { kind: "CHANGE_INVOICE", operation: { id: invoice.queueOperationId } },
        { kind: "PRIMARY_INVOICE" },
      ],
    });
    expect(await prisma.xeroSyncOperation.count({ where: { localId: TASK_ID, queueType: "KEPT_LATE_CAPTURE_INVOICE" } })).toBe(0);
  });

  it("an approval committed between the receipt worker's claim and its locked decision: the worker stands down, nothing reaches Xero", async () => {
    await seed("OPEN");
    await dismiss();
    const [row] = await receiptRows();
    const claimed = await claim.claimXeroSyncOperationToRunning(row!.id, {
      direction: "OUTBOUND",
      entityType: "PAYMENT",
      operationType: "CREATE",
      localModel: { in: ["PaymentTransaction"] },
    });
    expect(claimed).toBeTruthy();
    // Reopened, then approved: the approval's claim and its settlement, on one transaction.
    await prisma.$transaction(async (tx) => {
      await tx.manualRefundTask.update({ where: { id: TASK_ID }, data: { status: "COMPLETED" } });
      await kept.settleKeptLateCaptureRecordOnApproval({ manualRefundTaskId: TASK_ID, paymentIntentId: CHANGE_INTENT, store: tx });
    });
    // A RUNNING row is not the approval's to withdraw; its worker reads the task again.
    expect((await receiptRows())[0]).toMatchObject({ status: "RUNNING" });

    const paid: unknown[] = [];
    await worker.recordAdditionalCaptureReceipt(
      { syncOperation: claimed! },
      {
        getAuthenticatedXeroClient: async () =>
          ({
            tenantId: "tenant",
            xero: {
              accountingApi: {
                getInvoice: async () => ({
                  body: { invoices: [{ invoiceID: INVOICE_ID, status: "AUTHORISED", amountDue: 80, payments: [] }] },
                }),
              },
            },
          }) as never,
        callXeroApi: ((call: () => Promise<unknown>) => call()) as never,
        createXeroPaymentForInvoice: async (input) => {
          paid.push(input);
          return "xero_payment_unreachable";
        },
        readStripeCaptureDocumentDate: async () => "2026-06-20",
      },
    );
    expect(paid).toEqual([]);
    expect((await receiptRows())[0]).toMatchObject({ status: "CANCELLED" });
  });

  it("MUTATION review C1: a re-keep racing the receipt's worker after a reopen ends with exactly one live recorder", { timeout: 30_000 }, async () => {
    await seed("OPEN");
    await dismiss();
    const [row] = await receiptRows();
    // Reopened (DISMISSED -> OPEN), and the outbox claims the undecided receipt.
    await prisma.manualRefundTask.update({ where: { id: TASK_ID }, data: { status: "OPEN", completedAt: null } });
    const claimed = await claim.claimXeroSyncOperationToRunning(row!.id, {
      direction: "OUTBOUND",
      entityType: "PAYMENT",
      operationType: "CREATE",
      localModel: { in: ["PaymentTransaction"] },
    });
    expect(claimed).toBeTruthy();

    // The worker queues first on the change's anchor, then the re-keep (its
    // OPEN -> DISMISSED claim uncommitted behind it). Released, the worker
    // reads the task as OPEN - the re-keep has not committed - and decides.
    const holder = await holdLock((tx) => supplementary.lockSupplementaryInvoiceAnchor(tx, MODIFICATION_ID));
    const paid: unknown[] = [];
    let workerOutcome: PromiseSettledResult<string | null> | undefined;
    let keepOutcome: PromiseSettledResult<Awaited<ReturnType<typeof dismiss>>> | undefined;
    try {
      const work = worker
        .recordAdditionalCaptureReceipt(
          { syncOperation: claimed! },
          {
            getAuthenticatedXeroClient: async () => {
              throw new Error("no Xero call for a capture no longer kept");
            },
            callXeroApi: ((call: () => Promise<unknown>) => call()) as never,
            createXeroPaymentForInvoice: async (input) => {
              paid.push(input);
              return "xero_payment_unreachable";
            },
            readStripeCaptureDocumentDate: async () => "2026-06-20",
          },
        )
        .then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason: unknown) => ({ status: "rejected" as const, reason }),
        );
      expect(await untilQueuedBehind(holder.pid, 1)).toBe(1);
      const reKeep = dismiss().then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      );
      expect(await untilQueuedBehind(holder.pid, 2)).toBe(2);
      holder.release();
      await holder.done;
      [workerOutcome, keepOutcome] = await Promise.all([work, reKeep]);
    } finally {
      holder.release();
      await holder.done.catch(() => undefined);
    }

    expect(workerOutcome).toEqual({ status: "fulfilled", value: null });
    expect(paid).toEqual([]);
    const rows = await receiptRows();
    const live = rows.filter((candidate) => candidate.status !== "CANCELLED");
    // INV-PAY-144: the re-kept capture has one live recorder - a fresh receipt,
    // never the row the worker closed.
    expect(rows.find((candidate) => candidate.id === row!.id)).toMatchObject({ status: "CANCELLED" });
    expect(live).toHaveLength(1);
    expect(live[0]!.id).not.toBe(row!.id);
    expect(keepOutcome).toEqual({ status: "fulfilled", value: { kind: "receipt-queued", queueOperationId: live[0]!.id } });
  });

  it("MUTATION item 11: the keep's kept-capture invoice for a withdrawn change, then the repair tool's supplementary enqueue: no second invoice", { timeout: 30_000 }, async () => {
    await seed("OPEN", { marked: false });
    const withdrawnAsk = await supplementary.enqueueXeroSupplementaryInvoiceOperation(
      { bookingId: BOOKING_ID, bookingModificationId: MODIFICATION_ID, priceDiffCents: 8_000, changeFeeCents: 0 },
      { paymentIntentId: "pi_race_4324_superseded", waitForConfirmedAdditionalPayment: true },
    );
    await prisma.xeroSyncOperation.updateMany({
      where: { id: withdrawnAsk.queueOperationId!, status: "WAITING_PAYMENT" },
      data: { status: "CANCELLED", completedAt: new Date(), lastErrorCode: withdraw.ADDITIONAL_ASK_WITHDRAWN_XERO_ERROR_CODE },
    });
    await expect(dismiss()).resolves.toMatchObject({ kind: "kept-invoice-queued" });

    const reRaise = await supplementary.enqueueXeroSupplementaryInvoiceOperation({
      bookingId: BOOKING_ID,
      bookingModificationId: MODIFICATION_ID,
      priceDiffCents: 8_000,
      changeFeeCents: 0,
    });
    expect(reRaise).toMatchObject({ queueOperationId: null, outcome: "none" });
    // INV-PAY-144: the kept-capture invoice bills and records the $80; nothing else does.
    expect((await supplementaryRows()).filter((row) => row.status !== "CANCELLED")).toEqual([]);
    expect(
      await prisma.xeroSyncOperation.count({
        where: { localModel: "ManualRefundTask", localId: TASK_ID, queueType: "KEPT_LATE_CAPTURE_INVOICE", status: { not: "CANCELLED" } },
      }),
    ).toBe(1);
  });

  it("MUTATION review CONC-1: the repair tool's supplementary invoice for the change ahead of a paid-another-way close on the change's anchor - the close plans after it, so no kept-capture invoice is raised beside it", { timeout: 30_000 }, async () => {
    // The treasurer approved refunding the $80 (task COMPLETED), Stripe gave up
    // on the refund, and the change's own ask was withdrawn: on its own the
    // close would queue the kept-capture invoice as the capture's receipt.
    await seed("COMPLETED", { marked: false });
    const withdrawnAsk = await supplementary.enqueueXeroSupplementaryInvoiceOperation(
      { bookingId: BOOKING_ID, bookingModificationId: MODIFICATION_ID, priceDiffCents: 8_000, changeFeeCents: 0 },
      { paymentIntentId: "pi_race_4324_superseded", waitForConfirmedAdditionalPayment: true },
    );
    await prisma.xeroSyncOperation.updateMany({
      where: { id: withdrawnAsk.queueOperationId!, status: "WAITING_PAYMENT" },
      data: { status: "CANCELLED", completedAt: new Date(), lastErrorCode: withdraw.ADDITIONAL_ASK_WITHDRAWN_XERO_ERROR_CODE },
    });
    await prisma.paymentRecoveryOperation.create({
      data: {
        id: REFUND_OPERATION_ID,
        type: "REFUND_BOOKING_MODIFICATION",
        status: "FAILED",
        bookingId: BOOKING_ID,
        paymentId: PAYMENT_ID,
        paymentIntentId: CHANGE_INTENT,
        amountCents: 8_000,
        allocationPlan: [{ paymentTransactionId: CHANGE_TX_ID, amountCents: 8_000 }],
        idempotencyKey: `late_capture_approval_refund_recovery_${CHANGE_INTENT}`,
        attempts: 5,
        nextRetryAt: null,
      },
    });

    // The repair tool's invoice for the change (naming the capture, as its
    // action can) queues first on the change's anchor; the close starts once it
    // is queued there. Under the lock the close's plan waits on that anchor too;
    // without it the close plans at once and waits only to queue.
    const holder = await holdLock((tx) => supplementary.lockSupplementaryInvoiceAnchor(tx, MODIFICATION_ID));
    let closeOutcome: PromiseSettledResult<Awaited<ReturnType<typeof paidAnotherWay.closeCardRefundPaidAnotherWay>>> | undefined;
    let invoiceOutcome: PromiseSettledResult<unknown> | undefined;
    try {
      const invoice = supplementary
        .enqueueXeroSupplementaryInvoiceOperation(
          { bookingId: BOOKING_ID, bookingModificationId: MODIFICATION_ID, priceDiffCents: 8_000, changeFeeCents: 0 },
          { paymentIntentId: CHANGE_INTENT },
        )
        .then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason: unknown) => ({ status: "rejected" as const, reason }),
        );
      expect(await untilQueuedBehind(holder.pid, 1)).toBe(1);
      const closing = paidAnotherWay
        .closeCardRefundPaidAnotherWay({
          operationId: REFUND_OPERATION_ID,
          amountCents: 8_000,
          paidBack: "full",
          expectedOwedCents: 8_000,
          note: "Bank transfer, ref RACE-4324",
          actingMemberId: OWNER_ID,
        })
        .then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason: unknown) => ({ status: "rejected" as const, reason }),
        );
      expect(await untilQueuedBehind(holder.pid, 2)).toBe(2);
      holder.release();
      await holder.done;
      [closeOutcome, invoiceOutcome] = await Promise.all([closing, invoice]);
    } finally {
      holder.release();
      await holder.done.catch(() => undefined);
    }

    expect(invoiceOutcome?.status).toBe("fulfilled");
    expect(closeOutcome).toMatchObject({ status: "fulfilled", value: { xeroQueued: "refund-note-after-receipt" } });
    const invoices = (await supplementaryRows()).filter((row) => row.status !== "CANCELLED");
    expect(invoices).toHaveLength(1);
    expect((invoices[0]!.requestPayload as { recordPayment?: boolean }).recordPayment).toBe(true);
    // INV-PAY-144 / INV-PAY-139: one recorder - the change's invoice; no kept-capture invoice beside it.
    expect(
      await prisma.xeroSyncOperation.count({
        where: { localModel: "ManualRefundTask", localId: TASK_ID, queueType: "KEPT_LATE_CAPTURE_INVOICE", status: { not: "CANCELLED" } },
      }),
    ).toBe(0);
  });

  /**
   * #4381: the approved $80 refund of the late change capture, every Stripe
   * retry given up (FAILED, no retry left) - the row a treasurer closes as
   * paid another way.
   */
  async function seedDeadApprovalRefund(): Promise<void> {
    await prisma.paymentRecoveryOperation.create({
      data: {
        id: REFUND_OPERATION_ID,
        type: "REFUND_BOOKING_MODIFICATION",
        status: "FAILED",
        bookingId: BOOKING_ID,
        paymentId: PAYMENT_ID,
        paymentIntentId: CHANGE_INTENT,
        amountCents: 8_000,
        allocationPlan: [{ paymentTransactionId: CHANGE_TX_ID, amountCents: 8_000 }],
        idempotencyKey: `late_capture_approval_refund_recovery_${CHANGE_INTENT}`,
        attempts: 5,
        nextRetryAt: null,
      },
    });
  }

  /** The treasurer's close of that refund for the whole $80, through the real door. */
  const closePaidAnotherWay = () =>
    paidAnotherWay.closeCardRefundPaidAnotherWay({
      operationId: REFUND_OPERATION_ID,
      amountCents: 8_000,
      paidBack: "full",
      expectedOwedCents: 8_000,
      note: "Bank transfer, ref RACE-4381",
      actingMemberId: OWNER_ID,
    });

  const liveKeptInvoices = () =>
    prisma.xeroSyncOperation.count({
      where: { localModel: "ManualRefundTask", localId: TASK_ID, queueType: "KEPT_LATE_CAPTURE_INVOICE", status: { not: "CANCELLED" } },
    });

  const refundNotes = () =>
    prisma.xeroSyncOperation.findMany({
      where: { localModel: "Payment", localId: PAYMENT_ID, queueType: "REFUND_CREDIT_NOTE", status: { not: "CANCELLED" } },
      select: { requestPayload: true },
    });

  /** The outbox claims the receipt row and its worker runs, Xero showing `amountDue` dollars due on the primary invoice. */
  async function runReceiptWorker(operationId: string, amountDue: number) {
    const claimed = await claim.claimXeroSyncOperationToRunning(operationId, {
      direction: "OUTBOUND",
      entityType: "PAYMENT",
      operationType: "CREATE",
      localModel: { in: ["PaymentTransaction"] },
    });
    expect(claimed).toBeTruthy();
    const paid: Array<{ amountCents?: number; invoiceId?: string }> = [];
    await worker.recordAdditionalCaptureReceipt(
      { syncOperation: claimed! },
      {
        getAuthenticatedXeroClient: async () =>
          ({
            tenantId: "tenant",
            xero: {
              accountingApi: {
                getInvoice: async () => ({
                  body: { invoices: [{ invoiceID: INVOICE_ID, status: "AUTHORISED", amountDue, payments: [] }] },
                }),
              },
            },
          }) as never,
        callXeroApi: ((call: () => Promise<unknown>) => call()) as never,
        createXeroPaymentForInvoice: async (input) => {
          paid.push(input as { amountCents?: number; invoiceId?: string });
          return "race-4381-xero-payment";
        },
        readStripeCaptureDocumentDate: async () => "2026-06-20",
      },
    );
    return paid;
  }

  it("MUTATION #4381: a paid-another-way close of an $80 change the primary invoice bills records it once - its own receipt on that invoice, the bank note against it, no kept-capture invoice", { timeout: 30_000 }, async () => {
    // The $80 edit was settled against the primary invoice, its card ask
    // captured after the cancel, the treasurer approved refunding it, Stripe
    // gave up, and the treasurer paid it back by bank.
    await seed("COMPLETED");
    await seedDeadApprovalRefund();

    const closed = await closePaidAnotherWay();
    expect(closed).toMatchObject({ xeroQueued: "receipt-then-refund-note" });
    // INV-PAY-144: the capture's own receipt, never the kept-capture invoice beside the invoice that bills the change.
    const [receipt, ...more] = (await receiptRows()).filter((row) => row.status !== "CANCELLED");
    expect(more).toEqual([]);
    expect(receipt).toMatchObject({ status: "PENDING" });
    expect(await liveKeptInvoices()).toBe(0);
    const [record] = await prisma.manualRefundTask.findMany({
      where: { bookingId: BOOKING_ID, kind: "CANCELLED_BOOKING_HAND_BACK" },
      select: { id: true, occurrenceKey: true },
    });
    expect(record?.occurrenceKey).toBe(`card-refund-paid-another-way:${REFUND_OPERATION_ID}:note-after-receipt`);
    // The note waits for the receipt (owner, 8 Oct 2026: "Record receipt, then credit").
    expect(await refundNotes()).toEqual([]);

    // The worker reads "still owed its receipt" again under the anchor - the
    // approved task with its close - and records the $80 on the primary invoice.
    const paid = await runReceiptWorker(receipt!.id, 80);
    expect(paid).toEqual([expect.objectContaining({ amountCents: 8_000 })]);
    expect((await receiptRows()).find((row) => row.id === receipt!.id)).toMatchObject({ status: "SUCCEEDED" });
    // The close's bank-transfer note, queued once the receipt is in Xero, credits the invoice that bills the change.
    expect(await refundNotes()).toEqual([
      {
        requestPayload: expect.objectContaining({
          refundAmountCents: 8_000,
          refundMethod: "internet-banking",
          paidAnotherWayTaskId: record!.id,
          creditsInvoiceId: INVOICE_ID,
        }),
      },
    ]);
    expect(await liveKeptInvoices()).toBe(0);
    // #5273: the receipt's worker records its capture-receipt manifest after the send - one, for its Xero payment
    // (a CONFLICT here: this fixture posts no capture to the journal for it to cover).
    const manifests = await prisma.memberMoneyExportManifest.findMany({
      where: { bookingId: BOOKING_ID, documentRole: "CAPTURE_RECEIPT" },
      select: { providerInvoiceId: true },
    });
    expect(manifests).toEqual([{ providerInvoiceId: "race-4381-xero-payment" }]);
  });

  it("#4381 (owner item 6): a receipt capped at the $50 the primary shows due records $50; the close's bank note is still what was paid back", { timeout: 30_000 }, async () => {
    await seed("COMPLETED");
    await seedDeadApprovalRefund();
    await expect(closePaidAnotherWay()).resolves.toMatchObject({ xeroQueued: "receipt-then-refund-note" });
    const [receipt] = await receiptRows();

    const paid = await runReceiptWorker(receipt!.id, 50);
    expect(paid).toEqual([expect.objectContaining({ amountCents: 5_000 })]);
    // #4383 (INV-PAY-110): the receipt records $50 of the $80, the rest told to an officer.
    await expect(receiptVerdict.readPaidAnotherWayLateCaptureXeroReceipt(CHANGE_INTENT)).resolves.toMatchObject({
      kind: "recorded",
      invoiceId: INVOICE_ID,
      recordedCents: 5_000,
    });
    // INV-PAY-122: the close's note is sized by what the close paid back.
    expect(await refundNotes()).toEqual([
      { requestPayload: expect.objectContaining({ refundAmountCents: 8_000, creditsInvoiceId: INVOICE_ID }) },
    ]);
    // No card refund of the capture, so the refund-note cash leaves nothing out for it.
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { id: true, bookingId: true, refundedAmountCents: true } });
    await expect(eligibleCash.resolveRefundNoteEligibleCash(payment)).resolves.toMatchObject({ lateCaptureExcludedCents: 0 });
    expect(await liveKeptInvoices()).toBe(0);
  });

  it("#4381: a close racing a keep of the same capture on the change's anchor - one receipt, which the later of the two finds", { timeout: 30_000 }, async () => {
    // The approval was reopened, so the refund row is still dead while the task is OPEN again: the keep and the close each queue the receipt.
    await seed("OPEN");
    await seedDeadApprovalRefund();
    const holder = await holdLock((tx) => supplementary.lockSupplementaryInvoiceAnchor(tx, MODIFICATION_ID));
    let keepOutcome: PromiseSettledResult<Awaited<ReturnType<typeof dismiss>>> | undefined;
    let closeOutcome: PromiseSettledResult<Awaited<ReturnType<typeof closePaidAnotherWay>>> | undefined;
    try {
      const keeping = dismiss().then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      );
      expect(await untilQueuedBehind(holder.pid, 1)).toBe(1);
      const closing = closePaidAnotherWay().then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      );
      // The close waits on the task row the keep holds, the keep on the anchor.
      expect(await untilWaiting(2)).toBe(2);
      holder.release();
      await holder.done;
      [keepOutcome, closeOutcome] = await Promise.all([keeping, closing]);
    } finally {
      holder.release();
      await holder.done.catch(() => undefined);
    }
    const live = (await receiptRows()).filter((row) => row.status !== "CANCELLED");
    expect(live).toHaveLength(1);
    expect(keepOutcome).toEqual({ status: "fulfilled", value: { kind: "receipt-queued", queueOperationId: live[0]!.id } });
    expect(closeOutcome).toMatchObject({ status: "fulfilled", value: { xeroQueued: "receipt-then-refund-note" } });
    expect(await liveKeptInvoices()).toBe(0);
  });

  it("#4381: a reopen queued behind a close on the task row - the close commits its receipt, and the worker then reads the reopened task under the anchor and stands down", { timeout: 30_000 }, async () => {
    await seed("COMPLETED");
    await seedDeadApprovalRefund();
    const holder = await holdLock((tx) => supplementary.lockSupplementaryInvoiceAnchor(tx, MODIFICATION_ID));
    let closeOutcome: PromiseSettledResult<Awaited<ReturnType<typeof closePaidAnotherWay>>> | undefined;
    try {
      const closing = closePaidAnotherWay().then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      );
      expect(await untilQueuedBehind(holder.pid, 1)).toBe(1);
      // The reopen's status-fenced claim writes the task row the close holds.
      const reopening = prisma.manualRefundTask
        .updateMany({ where: { id: TASK_ID, status: "COMPLETED" }, data: { status: "OPEN", completedAt: null } })
        .then((result) => result);
      expect(await untilWaiting(2)).toBe(2);
      holder.release();
      await holder.done;
      [closeOutcome] = await Promise.all([closing, reopening]);
    } finally {
      holder.release();
      await holder.done.catch(() => undefined);
    }
    expect(closeOutcome).toMatchObject({ status: "fulfilled", value: { xeroQueued: "receipt-then-refund-note" } });
    const [receipt] = await receiptRows();
    // Reopened, the capture owes no receipt: the worker closes its row unsent, and nothing records the capture twice.
    const paid = await runReceiptWorker(receipt!.id, 80);
    expect(paid).toEqual([]);
    expect((await receiptRows())[0]).toMatchObject({ status: "CANCELLED" });
    expect(await liveKeptInvoices()).toBe(0);
  });

  it("MUTATION #4381: the close puts an undecided FAILED receipt back to run only while it is still FAILED - a worker's claim landing first survives", { timeout: 30_000 }, async () => {
    await seed("COMPLETED");
    await seedDeadApprovalRefund();
    const key = worker.additionalCaptureReceiptKey(CHANGE_INTENT);
    const failed = await prisma.xeroSyncOperation.create({
      data: {
        direction: "OUTBOUND",
        entityType: "PAYMENT",
        operationType: "CREATE",
        localModel: "PaymentTransaction",
        localId: CHANGE_TX_ID,
        queueType: "ADDITIONAL_CAPTURE_RECEIPT",
        status: "FAILED",
        idempotencyKey: key,
        correlationKey: key,
        lastErrorCode: "XERO_UNAVAILABLE",
        requestPayload: {
          queueType: "ADDITIONAL_CAPTURE_RECEIPT",
          bookingId: BOOKING_ID,
          paymentId: PAYMENT_ID,
          paymentTransactionId: CHANGE_TX_ID,
          paymentIntentId: CHANGE_INTENT,
        },
      },
      select: { id: true },
    });
    // The outbox claims the row (uncommitted) while the close plans and queues.
    const holder = await holdLock((tx) =>
      tx.xeroSyncOperation.update({ where: { id: failed.id }, data: { status: "RUNNING", startedAt: new Date() } }),
    );
    let closeOutcome: PromiseSettledResult<Awaited<ReturnType<typeof closePaidAnotherWay>>> | undefined;
    try {
      const closing = closePaidAnotherWay().then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason: unknown) => ({ status: "rejected" as const, reason }),
      );
      // The close read the row FAILED, and its guarded requeue waits on the claim's row lock.
      expect(await untilQueuedBehind(holder.pid, 1)).toBe(1);
      holder.release();
      await holder.done;
      closeOutcome = await closing;
    } finally {
      holder.release();
      await holder.done.catch(() => undefined);
    }
    expect(closeOutcome).toMatchObject({ status: "fulfilled", value: { xeroQueued: "receipt-then-refund-note" } });
    // The claim stands: the requeue lost, so the running worker is never put back to PENDING under it.
    expect(await prisma.xeroSyncOperation.findUnique({ where: { id: failed.id }, select: { status: true } })).toEqual({ status: "RUNNING" });
    expect((await receiptRows()).filter((row) => row.status !== "CANCELLED")).toHaveLength(1);
    expect(await liveKeptInvoices()).toBe(0);
  });

  /**
   * #4381 (owner decision 28 Nov 2026 on #4381, "automate it now";
   * `INV-PAY-144`): another Xero document already records the whole change
   * capture. The close's bank note credits THAT document, for what was paid
   * back, and nothing else records the capture a second time.
   */
  describe("#4381: a close of a capture another Xero document already records", () => {
    const CHANGE_INVOICE_XERO_ID = "race-4381-change-invoice";

    async function carryReleaseAsk(cents: number) {
      await prisma.paymentTransaction.create({ data: {
        paymentId: PAYMENT_ID, kind: "ADDITIONAL", source: "STRIPE", status: "FAILED",
        amountCents: cents, reason: CREDIT_RELEASE_ASK_REASON, createdAt: new Date("2026-06-19T00:00:00Z"),
      } });
      await prisma.paymentTransaction.update({ where: { id: CHANGE_TX_ID }, data: {
        carriedAskCents: cents, createdAt: new Date("2026-06-20T00:00:00Z"),
      } });
    }

    it("M3: a refused receipt on a bank-paid booking does not prevent the close or promise a note", async () => {
      await seed("COMPLETED");
      await seedDeadApprovalRefund();
      await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { source: "INTERNET_BANKING" } });
      await expect(closePaidAnotherWay()).resolves.toMatchObject({ xeroQueued: "nothing" });
      expect((await closeRecord()).occurrenceKey).toBe(`card-refund-paid-another-way:${REFUND_OPERATION_ID}:no-xero-note`);
      expect(await receiptRows()).toEqual([]);
      expect(await refundNotes()).toEqual([]);
      expect(await liveKeptInvoices()).toBe(0);
    });

    it("M3b: a receipt refused because the sweep holds the whole capture leaves a waiting close", async () => {
      await seed("COMPLETED");
      await seedDeadApprovalRefund();
      await carryReleaseAsk(8_000);
      // Lane re-review of #5534: the waiting note follows, so the message never says to record it by hand.
      await expect(closePaidAnotherWay()).resolves.toMatchObject({ xeroQueued: "refund-note-after-credit-release" });
      expect((await closeRecord()).occurrenceKey).toBe(`card-refund-paid-another-way:${REFUND_OPERATION_ID}:note-after-receipt`);
      expect(await receiptRows()).toEqual([]);
      expect(await refundNotes()).toEqual([]);
      expect(await liveKeptInvoices()).toBe(0);
    });

    it("MUTATION #4380 (A1): the close comes first - the sweep then records the capture as it was captured, and the close's bank note follows, each once", { timeout: 30_000 }, async () => {
      await seed("COMPLETED");
      await seedDeadApprovalRefund();
      await carryReleaseAsk(8_000);
      // The close promises the note will follow, and never to record it by hand.
      await expect(closePaidAnotherWay()).resolves.toMatchObject({ xeroQueued: "refund-note-after-credit-release" });
      const record = await closeRecord();
      expect(record.occurrenceKey).toBe(`card-refund-paid-another-way:${REFUND_OPERATION_ID}:note-after-receipt`);
      expect(await refundNotes()).toEqual([]);

      // The real sweep, Xero faked: Xero shows the $80 still owing on the booking's invoice.
      const paid: Array<{ amountCents: number; invoiceId: string }> = [];
      const sweepDeps = {
        readInvoiceBalance: async (invoiceId: string) => ({ invoiceId, status: "AUTHORISED", amountDueCents: 8_000, invoiceNumber: "INV-4380" }),
        captureDate: async () => "2026-06-20",
        createPayment: async (input: { localModel: string; localId: string; invoiceId: string; amountCents: number; role?: string; metadata?: unknown }) => {
          paid.push({ amountCents: input.amountCents, invoiceId: input.invoiceId });
          await prisma.xeroObjectLink.create({ data: {
            localModel: input.localModel, localId: input.localId, xeroObjectType: "PAYMENT",
            xeroObjectId: "race-4380-close-first-payment", role: input.role!, metadata: input.metadata as object,
          } });
          return "race-4380-close-first-payment";
        },
      };
      const { recordCreditReleasePayments } = await import("@/lib/credit-release-xero-payment");
      const now = new Date("2026-07-01T00:00:00.000Z");
      await expect(recordCreditReleasePayments({ deps: sweepDeps as never, now })).resolves.toMatchObject({ recorded: 1, refunded: 0 });
      expect(paid).toEqual([{ amountCents: 8_000, invoiceId: INVOICE_ID }]);
      // The receipt, then the close's bank note against it, for what was paid back.
      expect(await refundNotes()).toEqual([
        {
          requestPayload: expect.objectContaining({
            refundAmountCents: 8_000,
            refundMethod: "internet-banking",
            paidAnotherWayTaskId: record.id,
            creditsInvoiceId: INVOICE_ID,
          }),
        },
      ]);
      expect(await receiptRows()).toEqual([]);
      expect(await liveKeptInvoices()).toBe(0);
      // Run again, and the note step again: no second payment, no second note.
      await expect(recordCreditReleasePayments({ deps: sweepDeps as never, now })).resolves.toMatchObject({ recorded: 0 });
      await receiptNote.queueWaitingPaidAnotherWayNote(CHANGE_INTENT);
      expect(paid).toHaveLength(1);
      expect(await refundNotes()).toHaveLength(1);
    });

    it("MUTATION #4380: a close of a capture the sweep already recorded whole queues its bank note now, against the sweep's invoice, once", { timeout: 30_000 }, async () => {
      await seed("COMPLETED");
      await seedDeadApprovalRefund();
      await carryReleaseAsk(8_000);
      // The sweep recorded the capture while the treasurer had kept it (since reopened and approved).
      const { CREDIT_RELEASE_PAYMENT_ROLE } = await import("@/lib/credit-release-payment-link");
      const [ask] = await prisma.paymentTransaction.findMany({ where: { paymentId: PAYMENT_ID, reason: CREDIT_RELEASE_ASK_REASON }, select: { id: true } });
      await prisma.xeroObjectLink.create({ data: {
        localModel: "PaymentTransaction", localId: ask!.id, xeroObjectType: "PAYMENT", xeroObjectId: "race-4380-sweep-payment",
        role: CREDIT_RELEASE_PAYMENT_ROLE,
        metadata: { invoiceId: INVOICE_ID, amountCents: 8_000, paymentIntentId: CHANGE_INTENT, notesRefunds: true },
      } });

      const closed = await closePaidAnotherWay();
      expect(closed).not.toMatchObject({ xeroQueued: "refund-note-after-credit-release" });
      const record = await closeRecord();
      expect(record.occurrenceKey).not.toContain("note-after-receipt");
      expect(await refundNotes()).toEqual([
        {
          requestPayload: expect.objectContaining({
            refundAmountCents: 8_000,
            refundMethod: "internet-banking",
            paidAnotherWayTaskId: record.id,
            creditsInvoiceId: INVOICE_ID,
          }),
        },
      ]);
      expect(await receiptRows()).toEqual([]);
      expect(await liveKeptInvoices()).toBe(0);
      // The note step run again (the nightly check's) queues no second note.
      await receiptNote.queueWaitingPaidAnotherWayNote(CHANGE_INTENT);
      expect(await refundNotes()).toHaveLength(1);
    });

    it("M7: a kept invoice excludes the $30 of the $80 capture recorded by the sweep", async () => {
      await seed("COMPLETED", { marked: false });
      await seedDeadApprovalRefund();
      await carryReleaseAsk(3_000);
      const withdrawn = await supplementary.enqueueXeroSupplementaryInvoiceOperation(
        { bookingId: BOOKING_ID, bookingModificationId: MODIFICATION_ID, priceDiffCents: 5_000, changeFeeCents: 0 },
        { paymentIntentId: "pi_race_4381_superseded", waitForConfirmedAdditionalPayment: true },
      );
      await prisma.xeroSyncOperation.update({ where: { id: withdrawn.queueOperationId! }, data: {
        status: "CANCELLED", completedAt: new Date(), lastErrorCode: withdraw.ADDITIONAL_ASK_WITHDRAWN_XERO_ERROR_CODE,
      } });
      await expect(closePaidAnotherWay()).resolves.toMatchObject({ xeroQueued: "receipt-then-refund-note" });
      expect(await prisma.xeroSyncOperation.findMany({ where: { localId: TASK_ID, queueType: "KEPT_LATE_CAPTURE_INVOICE" }, select: { requestPayload: true } }))
        .toEqual([{ requestPayload: expect.objectContaining({ capturedCents: 5_000, paymentIntentId: CHANGE_INTENT }) }]);
      expect(await receiptRows()).toEqual([]);
    });

    /** The booking's primary create, its figures saying the cash it recorded at the link covered the change capture too. */
    async function seedPrimaryRecordedCaptureAtLink(): Promise<void> {
      const key = invoiceKey.buildXeroBookingInvoiceCorrelationKey(BOOKING_ID);
      await prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND",
          entityType: "INVOICE",
          operationType: "CREATE",
          localModel: "Payment",
          localId: PAYMENT_ID,
          status: "SUCCEEDED",
          correlationKey: key,
          idempotencyKey: key,
          xeroObjectId: INVOICE_ID,
          requestPayload: {
            primaryInvoiceBilledFee: {
              xeroInvoiceId: INVOICE_ID,
              billedChangeFeeCents: 0,
              billedTotalCents: 38_000,
              recordedChangeFeeCentsAtLink: 0,
              primaryInvoiceCashCents: 38_000,
              paymentIntentIdsRecordedAtLink: [PRIMARY_INTENT, CHANGE_INTENT],
            },
          },
        },
      });
    }

    /** The change's own invoice, sent and paid in Xero, naming no payment intent, billing `billedCents`. */
    async function seedPaidChangeInvoice(billedCents: number): Promise<void> {
      const key = `race-4381-change-invoice-${billedCents}`;
      await prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND",
          entityType: "INVOICE",
          operationType: "CREATE",
          localModel: "BookingModification",
          localId: MODIFICATION_ID,
          queueType: "SUPPLEMENTARY_INVOICE",
          status: "SUCCEEDED",
          correlationKey: key,
          idempotencyKey: key,
          xeroObjectId: CHANGE_INVOICE_XERO_ID,
          requestPayload: {
            queueType: "SUPPLEMENTARY_INVOICE",
            bookingId: BOOKING_ID,
            bookingModificationId: MODIFICATION_ID,
            priceDiffCents: billedCents,
            changeFeeCents: 0,
            recordPayment: true,
          },
        },
      });
    }

    const closeRecord = () =>
      prisma.manualRefundTask.findFirstOrThrow({
        where: { bookingId: BOOKING_ID, kind: "CANCELLED_BOOKING_HAND_BACK" },
        select: { id: true, occurrenceKey: true, completedAt: true },
      });

    /** No second record: no receipt, no kept-capture invoice, the card verdict untouched, and the note step adds no second note. */
    async function expectRecordedOnce(creditsInvoiceId: string): Promise<void> {
      expect((await receiptRows()).filter((row) => row.status !== "CANCELLED")).toEqual([]);
      expect(await liveKeptInvoices()).toBe(0);
      // The bank note never counts as the capture's card note: the card verdict still reads no receipt of the app's.
      await expect(receiptVerdict.readLateCaptureXeroReceipt(CHANGE_INTENT)).resolves.toEqual({ kind: "none" });
      const again = await prisma.$transaction((tx) =>
        refundNote.notePaidAnotherWayCloseOnReceipt({ paymentIntentId: CHANGE_INTENT, receiptInvoiceId: creditsInvoiceId, clubZone: ZONE as never, store: tx }),
      );
      expect(again).toEqual([]);
      expect(await refundNotes()).toHaveLength(1);
    }

    it("MUTATION #4381: the primary invoice recorded the capture when it was linked - the close's note credits the primary invoice for the $80 paid back", { timeout: 30_000 }, async () => {
      await seed("COMPLETED");
      await seedDeadApprovalRefund();
      await seedPrimaryRecordedCaptureAtLink();
      await expect(receiptVerdict.readPaidAnotherWayLateCaptureXeroReceipt(CHANGE_INTENT)).resolves.toEqual({
        kind: "recorded",
        invoiceId: INVOICE_ID,
        recordedCents: 8_000,
        recordedElsewhere: true,
      });

      await expect(closePaidAnotherWay()).resolves.toMatchObject({ xeroQueued: "refund-note" });
      const record = await closeRecord();
      // The `now` key: the note is queued with the close, never left waiting for a receipt that will not come.
      expect(record.occurrenceKey).toBe(`card-refund-paid-another-way:${REFUND_OPERATION_ID}`);
      expect(await refundNotes()).toEqual([
        {
          requestPayload: expect.objectContaining({
            refundAmountCents: 8_000,
            refundMethod: "internet-banking",
            paidAnotherWayTaskId: record.id,
            creditsInvoiceId: INVOICE_ID,
          }),
        },
      ]);
      await expectRecordedOnce(INVOICE_ID);
    });

    /** The capture's own receipt row as its worker left it when it stood down for another writer: SUCCEEDED, nothing sent. */
    async function seedStoodDownReceipt(skipped: string): Promise<string> {
      const key = worker.additionalCaptureReceiptKey(CHANGE_INTENT);
      const row = await prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND",
          entityType: "PAYMENT",
          operationType: "CREATE",
          localModel: "PaymentTransaction",
          localId: CHANGE_TX_ID,
          queueType: "ADDITIONAL_CAPTURE_RECEIPT",
          status: "SUCCEEDED",
          completedAt: new Date(),
          idempotencyKey: key,
          correlationKey: key,
          requestPayload: {
            queueType: "ADDITIONAL_CAPTURE_RECEIPT",
            bookingId: BOOKING_ID,
            paymentId: PAYMENT_ID,
            paymentTransactionId: CHANGE_TX_ID,
            paymentIntentId: CHANGE_INTENT,
          },
          responsePayload: { skipped },
        },
        select: { id: true },
      });
      return row.id;
    }

    it("MUTATION #4381: a close left waiting gets its note from the note step once one invoice records the capture - one $80 note on the primary, however often it is asked", { timeout: 30_000 }, async () => {
      await seed("COMPLETED");
      await seedDeadApprovalRefund();
      // The sweep holds the capture, so the close waits with nothing queued (M3b) - as a close made before #4381 waits.
      await carryReleaseAsk(8_000);
      await expect(closePaidAnotherWay()).resolves.toMatchObject({ xeroQueued: "refund-note-after-credit-release" });
      const record = await closeRecord();
      expect(record.occurrenceKey).toBe(`card-refund-paid-another-way:${REFUND_OPERATION_ID}:note-after-receipt`);
      await expect(receiptNote.queueWaitingPaidAnotherWayNote(CHANGE_INTENT)).resolves.toBe(0);
      expect(await refundNotes()).toEqual([]);

      // The hold is gone and the primary invoice's link records the capture: the nightly retry's note step names it.
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID, reason: CREDIT_RELEASE_ASK_REASON } });
      await prisma.paymentTransaction.update({ where: { id: CHANGE_TX_ID }, data: { carriedAskCents: 0 } });
      await seedPrimaryRecordedCaptureAtLink();
      await expect(receiptNote.queueWaitingPaidAnotherWayNotesForPayment(PAYMENT_ID)).resolves.toBe(1);
      await expect(receiptNote.queueWaitingPaidAnotherWayNote(CHANGE_INTENT)).resolves.toBe(0);
      expect(await refundNotes()).toEqual([
        {
          requestPayload: expect.objectContaining({
            refundAmountCents: 8_000,
            refundMethod: "internet-banking",
            paidAnotherWayTaskId: record.id,
            creditsInvoiceId: INVOICE_ID,
          }),
        },
      ]);
      // No second record of the capture, and the card verdict still reads no receipt of the app's.
      expect(await receiptRows()).toEqual([]);
      expect(await liveKeptInvoices()).toBe(0);
      await expect(receiptVerdict.readLateCaptureXeroReceipt(CHANGE_INTENT)).resolves.toEqual({ kind: "none" });
    });

    it("MUTATION (lane review of #5534): the capture's receipt row stood down for the primary invoice - the close's note credits the primary, and the row is neither a receipt on its way nor re-queued", { timeout: 30_000 }, async () => {
      await seed("COMPLETED");
      await seedDeadApprovalRefund();
      await seedPrimaryRecordedCaptureAtLink();
      const stoodDown = await seedStoodDownReceipt("recorded-by-primary-invoice");

      await expect(closePaidAnotherWay()).resolves.toMatchObject({ xeroQueued: "refund-note" });
      const record = await closeRecord();
      expect(record.occurrenceKey).toBe(`card-refund-paid-another-way:${REFUND_OPERATION_ID}`);
      expect(await refundNotes()).toEqual([
        {
          requestPayload: expect.objectContaining({
            refundAmountCents: 8_000,
            paidAnotherWayTaskId: record.id,
            creditsInvoiceId: INVOICE_ID,
          }),
        },
      ]);
      expect((await receiptRows()).map((row) => ({ id: row.id, status: row.status }))).toEqual([{ id: stoodDown, status: "SUCCEEDED" }]);
      expect(await liveKeptInvoices()).toBe(0);
    });

    it("MUTATION (lane review of #5534): the receipt row stood down for the credit-release sweep - the close waits as a refused enqueue's does, with nothing queued", { timeout: 30_000 }, async () => {
      await seed("COMPLETED");
      await seedDeadApprovalRefund();
      await carryReleaseAsk(8_000);
      const stoodDown = await seedStoodDownReceipt("recorded-by-credit-release-sweep");

      await expect(closePaidAnotherWay()).resolves.toMatchObject({ xeroQueued: "refund-note-after-credit-release" });
      expect((await closeRecord()).occurrenceKey).toBe(`card-refund-paid-another-way:${REFUND_OPERATION_ID}:note-after-receipt`);
      expect(await refundNotes()).toEqual([]);
      expect((await receiptRows()).map((row) => ({ id: row.id, status: row.status }))).toEqual([{ id: stoodDown, status: "SUCCEEDED" }]);
      expect(await liveKeptInvoices()).toBe(0);
    });

    /** Lane re-review of #5534: the repair tool's snapshot of the change capture (`loadKeptChangeCaptureEvidence`), read from the database. */
    async function repairSnapshot() {
      const booking = await prisma.booking.findUniqueOrThrow({
        where: { id: BOOKING_ID },
        select: {
          id: true,
          status: true,
          payment: {
            select: {
              id: true,
              xeroInvoiceId: true,
              transactions: { select: { id: true, kind: true, stripePaymentIntentId: true, bookingModificationId: true, reason: true } },
            },
          },
        },
      });
      const tasks = new Map([[BOOKING_ID, new Map([[CHANGE_INTENT, { id: TASK_ID }]])]]);
      const loaded = await snapshotLoader.loadKeptChangeCaptureEvidence(prisma, [booking], tasks);
      return loaded.get(BOOKING_ID)?.get(CHANGE_INTENT);
    }

    it("MUTATION (lane re-review of #5534): the repair snapshot reads the sweep's hold, a stood-down row and a live kept invoice as the close does", { timeout: 30_000 }, async () => {
      await seed("COMPLETED");
      await seedDeadApprovalRefund();
      await carryReleaseAsk(8_000);
      expect(await repairSnapshot()).toMatchObject({
        changeId: MODIFICATION_ID,
        liveKeptInvoice: false,
        receiptStoodDown: false,
        recordedElsewhere: true,
        creditReleaseSweep: true,
        alreadyRecordedCents: 0,
        primaryInvoiceIdSynced: true,
      });

      // The capture's receipt row stood down for the sweep: not live, and still the sweep's hold.
      const stoodDown = await seedStoodDownReceipt("recorded-by-credit-release-sweep");
      expect(await repairSnapshot()).toMatchObject({
        liveKeptInvoice: false,
        receiptStoodDown: true,
        creditReleaseSweep: true,
        receiptOperations: [expect.objectContaining({ id: stoodDown, status: "SUCCEEDED" })],
      });

      // The hold lifts and the primary recorded the capture at its link: a stood-down row, never the sweep's.
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID, reason: CREDIT_RELEASE_ASK_REASON } });
      await prisma.paymentTransaction.update({ where: { id: CHANGE_TX_ID }, data: { carriedAskCents: 0 } });
      await seedPrimaryRecordedCaptureAtLink();
      expect(await repairSnapshot()).toMatchObject({ receiptStoodDown: true, creditReleaseSweep: false });
    });

    it("MUTATION (lane re-review of #5534): a close's live kept-capture invoice is the snapshot's record - live, and no other writer read", { timeout: 30_000 }, async () => {
      await seed("COMPLETED", { marked: false });
      await seedDeadApprovalRefund();
      await carryReleaseAsk(3_000);
      const withdrawn = await supplementary.enqueueXeroSupplementaryInvoiceOperation(
        { bookingId: BOOKING_ID, bookingModificationId: MODIFICATION_ID, priceDiffCents: 5_000, changeFeeCents: 0 },
        { paymentIntentId: "pi_race_4381_superseded", waitForConfirmedAdditionalPayment: true },
      );
      await prisma.xeroSyncOperation.update({ where: { id: withdrawn.queueOperationId! }, data: {
        status: "CANCELLED", completedAt: new Date(), lastErrorCode: withdraw.ADDITIONAL_ASK_WITHDRAWN_XERO_ERROR_CODE,
      } });
      // Before the close: the route is the kept-capture invoice, net of the sweep's $30.
      expect(await repairSnapshot()).toMatchObject({ route: "kept-invoice", liveKeptInvoice: false, alreadyRecordedCents: 3_000, creditReleaseSweep: false });
      await expect(closePaidAnotherWay()).resolves.toMatchObject({ xeroQueued: "receipt-then-refund-note" });
      expect(await liveKeptInvoices()).toBe(1);
      expect(await repairSnapshot()).toMatchObject({ liveKeptInvoice: true, recordedElsewhere: false, creditReleaseSweep: false, alreadyRecordedCents: 0 });
    });

    it("MUTATION #4381: the change's own paid invoice covers the change without naming the payment - the note credits that invoice", { timeout: 30_000 }, async () => {
      await seed("COMPLETED", { marked: false });
      await seedDeadApprovalRefund();
      await seedPaidChangeInvoice(8_000);

      await expect(closePaidAnotherWay()).resolves.toMatchObject({ xeroQueued: "refund-note" });
      const record = await closeRecord();
      expect(await refundNotes()).toEqual([
        {
          requestPayload: expect.objectContaining({
            refundAmountCents: 8_000,
            paidAnotherWayTaskId: record.id,
            creditsInvoiceId: CHANGE_INVOICE_XERO_ID,
          }),
        },
      ]);
      await expectRecordedOnce(CHANGE_INVOICE_XERO_ID);
    });

    it("MUTATION #4381: that invoice bills less than the capture, so no one document records it for certain - none, nothing queued, the treasurer records it by hand", { timeout: 30_000 }, async () => {
      await seed("COMPLETED", { marked: false });
      await seedDeadApprovalRefund();
      await seedPaidChangeInvoice(5_000);

      await expect(closePaidAnotherWay()).resolves.toMatchObject({ xeroQueued: "nothing" });
      const record = await closeRecord();
      expect(record.occurrenceKey).toBe(`card-refund-paid-another-way:${REFUND_OPERATION_ID}:no-xero-note`);
      expect(await refundNotes()).toEqual([]);
      expect((await receiptRows()).filter((row) => row.status !== "CANCELLED")).toEqual([]);
      expect(await liveKeptInvoices()).toBe(0);
    });
  });

  it("#4382: a retired change invoice is re-queued in the keep's commit, and a rolled-back keep leaves it retired", async () => {
    await seed("OPEN", { marked: false });
    const queued = await supplementary.enqueueXeroSupplementaryInvoiceOperation(
      { bookingId: BOOKING_ID, bookingModificationId: MODIFICATION_ID, priceDiffCents: 8_000, changeFeeCents: 0 },
      { paymentIntentId: CHANGE_INTENT, waitForConfirmedAdditionalPayment: true },
    );
    const operationId = queued.queueOperationId!;
    await prisma.xeroSyncOperation.update({
      where: { id: operationId },
      data: {
        status: "CANCELLED",
        completedAt: new Date("2026-06-20T00:00:00.000Z"),
        lastErrorCode: "STALE_WAITING_PAYMENT",
        lastErrorMessage: "retired by the reaper",
      },
    });

    await expect(
      prisma.$transaction(async (tx) => {
        const claimed = await tx.manualRefundTask.updateMany({
          where: { id: TASK_ID, status: "OPEN" },
          data: { status: "DISMISSED", completedAt: new Date(), note: "kept (rolled back)" },
        });
        expect(claimed.count).toBe(1);
        await keep.planKeptLateCaptureXeroRecord({
          manualRefundTaskId: TASK_ID,
          bookingId: BOOKING_ID,
          paymentIntentId: CHANGE_INTENT,
          clubZone: ZONE as never,
          store: tx,
        });
        throw new Error("roll back the keep");
      }),
    ).rejects.toThrow("roll back the keep");
    await expect(prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: operationId } })).resolves.toMatchObject({
      status: "CANCELLED",
      lastErrorCode: "STALE_WAITING_PAYMENT",
    });
    await expect(prisma.manualRefundTask.findUniqueOrThrow({ where: { id: TASK_ID } })).resolves.toMatchObject({ status: "OPEN" });

    // Finish is not called. The row is PENDING because the revival committed with the keep.
    const plan = await dismiss();
    expect(plan).toEqual({ kind: "change-payment", paymentIntentId: CHANGE_INTENT });
    const revived = await prisma.xeroSyncOperation.findUniqueOrThrow({
      where: { id: operationId },
      select: { status: true, lastErrorCode: true, lastErrorMessage: true, startedAt: true, completedAt: true, updatedAt: true },
    });
    expect(revived).toMatchObject({
      status: "PENDING",
      lastErrorCode: null,
      lastErrorMessage: null,
      startedAt: null,
      completedAt: null,
    });
    expect(await supplementaryRows()).toHaveLength(1);
    expect(await receiptRows()).toEqual([]);
    expect(
      await prisma.xeroSyncOperation.count({
        where: { localModel: "ManualRefundTask", localId: TASK_ID, queueType: "KEPT_LATE_CAPTURE_INVOICE" },
      }),
    ).toBe(0);

    const again = await prisma.$transaction((tx) =>
      keep.planKeptLateCaptureXeroRecord({
        manualRefundTaskId: TASK_ID,
        bookingId: BOOKING_ID,
        paymentIntentId: CHANGE_INTENT,
        clubZone: ZONE as never,
        store: tx,
      }),
    );
    expect(again).toEqual({ kind: "change-payment", paymentIntentId: CHANGE_INTENT });
    const after = await prisma.xeroSyncOperation.findUniqueOrThrow({
      where: { id: operationId },
      select: { status: true, updatedAt: true },
    });
    expect(after).toEqual({ status: "PENDING", updatedAt: revived.updatedAt });
    expect(await supplementaryRows()).toHaveLength(1);
    expect(await receiptRows()).toEqual([]);
  });

  // #4383 (`INV-PAY-110`, `INV-PAY-139`): the primary has room for $50 of
  // the $80 kept, so the receipt records $50 and alerts an officer about the
  // rest. The capture is then refunded in full: its note is for the $50 Xero
  // received, once, however often the refund's note step runs.
  it("MUTATION #4383: a receipt capped at $50 of an $80 capture, then a full refund: exactly one $50 note", { timeout: 30_000 }, async () => {
    await seed("OPEN");
    await dismiss();
    const [row] = await receiptRows();
    const claimed = await claim.claimXeroSyncOperationToRunning(row!.id, {
      direction: "OUTBOUND",
      entityType: "PAYMENT",
      operationType: "CREATE",
      localModel: { in: ["PaymentTransaction"] },
    });
    const paid: Array<{ amountCents?: number }> = [];
    await worker.recordAdditionalCaptureReceipt(
      { syncOperation: claimed! },
      {
        getAuthenticatedXeroClient: async () =>
          ({
            tenantId: "tenant",
            xero: {
              accountingApi: {
                getInvoice: async () => ({
                  body: { invoices: [{ invoiceID: INVOICE_ID, status: "AUTHORISED", amountDue: 50, payments: [] }] },
                }),
              },
            },
          }) as never,
        callXeroApi: ((call: () => Promise<unknown>) => call()) as never,
        createXeroPaymentForInvoice: async (input) => {
          paid.push(input as { amountCents?: number });
          return "race-4383-xero-payment";
        },
        readStripeCaptureDocumentDate: async () => "2026-06-20",
      },
    );
    // The receipt and the officer's alert stand as before: $50 recorded, $30 on no invoice.
    expect(paid).toEqual([expect.objectContaining({ amountCents: 5_000 })]);
    const [recorded] = await prisma.xeroSyncOperation.findMany({
      where: { id: row!.id },
      select: { status: true, responsePayload: true },
    });
    expect(recorded).toMatchObject({ status: "SUCCEEDED", responsePayload: expect.objectContaining({ unrecordedCents: 3_000 }) });

    await prisma.paymentRefund.create({
      data: {
        paymentId: PAYMENT_ID,
        paymentTransactionId: CHANGE_TX_ID,
        stripeRefundId: "re_race_4383_full",
        stripePaymentIntentId: CHANGE_INTENT,
        amountCents: 8_000,
        currency: "nzd",
        status: "succeeded",
        stripeCreatedAt: new Date("2026-06-25T00:00:00.000Z"),
      },
    });
    await prisma.paymentTransaction.update({ where: { id: CHANGE_TX_ID }, data: { refundedAmountCents: 8_000 } });
    await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: 8_000 } });

    await expect(refundNote.noteLateCaptureRefunds({ paymentId: PAYMENT_ID, paymentIntentId: CHANGE_INTENT })).resolves.toBe("queued");
    await expect(refundNote.noteLateCaptureRefunds({ paymentId: PAYMENT_ID, paymentIntentId: CHANGE_INTENT })).resolves.toBe("nothing-owed");
    const notes = await prisma.xeroSyncOperation.findMany({
      where: { localModel: "Payment", localId: PAYMENT_ID, queueType: "REFUND_CREDIT_NOTE", status: { not: "CANCELLED" } },
      select: { requestPayload: true },
    });
    expect(notes).toEqual([
      { requestPayload: expect.objectContaining({ refundAmountCents: 5_000, paymentIntentId: CHANGE_INTENT }) },
    ]);
  });

  /**
   * #5220: the change's own invoice, queued waiting on the capture's intent
   * and then retired by the reaper before the capture landed. `recordPayment:
   * false` is one raised unpaid, so its capture still needs a receipt.
   */
  async function seedRetiredChangeInvoice(options: { priceDiffCents?: number; recordPayment?: boolean } = {}): Promise<string> {
    const queued = await supplementary.enqueueXeroSupplementaryInvoiceOperation(
      { bookingId: BOOKING_ID, bookingModificationId: MODIFICATION_ID, priceDiffCents: options.priceDiffCents ?? 8_000, changeFeeCents: 0 },
      { paymentIntentId: CHANGE_INTENT, waitForConfirmedAdditionalPayment: true, ...(options.recordPayment === false ? { recordPayment: false } : {}) },
    );
    const operationId = queued.queueOperationId!;
    await prisma.xeroSyncOperation.update({
      where: { id: operationId },
      data: {
        status: "CANCELLED",
        completedAt: new Date("2026-06-20T00:00:00.000Z"),
        lastErrorCode: "STALE_WAITING_PAYMENT",
        lastErrorMessage: "retired by the reaper",
      },
    });
    return operationId;
  }

  /** The keep's claim and plan, then a failure before its commit. */
  async function rolledBackKeep(): Promise<void> {
    await expect(
      prisma.$transaction(async (tx) => {
        const claimed = await tx.manualRefundTask.updateMany({
          where: { id: TASK_ID, status: "OPEN" },
          data: { status: "DISMISSED", completedAt: new Date(), note: "kept (rolled back)" },
        });
        expect(claimed.count).toBe(1);
        await keep.planKeptLateCaptureXeroRecord({
          manualRefundTaskId: TASK_ID,
          bookingId: BOOKING_ID,
          paymentIntentId: CHANGE_INTENT,
          clubZone: ZONE as never,
          store: tx,
        });
        throw new Error("roll back the keep");
      }),
    ).rejects.toThrow("roll back the keep");
  }

  const billedCents = () =>
    prisma.$transaction((tx) =>
      keep.keptCaptureBilledCents(tx, { bookingId: BOOKING_ID, paymentIntentId: CHANGE_INTENT, manualRefundTaskId: TASK_ID, amountCents: 8_000 }),
    );

  it("#5220 (d): an unpaid revived invoice's receipt is committed with the keep, and a rolled-back keep writes neither", { timeout: 30_000 }, async () => {
    await seed("OPEN", { marked: false });
    const operationId = await seedRetiredChangeInvoice({ recordPayment: false });
    expect(await billedCents()).toBe(8_000);

    await rolledBackKeep();
    await expect(prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: operationId } })).resolves.toMatchObject({
      status: "CANCELLED",
      lastErrorCode: "STALE_WAITING_PAYMENT",
    });
    expect(await receiptRows()).toEqual([]);

    // Finish is not called: both writes are the keep's own commit.
    const plan = await dismiss();
    const receipts = await receiptRows();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ status: "PENDING", requestPayload: expect.objectContaining({ paymentIntentId: CHANGE_INTENT }) });
    expect(plan).toEqual({ kind: "change-payment", paymentIntentId: CHANGE_INTENT, receiptQueueOperationId: receipts[0]!.id });
    const invoices = await supplementaryRows();
    expect(invoices).toEqual([expect.objectContaining({ id: operationId, status: "PENDING", requestPayload: expect.objectContaining({ recordPayment: false }) })]);
    // INV-PAY-139: the receipt pays the change invoice, its one recorder.
    const now = await recorder.readCaptureRecorder({
      bookingId: BOOKING_ID,
      primaryInvoiceId: INVOICE_ID,
      paymentIntentId: CHANGE_INTENT,
      bookingModificationId: MODIFICATION_ID,
    });
    expect(now).toMatchObject({ kind: "receipt", targets: [expect.objectContaining({ kind: "CHANGE_INVOICE" }), expect.anything()] });
    // #4516: the journal's reading of what already bills the capture is unchanged by the keep's writes.
    expect(await billedCents()).toBe(8_000);

    // A replayed dismissal loses its claim; the repair tool's replay finds the receipt; the release and finish add nothing.
    await expect(dismiss()).resolves.toEqual({ kind: "lost-claim" });
    await expect(repairRecord()).resolves.toEqual({ kind: "receipt-queued", queueOperationId: receipts[0]!.id });
    await expect(release.releaseXeroSupplementaryInvoiceForCapturedPaymentIntent(CHANGE_INTENT)).resolves.toMatchObject({ outcome: "already-released" });
    await keep.finishKeptLateCaptureXeroRecord(plan as never);
    expect(await receiptRows()).toHaveLength(1);
    expect(await supplementaryRows()).toEqual([expect.objectContaining({ id: operationId, status: "PENDING" })]);
  });

  /**
   * #5312: the same keep as (d), through the REAL dismissal door rather than
   * the copy above. Another session holds the change's anchor, so the door is
   * caught waiting there: by then it holds lock(1), the booking row and the
   * Payment row, the order the receipt's enqueue must keep joining. Once the
   * anchor frees, the door revives the invoice and commits its receipt, and
   * no step of it deadlocks or loses its claim.
   */
  it("#5312: a keep through the real dismissal door waits on the anchor under lock(1), the booking row and the Payment row, then commits the revival and its receipt", { timeout: 30_000 }, async () => {
    await seed("OPEN", { marked: false });
    const operationId = await seedRetiredChangeInvoice({ recordPayment: false });

    /**
     * Whether another session can take this row now; NOWAIT fails at once on a held row lock. NO KEY UPDATE
     * conflicts with a held row lock or an uncommitted update, never with a foreign key's KEY SHARE.
     */
    const rowFree = (table: "Booking" | "Payment" | "ManualRefundTask", id: string) =>
      observerClient
        .$transaction((tx) => tx.$queryRawUnsafe(`SELECT id FROM "${table}" WHERE id = $1 FOR NO KEY UPDATE NOWAIT`, id))
        .then(() => true, () => false);

    const holder = await holdLock((tx) => supplementary.lockSupplementaryInvoiceAnchor(tx, MODIFICATION_ID));
    let closing: ReturnType<typeof door.resolveManualRefundTask> | undefined;
    try {
      closing = door.resolveManualRefundTask(
        { taskId: TASK_ID, resolution: "dismissed", note: "kept (#5312 door proof)", actingMemberId: OWNER_ID, recordedNightPrices: null },
        CLUB_FORMAT_TEST,
      );
      expect(await untilQueuedBehind(holder.pid, 1)).toBe(1);
      const [waiter] = await observerClient.$queryRaw<Array<{ pid: number }>>`
        SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND ${holder.pid}::int = ANY(pg_blocking_pids(pid))
      `;
      // lock(1) is the one-bigint advisory key: classid 0, objid 1, objsubid 1.
      const [lockOne] = await observerClient.$queryRaw<Array<{ held: number }>>`
        SELECT COUNT(*)::int AS held FROM pg_locks
        WHERE locktype = 'advisory' AND granted AND pid = ${waiter!.pid}::int AND classid = 0 AND objid = 1 AND objsubid = 1
      `;
      expect(lockOne!.held).toBe(1);
      await expect(rowFree("Booking", BOOKING_ID)).resolves.toBe(false);
      await expect(rowFree("Payment", PAYMENT_ID)).resolves.toBe(false);
      // The claim follows the anchor: its uncommitted OPEN -> DISMISSED update would hold the task row.
      await expect(rowFree("ManualRefundTask", TASK_ID)).resolves.toBe(true);

      holder.release();
      await holder.done;
      await closing;
    } finally {
      holder.release();
      await holder.done.catch(() => undefined);
      await closing?.catch(() => undefined);
    }

    await expect(prisma.manualRefundTask.findUniqueOrThrow({ where: { id: TASK_ID } })).resolves.toMatchObject({ status: "DISMISSED" });
    const receipts = await receiptRows();
    expect(receipts).toEqual([expect.objectContaining({ status: "PENDING", requestPayload: expect.objectContaining({ paymentIntentId: CHANGE_INTENT }) })]);
    // Queued by the keep inside the door, which names the officer; the after-commit step's own enqueue names nobody.
    await expect(prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: receipts[0]!.id } })).resolves.toMatchObject({ createdByMemberId: OWNER_ID });
    expect(await supplementaryRows()).toEqual([
      expect.objectContaining({ id: operationId, status: "PENDING", requestPayload: expect.objectContaining({ recordPayment: false }) }),
    ]);
    // The door's own after-commit step and a repair-tool replay add nothing beside it.
    await expect(repairRecord()).resolves.toEqual({ kind: "receipt-queued", queueOperationId: receipts[0]!.id });
    expect(await receiptRows()).toHaveLength(1);
  });

  /**
   * #5220 (c): the keep's decision racing the webhook's release on one
   * payment, both orders forced on the change's anchor. The decision runs as
   * the repair tool runs it, on a task already DISMISSED: the dismissal's own
   * claim is invisible to a release until it commits, so before then the
   * release answers `awaiting-decision` and never reaches the anchor. The
   * confirm route's two arms (`confirm-modification-payment/route.ts`, already
   * captured and newly confirmed) call this same release, so this race covers
   * them too. Finish then runs, as the keep's own after-commit step would.
   */
  for (const order of ["keep first", "release first"] as const) {
    for (const recordPayment of [false, true]) {
      it(`#5220 (c): keep and release race on the anchor, ${order}, invoice ${recordPayment ? "recording the payment" : "raised unpaid"}: one revival and ${recordPayment ? "no" : "one"} receipt`, { timeout: 30_000 }, async () => {
        await seed("DISMISSED", { marked: false });
        const operationId = await seedRetiredChangeInvoice(recordPayment ? {} : { recordPayment: false });
        const holder = await holdLock((tx) => supplementary.lockSupplementaryInvoiceAnchor(tx, MODIFICATION_ID));
        const settle = <T,>(promise: Promise<T>) =>
          promise.then(
            (value) => ({ status: "fulfilled" as const, value }),
            (reason: unknown) => ({ status: "rejected" as const, reason }),
          );
        let keepOutcome: Awaited<ReturnType<typeof settle<Awaited<ReturnType<typeof repairRecord>>>>> | undefined;
        let releaseOutcome: Awaited<ReturnType<typeof settle<Awaited<ReturnType<typeof release.releaseXeroSupplementaryInvoiceForCapturedPaymentIntent>>>>> | undefined;
        try {
          const startKeep = () => settle(repairRecord());
          const startRelease = () => settle(release.releaseXeroSupplementaryInvoiceForCapturedPaymentIntent(CHANGE_INTENT));
          const first = order === "keep first" ? startKeep() : startRelease();
          expect(await untilQueuedBehind(holder.pid, 1)).toBe(1);
          const second = order === "keep first" ? startRelease() : startKeep();
          expect(await untilQueuedBehind(holder.pid, 2)).toBe(2);
          holder.release();
          await holder.done;
          const [a, b] = await Promise.all([first, second]);
          [keepOutcome, releaseOutcome] = (order === "keep first" ? [a, b] : [b, a]) as [typeof keepOutcome, typeof releaseOutcome];
        } finally {
          holder.release();
          await holder.done.catch(() => undefined);
        }
        expect(keepOutcome?.status).toBe("fulfilled");
        expect(releaseOutcome?.status).toBe("fulfilled");
        const plan = keepOutcome!.status === "fulfilled" ? keepOutcome!.value : null;
        const released = releaseOutcome!.status === "fulfilled" ? releaseOutcome!.value : null;
        // Whoever reached the anchor first revived the row; the other matched nothing.
        expect(released?.outcome).toBe(order === "keep first" ? "already-released" : "requeued");
        // The release reviving first leaves a live unpaid invoice, which the keep's evidence routes to the receipt.
        expect(plan).toMatchObject({ kind: order === "release first" && !recordPayment ? "receipt-queued" : "change-payment" });
        expect(plan).not.toHaveProperty("refusalAlert");
        if (recordPayment) expect(plan).not.toHaveProperty("receiptQueueOperationId");

        await keep.finishKeptLateCaptureXeroRecord(plan!);
        expect(await supplementaryRows()).toEqual([
          expect.objectContaining({ id: operationId, status: "PENDING", requestPayload: expect.objectContaining({ recordPayment }) }),
        ]);
        const receipts = (await receiptRows()).filter((row) => row.status !== "CANCELLED");
        expect(receipts).toHaveLength(recordPayment ? 0 : 1);
        if (!recordPayment) {
          expect(plan).toMatchObject(order === "keep first" ? { receiptQueueOperationId: receipts[0]!.id } : { queueOperationId: receipts[0]!.id });
        }
        await expect(prisma.xeroSyncOperation.count({ where: { lastErrorCode: "STALE_WAITING_PAYMENT_CAPTURED", localId: MODIFICATION_ID } })).resolves.toBe(0);
      });
    }
  }

  for (const order of ["keep first", "release first"] as const) {
    it(`#5220 (c): keep and release race on a revival the capture does not cover, ${order}: one stamp, and only its winner alerts`, { timeout: 30_000 }, async () => {
      await seed("DISMISSED", { marked: false });
      const operationId = await seedRetiredChangeInvoice({ priceDiffCents: 20_000 });
      const holder = await holdLock((tx) => supplementary.lockSupplementaryInvoiceAnchor(tx, MODIFICATION_ID));
      let outcomes: [Awaited<ReturnType<typeof repairRecord>>, Awaited<ReturnType<typeof release.releaseXeroSupplementaryInvoiceForCapturedPaymentIntent>>] | undefined;
      try {
        const keeping = order === "keep first" ? repairRecord() : null;
        if (keeping) expect(await untilQueuedBehind(holder.pid, 1)).toBe(1);
        const releasing = release.releaseXeroSupplementaryInvoiceForCapturedPaymentIntent(CHANGE_INTENT);
        if (!keeping) expect(await untilQueuedBehind(holder.pid, 1)).toBe(1);
        const keepingLast = keeping ?? repairRecord();
        expect(await untilQueuedBehind(holder.pid, 2)).toBe(2);
        holder.release();
        await holder.done;
        outcomes = await Promise.all([keepingLast, releasing]);
      } finally {
        holder.release();
        await holder.done.catch(() => undefined);
      }
      const [plan, released] = outcomes!;
      await expect(prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: operationId } })).resolves.toMatchObject({
        status: "CANCELLED",
        lastErrorCode: "STALE_WAITING_PAYMENT_CAPTURED",
      });
      // The release's "alerted" is its own email; the keep's is the alert its plan carries to finish. Exactly one.
      const keepAlerts = plan.kind === "change-payment" && plan.refusalAlert ? 1 : 0;
      const releaseAlerts = released.outcome === "alerted" ? 1 : 0;
      expect(keepAlerts + releaseAlerts).toBe(1);
      expect(order === "keep first" ? keepAlerts : releaseAlerts).toBe(1);
      expect(await receiptRows()).toEqual([]);
    });
  }

  /** #5220: each reason a capture cannot revive its retired change invoice. */
  const refusals = [
    { reason: "short-of-ask", arrange: () => seedRetiredChangeInvoice({ priceDiffCents: 20_000 }) },
    {
      reason: "invoice-already-linked",
      arrange: async () => {
        const id = await seedRetiredChangeInvoice();
        await prisma.xeroObjectLink.create({
          data: { localModel: "BookingModification", localId: MODIFICATION_ID, xeroObjectType: "INVOICE", xeroObjectId: "race-4324-other-change-invoice", role: "SUPPLEMENTARY_INVOICE", active: true },
        });
        return id;
      },
    },
    {
      reason: "another-invoice-queued",
      arrange: async () => {
        const id = await seedRetiredChangeInvoice();
        const retired = await prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id } });
        await prisma.xeroSyncOperation.create({
          data: {
            direction: retired.direction,
            entityType: retired.entityType,
            operationType: retired.operationType,
            queueType: retired.queueType,
            localModel: retired.localModel,
            localId: retired.localId,
            status: "WAITING_PAYMENT",
            correlationKey: OTHER_ASK_LABEL,
            idempotencyKey: OTHER_ASK_LABEL,
            requestPayload: { ...(retired.requestPayload as Record<string, unknown>), paymentIntentId: "pi_race_4324_other_ask", priceDiffCents: 9_000 },
          },
        });
        return id;
      },
    },
  ] as const;

  for (const { reason, arrange } of refusals) {
    it(`MUTATION #5220: a revival refused (${reason}) is stamped captured in the keep's commit, a rolled-back keep leaves it retired, and only the winning claim alerts`, { timeout: 30_000 }, async () => {
      await seed("OPEN", { marked: false });
      const operationId = await arrange();

      await rolledBackKeep();
      await expect(prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: operationId } })).resolves.toMatchObject({
        status: "CANCELLED",
        lastErrorCode: "STALE_WAITING_PAYMENT",
      });

      // Finish is not called: the stamp is the keep's own commit.
      const plan = await dismiss();
      expect(plan).toEqual({
        kind: "change-payment",
        paymentIntentId: CHANGE_INTENT,
        refusalAlert: {
          operationId,
          localModel: "BookingModification",
          localId: MODIFICATION_ID,
          paymentIntentId: CHANGE_INTENT,
          reason,
          wasRetired: true,
        },
      });
      await expect(prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: operationId } })).resolves.toMatchObject({
        status: "CANCELLED",
        lastErrorCode: "STALE_WAITING_PAYMENT_CAPTURED",
      });
      expect(await receiptRows()).toEqual([]);
      expect(await billedCents()).toBe(8_000);

      // Nobody alerts again: the release reads the stamp as alerted, and the repair tool's replay carries no alert.
      await expect(release.releaseXeroSupplementaryInvoiceForCapturedPaymentIntent(CHANGE_INTENT)).resolves.toMatchObject({ outcome: "already-alerted" });
      await expect(repairRecord()).resolves.toEqual({ kind: "change-payment", paymentIntentId: CHANGE_INTENT });
      await expect(dismiss()).resolves.toEqual({ kind: "lost-claim" });
      await expect(prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: operationId } })).resolves.toMatchObject({
        status: "CANCELLED",
        lastErrorCode: "STALE_WAITING_PAYMENT_CAPTURED",
      });
    });
  }

  it("#5220 (e): a reopen then an approval after the keep's revival withdraws the revived invoice and its receipt", { timeout: 30_000 }, async () => {
    await seed("OPEN", { marked: false });
    const operationId = await seedRetiredChangeInvoice({ recordPayment: false });
    await dismiss();
    expect(await supplementaryRows()).toEqual([expect.objectContaining({ id: operationId, status: "PENDING" })]);
    expect(await receiptRows()).toEqual([expect.objectContaining({ status: "PENDING" })]);

    // Reopen, then approve, as the doors' claims write it: the approval settles inside its own claim.
    await prisma.manualRefundTask.update({ where: { id: TASK_ID }, data: { status: "OPEN", completedAt: null, note: null } });
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.manualRefundTask.updateMany({ where: { id: TASK_ID, status: "OPEN" }, data: { status: "COMPLETED", completedAt: new Date() } });
      expect(claimed.count).toBe(1);
      await kept.settleKeptLateCaptureRecordOnApproval({ manualRefundTaskId: TASK_ID, paymentIntentId: CHANGE_INTENT, store: tx });
    });
    expect(await supplementaryRows()).toEqual([
      expect.objectContaining({ id: operationId, status: "CANCELLED" }),
    ]);
    await expect(prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: operationId } })).resolves.toMatchObject({
      lastErrorCode: "KEPT_LATE_CAPTURE_WITHDRAWN",
    });
    expect(await receiptRows()).toEqual([
      expect.objectContaining({ status: "CANCELLED", lastErrorCode: "KEPT_LATE_CAPTURE_WITHDRAWN" }),
    ]);
    // A webhook replay now finds a refunded capture: nothing is revived again.
    await expect(release.releaseXeroSupplementaryInvoiceForCapturedPaymentIntent(CHANGE_INTENT)).resolves.toMatchObject({ outcome: "left-retired" });
    expect(await supplementaryRows()).toEqual([expect.objectContaining({ id: operationId, status: "CANCELLED" })]);
  });

  it("an approval with the receipt still undecided withdraws it", async () => {
    await seed("OPEN");
    await dismiss();
    await prisma.$transaction(async (tx) => {
      await tx.manualRefundTask.update({ where: { id: TASK_ID }, data: { status: "COMPLETED" } });
      await kept.settleKeptLateCaptureRecordOnApproval({ manualRefundTaskId: TASK_ID, paymentIntentId: CHANGE_INTENT, store: tx });
    });
    expect(await receiptRows()).toEqual([
      expect.objectContaining({ status: "CANCELLED", lastErrorCode: "KEPT_LATE_CAPTURE_WITHDRAWN" }),
    ]);
  });

  /**
   * 4384-R2 (Codex re-review, `INV-PAY-144`): two marked +$80 edits raced a
   * $220 primary invoice built before either, so its $160 gap invoice bills
   * both, anchored on the newer. The primary's link is saved (its figures
   * stored on its create row) and its gap check has not run yet. The kept
   * capture pays for the OLDER edit - the gap's second anchor.
   */
  describe("4384-R2: a kept capture on the gap's second anchor, and the gap check", () => {
    const figures = {
      xeroInvoiceId: INVOICE_ID,
      billedChangeFeeCents: 0,
      billedTotalCents: 22_000,
      recordedChangeFeeCentsAtLink: 0,
      primaryInvoiceCashCents: 22_000,
      worth: { atBuildCents: 22_000, builtTotalCents: 22_000, atLinkCents: 38_000, markedModificationIdsAtBuild: [] },
      paymentIntentIdsRecordedAtLink: [PRIMARY_INTENT],
    };
    let createId = "";
    beforeEach(async () => {
      await seed("OPEN");
      const older = await prisma.bookingModification.findUniqueOrThrow({ where: { id: MODIFICATION_ID }, select: { createdAt: true } });
      await prisma.bookingModification.create({
        data: {
          id: FIRST_ANCHOR_ID,
          bookingId: BOOKING_ID,
          memberId: OWNER_ID,
          modificationType: "GUEST_ADD",
          previousData: {},
          newData: { primaryInvoiceSettlement: { settledAgainstPrimaryInvoice: true } },
          priceDiffCents: 8_000,
          // Newer than the capture's change, so the gap anchors on it first (newest first).
          createdAt: new Date(older.createdAt.getTime() + 60_000),
        },
      });
      const key = invoiceKey.buildXeroBookingInvoiceCorrelationKey(BOOKING_ID);
      const create = await prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND",
          entityType: "INVOICE",
          operationType: "CREATE",
          localModel: "Payment",
          localId: PAYMENT_ID,
          status: "SUCCEEDED",
          correlationKey: key,
          idempotencyKey: key,
          xeroObjectId: INVOICE_ID,
          requestPayload: { primaryInvoiceBilledFee: figures },
        },
      });
      createId = create.id;
    });
    /** A cancelled booking's shortfall is not billed (ALP-1294, `INV-PAY-194`), so the gap check of these races runs on a live one. */
    const bookingIs = (status: "PAID" | "CANCELLED") => prisma.booking.update({ where: { id: BOOKING_ID }, data: { status } });
    const runGapCheck = () => gapCheck.queuePrimaryInvoiceWorthGap({ bookingId: BOOKING_ID, atLink: figures, figuresOperationId: createId });
    const gapRows = () =>
      prisma.xeroSyncOperation.findMany({
        where: { localModel: "BookingModification", localId: FIRST_ANCHOR_ID, queueType: "SUPPLEMENTARY_INVOICE" },
        select: { id: true, status: true, requestPayload: true },
      });
    const keptRows = () =>
      prisma.xeroSyncOperation.findMany({
        where: { localModel: "ManualRefundTask", localId: TASK_ID, queueType: "KEPT_LATE_CAPTURE_INVOICE", status: { not: "CANCELLED" } },
        select: { id: true, requestPayload: true },
      });
    const reviewRows = () =>
      prisma.xeroSyncOperation.findMany({ where: { localModel: "Booking", localId: BOOKING_ID }, select: { id: true } });

    it("MUTATION: the booking was cancelled before the gap check: it bills nothing, and the kept capture has an invoice of its own", async () => {
      expect(await runGapCheck()).toMatchObject({ gapCents: 16_000, queueOperationId: null, reviewOperationId: null });
      expect(await gapRows()).toEqual([]);
      expect(await dismiss()).toMatchObject({ kind: "kept-invoice-queued" });
      expect(await keptRows()).toMatchObject([{ requestPayload: expect.objectContaining({ paymentIntentId: CHANGE_INTENT, capturedCents: 8_000 }) }]);
      expect(await reviewRows()).toEqual([]);
    });

    it("MUTATION: the keep holds the second anchor with its kept invoice undecided - the gap check queues behind it, then is refused, and the treasurer's task names the change", { timeout: 30_000 }, async () => {
      await bookingIs("PAID");
      const holder = await holdLock(async (tx) => {
        await tx.manualRefundTask.updateMany({ where: { id: TASK_ID, status: "OPEN" }, data: { status: "DISMISSED", completedAt: new Date(), note: "kept (race proof)" } });
        const plan = await keep.planKeptLateCaptureXeroRecord({
          manualRefundTaskId: TASK_ID,
          bookingId: BOOKING_ID,
          paymentIntentId: CHANGE_INTENT,
          clubZone: ZONE as never,
          store: tx,
        });
        // No gap invoice yet, and the primary missed the change: billed nowhere.
        expect(plan).toMatchObject({ kind: "kept-invoice-queued" });
      });
      const gap = runGapCheck();
      let queuedBehind = 0;
      try {
        // The gap check bills this change too, so it waits on the change's key.
        queuedBehind = await untilQueuedBehind(holder.pid);
      } finally {
        holder.release();
        await holder.done;
      }
      const result = await gap;
      expect(queuedBehind).toBe(1);

      expect(result).toMatchObject({ gapCents: 16_000, queueOperationId: null });
      expect(result.reviewOperationId).toBeTruthy();
      // One document bills the kept $80 - the kept-capture invoice, for exactly 8000 - and no gap invoice on either anchor.
      const keptInvoices = await keptRows();
      expect(keptInvoices).toHaveLength(1);
      expect(keptInvoices[0]!.requestPayload).toMatchObject({ paymentIntentId: CHANGE_INTENT, capturedCents: 8_000 });
      expect(await gapRows()).toEqual([]);
      expect(await supplementaryRows()).toEqual([]);
      expect(await receiptRows()).toEqual([]);
      const review = await prisma.xeroSyncOperation.findUnique({ where: { id: result.reviewOperationId! }, select: { requestPayload: true } });
      expect(JSON.stringify(review?.requestPayload)).toContain(MODIFICATION_ID);

      // Retries: the gap check replayed (the create's replay) is refused again on one deduplicated task; the keep's repair replay finds its kept invoice.
      const again = await runGapCheck();
      expect(again).toMatchObject({ queueOperationId: null, reviewOperationId: result.reviewOperationId });
      await expect(repairRecord()).resolves.toMatchObject({ kind: "kept-invoice-queued", queueOperationId: keptInvoices[0]!.id });
      expect(await keptRows()).toHaveLength(1);
      expect(await gapRows()).toEqual([]);
      expect(await reviewRows()).toHaveLength(1);
    });

    it("the reverse order: the gap invoice is queued first, so the keep finds it billing the change and records the capture's receipt on it - no kept invoice", { timeout: 30_000 }, async () => {
      await bookingIs("PAID");
      const result = await runGapCheck();
      await bookingIs("CANCELLED");
      expect(result).toMatchObject({ gapCents: 16_000 });
      // The gap invoice bills both racing edits' 160.00, on the first anchor; nothing on the capture's own change.
      const gaps = await gapRows();
      expect(gaps).toHaveLength(1);
      expect(gaps[0]!.requestPayload).toMatchObject({ primaryInvoiceGap: true, priceDiffCents: 16_000, changeFeeCents: 0, bookingModificationId: FIRST_ANCHOR_ID });
      // ALP-1070: the row lists every edit it bills, the anchor first, so a later reader sizes it whole.
      expect(gaps[0]!.requestPayload).toMatchObject({ billedChangeIds: [FIRST_ANCHOR_ID, MODIFICATION_ID] });
      expect(await supplementaryRows()).toEqual([]);

      const plan = await dismiss();
      expect(plan).toMatchObject({ kind: "receipt-queued" });
      expect(await keptRows()).toEqual([]);
      const receipts = await receiptRows();
      expect(receipts).toHaveLength(1);
      expect(receipts[0]!.requestPayload).toMatchObject({ paymentIntentId: CHANGE_INTENT });

      // Retries: the gap check replayed finds its own invoice; the keep's repair replay finds the receipt. Still one of each.
      await expect(runGapCheck()).resolves.toMatchObject({ gapCents: 16_000 });
      await expect(repairRecord()).resolves.toMatchObject({ kind: "receipt-queued", queueOperationId: receipts[0]!.id });
      expect(await gapRows()).toHaveLength(1);
      expect(await receiptRows()).toHaveLength(1);
      expect(await keptRows()).toEqual([]);
    });
  });
});
