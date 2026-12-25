/**
 * Real-PostgreSQL proof that a cancel queued behind a KEPT bank-transfer settle
 * reads the net the cash supports (#4449, `INV-PAY-126`), through the REAL
 * inbound settle (`syncInternetBankingPaymentsForPaidInvoice`), the REAL
 * inbound credit-note sync (`reconcileXeroCreditNote` against a fake Xero,
 * #5289 G) with its allocation write and removal, and the REAL cancel.
 *
 * #5289 C: the allocation write locks and decides the payment the settle finds,
 * one named only by its invoice link included (LINK-ONLY), and a payment's
 * total counts one invoice's allocations, the one the settle decides with.
 *
 * A kept settle records the receipt at the stored figure, which still includes
 * every invoice-correction note applied to the invoice, so each such note must
 * count as refunded by the time anything else reads the payment. Before #4449
 * the settle added only the corrections it could see on top of the stored
 * total, and left the rest to a recount after its commit, which a cancel
 * queued on `lock(1)` overtakes:
 *
 * - case 2: a stored total above what the rows record (a refund-worded note
 *   folded into it) made the settle count no correction at all;
 * - case 1: a correction whose allocation the note sync wrote while the settle
 *   ran was invisible to both: the settle had read the links, and the sync
 *   read the receipt as uncaptured.
 *
 * Now the keep decides the whole refunded total from the links in its own
 * transaction, and the note sync's allocation write takes the Payment row
 * first and decides the total under it, so whichever commits second counts the
 * correction, and a cancel never reads its allocation without its cents.
 *
 * #5251 (owner decision 28 Nov 2026): the note's own status write takes the
 * Payment rows the note is counted on before it writes the status, and
 * decides each total again under them, so a cancel queued behind the settle
 * never reads a note voided while it ran as still counted (VOID cases).
 * #5561: those cases cut the price below the receipt, so the credit is capped at
 * the price and cannot tell the two apart; PRICE UNCAPPED proves it on the credit.
 *
 * Each case seeds the booking, payment, invoice link and edit notes as their
 * writers leave them (the shapes `ib-settle-from-cash.realdb.test.ts`
 * documents), stalls one writer on a row a holder transaction keeps locked,
 * queues the others behind it (`pg_blocking_pids`), then lets them run.
 *
 * #5251: where the settle goes first, its commit frees the correction's change
 * (queued on the Payment row) and a cancel (queued on `lock(1)`) together, and
 * PostgreSQL does not promise which runs next. Those cases
 * (`changeQueuedBehindSettle`) hold for either; CANCEL FIRST proves what
 * becomes of the money, and who is told, when the cancel is the one that wins.
 *
 * Nothing is mocked. Ordinary Vitest runs skip the whole file. It reuses the
 * guarded, disposable loopback PostgreSQL `concurrency-lock-races.realdb.test.ts`
 * provisions (#1881), which imports this file so CI reaches it; it cleans its
 * own uniquely-namespaced `race-4449-` fixtures.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assertSafeKeptSettleRaceDbUrl, keptBankSettleFixture, type NoteIds } from "./support/kept-bank-settle-fixture";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { IB_SETTLEMENT_FIGURE_CHECK_EVENT_REASON, IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON, IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON } from "@/lib/manual-settlement-reversal-event";
import { SUPPLEMENTARY_INVOICE_CREATE_WHERE } from "@/lib/xero-supplementary-invoice-statuses";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const fixture = keptBankSettleFixture("race-4449");
const {
  MEMBER_ID, LODGE_ID, BOOKING_ID, PAYMENT_ID, PRIMARY_ID, INVOICE_ID, OLD_INVOICE_ID, CORRECTION, REFUND, OLD_CORRECTION,
  RISE_MODIFICATION_ID, CHECK_IN, clean, bookInvoicedAndCutTo, queueModificationNote, allocationLink, syncNote, removeAllocation, voidNote,
  noteLinkWhere, settleKept, readCorrectionQueuedOnCancelLocks, correctionCounts, expectCancelCredits, expectHalfPolicyCancelCredits,
  excessMarkers, keptWithCorrection, syncSplitNote, keptWithSplitCorrection, until, untilQueuedBehind, holdLocks, holdReceiptRow,
  parkLaterRepairs, changeQueuedBehindSettle, accountCreditNoteLands, paymentFigures,
} = fixture;

let prisma: PrismaClient;
let bookingCancel: typeof import("@/lib/booking-cancel");

async function noteLinkStatus(ids: NoteIds): Promise<unknown> {
  const link = await prisma.xeroObjectLink.findFirst({ where: noteLinkWhere(ids), select: { metadata: true } });
  return (link?.metadata as Record<string, unknown> | null)?.status;
}

/** Whether the note's allocation link on the invoice is active. */
async function allocationActive(ids: NoteIds, noteCents: number): Promise<boolean | null> {
  const link = allocationLink(ids, noteCents);
  return (
    (await prisma.xeroObjectLink.findFirst({
      where: { localModel: link.localModel, localId: link.localId, xeroObjectType: link.xeroObjectType, xeroObjectId: link.xeroObjectId, role: link.role },
      select: { active: true },
    }))?.active ?? null
  );
}

/**
 * #5289 B: the app's own edit note, created in Xero and allocated to the
 * invoice, completed as `createXeroCreditNoteForModification` completes it: the
 * REAL `completeXeroSyncOperation` on the operation's RUNNING claim, with the
 * note's link and its allocation link. `partial: "allocation-failed"` is a
 * PARTIAL whose allocation failed in Xero (no allocation link);
 * `partial: "allocated"` a PARTIAL carrying the allocation it did make.
 */
async function completeOutboundNote(
  ids: NoteIds,
  noteCents: number,
  options: { partial?: "allocation-failed" | "allocated" } = {},
) {
  const startedAt = new Date("2026-06-30T10:00:00.000Z");
  const operation = await prisma.xeroSyncOperation.findFirstOrThrow({ where: { localModel: "BookingModification", localId: ids.modificationId, entityType: "CREDIT_NOTE" } });
  const xeroSync = await import("@/lib/xero-sync");
  return xeroSync.completeXeroSyncOperation(
    { id: operation.id, startedAt },
    {
      ...(options.partial ? { status: "PARTIAL" as const } : {}),
      responsePayload: { creditNote: { creditNoteID: ids.noteId } },
      xeroObjectType: "CREDIT_NOTE",
      xeroObjectId: ids.noteId,
      xeroObjectNumber: `CN-${ids.noteId}`,
      extraLinks: [
        { localModel: "BookingModification", localId: ids.modificationId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: ids.noteId, xeroObjectNumber: `CN-${ids.noteId}`, role: "MODIFICATION_CREDIT_NOTE" },
        ...(options.partial === "allocation-failed" ? [] : [{ ...allocationLink(ids, noteCents), xeroObjectUrl: null }]),
      ],
    },
  );
}

/** The edit note's outbound operation as its claim leaves it while Xero runs: RUNNING, stamped. */
async function claimOutboundNote(ids: NoteIds): Promise<string> {
  const operation = await prisma.xeroSyncOperation.findFirstOrThrow({ where: { localModel: "BookingModification", localId: ids.modificationId, entityType: "CREDIT_NOTE" } });
  await prisma.xeroSyncOperation.update({ where: { id: operation.id }, data: { status: "RUNNING", startedAt: new Date("2026-06-30T10:00:00.000Z"), completedAt: null } });
  await prisma.xeroObjectLink.deleteMany({ where: { localModel: "BookingModification", localId: ids.modificationId } });
  return operation.id;
}

async function paymentUpdatedAt(): Promise<Date> {
  return (await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { updatedAt: true } })).updatedAt;
}

/**
 * A writer queued as the cancel's paid claim queues: `lock(1)` first, then the
 * Payment row, read as it stands the moment both are granted. A real cancel
 * queued behind the settle's transition refuses instead (its read before the
 * lock found nothing captured: `CANCEL_PAYMENT_JUST_RECORDED_MESSAGE`); one
 * that starts after the settle commits takes these locks and reads the same
 * row, before the recount after the commit (`recountCorrectionsAfterKeptSettle`)
 * can run.
 */
async function readQueuedOnCancelLocks(): Promise<number> {
  return (await readCorrectionQueuedOnCancelLocks()).refundedAmountCents;
}

/** The inbound cron's sweep, ten minutes after every marker was written: the uncounted excesses it emailed. */
async function sweptExcesses(): Promise<Array<number | null | undefined>> {
  return (await sweptAlerts()).map((alert) => alert.uncountedExcessCents);
}
async function sweptAlerts() {
  const send = vi.spyOn(await import("@/lib/email"), "sendAdminBankTransferSettlementFigureAlert").mockResolvedValue("sent");
  try {
    const { retryCashSettlementAlerts } = await import("@/lib/xero-inbound/cash-settlement-alert-retry");
    await prisma.bookingEvent.updateMany({ where: { bookingId: BOOKING_ID }, data: { createdAt: new Date("2026-06-30T12:00:00.000Z") } });
    await retryCashSettlementAlerts(CLUB_FORMAT_TEST);
    await retryCashSettlementAlerts(CLUB_FORMAT_TEST);
    return send.mock.calls.flatMap(([alert]) => (alert.uncountedExcessCents === null ? [] : [alert]));
  } finally {
    send.mockRestore();
  }
}

/** An edit under a 50% policy as it leaves the rows: the price cut by $100 to `priceCents`, $50 of it given back on the payment and its bank-transfer record. */
async function cutKeepingHalf(priceCents: number): Promise<void> {
  const refunded = { refundedAmountCents: 5_000, status: "PARTIALLY_REFUNDED" as const };
  await prisma.booking.update({ where: { id: BOOKING_ID }, data: { finalPriceCents: priceCents, totalPriceCents: priceCents } });
  await prisma.payment.update({ where: { id: PAYMENT_ID }, data: refunded });
  await prisma.paymentTransaction.update({ where: { id: PRIMARY_ID }, data: refunded });
}

/** The one email the sweep sends for the cancel's ask, rendered: the money it asks about, and all the cancel kept to take a policy's money off. */
async function expectCancelEmail({ excess, keptAbove }: { excess: string; keptAbove: string }): Promise<void> {
  const alerts = await sweptAlerts();
  expect(alerts).toHaveLength(1);
  const { adminBankTransferSettlementFigureTemplate } = await import("@/lib/email-templates/admin-bank-transfer-settlement");
  const html = adminBankTransferSettlementFigureTemplate({ ...alerts[0]!, bookingUrl: "https://club.test/booking", reviewUrl: "https://club.test/payments" }, CLUB_FORMAT_TEST);
  expect(html).toContain(`that leaves ${excess} of the amount recorded above what the booking accounts for`);
  expect(html).toContain(`In all, ${keptAbove} was kept above the booking's price`);
  expect(html).toContain(`take off that ${keptAbove} what a policy kept, and any money given back for an earlier alert that was not recorded on the payment before the booking was cancelled: what is left, up to ${excess}, is the most this email can be about`);
  expect(html).not.toContain("It covers only this change");
}

(RUN ? describe : describe.skip)("a cancel queued behind a kept bank-transfer settle reads the net the cash supports, against PostgreSQL (#4449)", () => {
  beforeAll(async () => {
    assertSafeKeptSettleRaceDbUrl(RACE_DB_URL);
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma, bookingCancel } = await fixture.open());
  }, 60_000);

  beforeEach(async () => {
    await clean();
  });

  afterAll(async () => {
    await fixture.removeAll();
  });

  it("CASE 2: $300 less a $50 refund folded into the stored total and a synced $100 correction: a writer queued behind the settle reads $150 of net, never $250, and the cancel credits $150", async () => {
    await bookInvoicedAndCutTo(15_000);
    await queueModificationNote(REFUND, 5_000, { refundMethod: "internet-banking" });
    await syncNote(REFUND, 5_000);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    await syncNote(CORRECTION, 10_000);
    // The refund note counts before any receipt; the rows record none of it.
    expect(await paymentFigures()).toMatchObject({ amountCents: 30_000, refundedAmountCents: 5_000, status: "PARTIALLY_REFUNDED" });

    const receipt = await holdReceiptRow();
    const settling = settleKept([
      { id: REFUND.noteId, cents: 5_000 },
      { id: CORRECTION.noteId, cents: 10_000 },
    ]);
    let reading: Promise<number> | null = null;
    try {
      const [settlePid] = await untilQueuedBehind(receipt.pid);
      reading = readQueuedOnCancelLocks();
      await untilQueuedBehind(settlePid);
      receipt.release();
      expect(await reading).toBe(15_000);
    } finally {
      receipt.release();
      await receipt.done;
      await settling;
      await reading?.catch(() => undefined);
    }

    await expectCancelCredits(15_000);
  }, 60_000);

  it("CASE 1, SETTLE FIRST: the correction's allocation written while the settle holds its locks waits on the Payment row and counts it as it commits, so a writer queued on lock(1) never reads the allocation without its $100", async () => {
    await bookInvoicedAndCutTo(20_000);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    // The settle has read the links without it. Before #4449 the write committed at once, and its recount read the receipt as uncaptured.
    await changeQueuedBehindSettle("allocation write", () => syncNote(CORRECTION, 10_000), { countsAfter: true });
    await expectCancelCredits(20_000);
  }, 60_000);

  it("CASE 1, SYNC FIRST: the note's allocation write holds the Payment row while the settle waits on it, and the keep counts the correction it then reads, before a writer queued on lock(1) reads it", async () => {
    await bookInvoicedAndCutTo(20_000);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    const link = allocationLink(CORRECTION, 10_000);

    // Reserve the allocation row uncommitted, so the sync's own reservation
    // waits on it after the sync has taken the Payment row; rolled back on release.
    const reservation = await holdLocks(
      (tx) =>
        tx.xeroObjectLink.create({
          data: { localModel: link.localModel, localId: link.localId, xeroObjectType: link.xeroObjectType, xeroObjectId: link.xeroObjectId, role: link.role, active: false },
        }),
      { rollback: true },
    );
    let settling: ReturnType<typeof settleKept> | null = null;
    let reading: Promise<number> | null = null;
    const syncing = syncNote(CORRECTION, 10_000);
    try {
      const [syncPid] = await untilQueuedBehind(reservation.pid);
      settling = settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
      const [settlePid] = await untilQueuedBehind(syncPid);
      reading = readQueuedOnCancelLocks();
      await untilQueuedBehind(settlePid);
      reservation.release();
      expect(await reading).toBe(10_000);
    } finally {
      reservation.release();
      await reservation.done;
      await syncing;
      await settling;
      await reading?.catch(() => undefined);
    }

    await expectCancelCredits(20_000);
  }, 60_000);

  it("REMOVAL, SETTLE FIRST: the correction's allocation removed while the settle holds its locks waits on the Payment row and takes its $100 back off as it commits, so a writer queued on lock(1) never reads one without the other", async () => {
    await bookInvoicedAndCutTo(20_000);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    await syncNote(CORRECTION, 10_000);
    // The settle has counted the correction; the newer reading removes its allocation now.
    await changeQueuedBehindSettle("removal", () => removeAllocation(CORRECTION, 10_000), { countsAfter: false });
    expect(await allocationActive(CORRECTION, 10_000)).toBe(false);
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 0, status: "SUCCEEDED" });
  }, 60_000);

  it("REMOVAL FIRST: the removal holds the Payment row while the settle waits on it, and the keep, second, counts no correction, before a writer queued on lock(1) reads it", async () => {
    await bookInvoicedAndCutTo(20_000);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    await syncNote(CORRECTION, 10_000);
    const link = allocationLink(CORRECTION, 10_000);

    // Hold the allocation row, so the removal parks on it after it has taken the Payment row.
    const allocationRow = await holdLocks((tx) =>
      tx.$queryRaw`
        SELECT 1 FROM "XeroObjectLink"
        WHERE "localModel" = ${link.localModel} AND "localId" = ${link.localId} AND "xeroObjectType" = ${link.xeroObjectType}
          AND "xeroObjectId" = ${link.xeroObjectId} AND "role" = ${link.role}
        FOR UPDATE`,
    );
    let settling: ReturnType<typeof settleKept> | null = null;
    let reading: Promise<number> | null = null;
    const removing = removeAllocation(CORRECTION, 10_000);
    try {
      const [removePid] = await untilQueuedBehind(allocationRow.pid);
      settling = settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
      const [settlePid] = await untilQueuedBehind(removePid);
      reading = readQueuedOnCancelLocks();
      await untilQueuedBehind(settlePid);
      allocationRow.release();
      expect(await reading).toBe(0);
      await removing;
      expect(await allocationActive(CORRECTION, 10_000)).toBe(false);
    } finally {
      allocationRow.release();
      await allocationRow.done;
      await removing.catch(() => undefined);
      await settling;
      await reading?.catch(() => undefined);
    }
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 0, status: "SUCCEEDED" });
  }, 60_000);

  it("MUTATION (#5251) VOID DURING THE SETTLE: the note voided in Xero while the settle holds the Payment row writes its status only once it has the row, after the settle, and decides the total under it, so a writer queued on lock(1) never reads the note voided with its $100 still counted", async () => {
    await bookInvoicedAndCutTo(20_000);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    await syncNote(CORRECTION, 10_000);
    // The settle has read the note live and counts it; the treasurer voids it in Xero now. The sync's
    // allocation removal (#5289 A), which could decide the total instead of the status write, stays parked.
    await changeQueuedBehindSettle("status write", () => voidNote(CORRECTION, 10_000), { countsAfter: false });
    expect(await noteLinkStatus(CORRECTION)).toBe("VOIDED");
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 0, status: "SUCCEEDED" });
  }, 60_000);

  it("MUTATION (#5251) VOID BEFORE THE SETTLE: the status write holds the Payment row while the settle waits on it, and the keep, second, reads the note voided and counts no correction, before a writer queued on lock(1) reads it", async () => {
    await bookInvoicedAndCutTo(20_000);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    await syncNote(CORRECTION, 10_000);
    const where = noteLinkWhere(CORRECTION);

    // Hold the note's own link row, so the status write parks on it after it has taken the Payment row.
    const noteRow = await holdLocks((tx) =>
      tx.$queryRaw`
        SELECT 1 FROM "XeroObjectLink"
        WHERE "localModel" = ${where.localModel} AND "localId" = ${where.localId} AND "xeroObjectType" = ${where.xeroObjectType}
          AND "xeroObjectId" = ${where.xeroObjectId} AND "role" = ${where.role}
        FOR UPDATE`,
    );
    let settling: Promise<unknown> | null = null;
    let settled = false;
    let reading: Promise<number> | null = null;
    const voiding = voidNote(CORRECTION, 10_000);
    try {
      const [voidPid] = await untilQueuedBehind(noteRow.pid);
      settling = settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]).finally(() => {
        settled = true;
      });
      const [settlePid] = await untilQueuedBehind(voidPid, { unless: () => settled });
      reading = readQueuedOnCancelLocks();
      if (settlePid) await untilQueuedBehind(settlePid);
      noteRow.release();
      expect(await reading).toBe(0);
      await voiding;
      expect(await noteLinkStatus(CORRECTION)).toBe("VOIDED");
    } finally {
      noteRow.release();
      await noteRow.done;
      await voiding.catch(() => undefined);
      await settling;
      await reading?.catch(() => undefined);
    }
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 0, status: "SUCCEEDED" });
  }, 60_000);

  it("MUTATION (#5561) CANCEL AFTER A VOID, PRICE UNCAPPED: with the booking price at the whole receipt, the real cancel run between the settle's commit and either later repair credits the full $300 once the voided note's status is written, never $200", async () => {
    // The price no longer caps the credit (the VOID cases above cut it to $200, where a net of $200 and one of $300 credit the same).
    await bookInvoicedAndCutTo(30_000);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    await syncNote(CORRECTION, 10_000);
    // The void's allocation removal and the settle's recount after its commit wait until the cancel is done.
    const repairs = await parkLaterRepairs("status write");

    const receipt = await holdReceiptRow();
    const settling = settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
    let voiding: Promise<void> | null = null;
    try {
      const [settlePid] = await untilQueuedBehind(receipt.pid);
      // The settle has read the note live and counts it; the treasurer voids it in Xero now.
      voiding = voidNote(CORRECTION, 10_000);
      await untilQueuedBehind(settlePid, { unless: repairs.changeCommitted });
      receipt.release();
      // A cancel pressed before the settle commits plans for an unpaid booking and is refused under the lock
      // (409, press it again), so the one that pays is this one: both commits in, neither repair run.
      await until(() => repairs.changeCommitted() && repairs.settleCommitted());
      expect(await noteLinkStatus(CORRECTION)).toBe("VOIDED");
      expect(await allocationActive(CORRECTION, 10_000)).toBe(true);
      await expectCancelCredits(30_000);
    } finally {
      repairs.release();
      receipt.release();
      await receipt.done;
      await settling;
      await voiding?.catch(() => undefined);
      repairs.restore();
    }
    // The repairs, running after the cancel, leave its credit as the whole refund.
    expect(await paymentFigures()).toMatchObject({ amountCents: 30_000, refundedAmountCents: 30_000, status: "REFUNDED" });
  }, 60_000);

  it.each([
    ["VOIDED", voidNote],
    ["REMOVED FROM THE INVOICE", removeAllocation],
  ] as const)("CANCEL FIRST, THEN %s: a cancel that takes the locks ahead of a correction's change queued behind the settle credits 200 dollars, as one made before the change does, and once its credit's own note is in Xero the floor's alert tells an officer the recorded refunds are 100 dollars more", async (_label, change) => {
    // At the whole receipt's price, so only the correction holds the credit to $200.
    await bookInvoicedAndCutTo(30_000);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    await syncNote(CORRECTION, 10_000);
    await settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
    // The settle has already asked an officer to check the figure it kept.
    expect(await prisma.bookingEvent.count({ where: { bookingId: BOOKING_ID, reason: IB_SETTLEMENT_FIGURE_CHECK_EVENT_REASON } })).toBe(1);
    await expectCancelCredits(20_000);

    const xeroErrors = vi.spyOn(await import("@/lib/xero-error-alert"), "notifyXeroSyncError").mockResolvedValue(undefined);
    try {
      await change(CORRECTION, 10_000);
      // The cancel recorded the whole receipt refunded, and the change never lowers that. While the credit's
      // own note is still queued for Xero, Xero is behind by design (#5289 D), so nobody is told yet.
      expect(await correctionCounts()).toBe(false);
      expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 30_000, status: "REFUNDED" });
      expect(xeroErrors).not.toHaveBeenCalled();

      await accountCreditNoteLands(20_000);
      expect(xeroErrors).toHaveBeenCalledTimes(1);
      expect(xeroErrors).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: expect.stringMatching(/race-4449-payment.*add up to \$200\.00, less than the refunds the club recorded on it \(\$300\.00\)/) }));
    } finally {
      xeroErrors.mockRestore();
    }
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 30_000, status: "REFUNDED" });
  }, 60_000);

  it.each([
    ["THE INBOUND SYNC", () => Promise.resolve(), () => syncNote(CORRECTION, 10_000)],
    ["THE APP'S OWN COMPLETION", () => claimOutboundNote(CORRECTION), () => completeOutboundNote(CORRECTION, 10_000)],
  ] as const)("CANCEL FIRST, THEN COUNTED BY %s: a cancel that takes the locks ahead of a correction's allocation queued behind the settle credits the 200 dollars the cut price allows, the same as after it, and the settle's own alert covers the figure it kept", async (_label, prepare, write) => {
    await bookInvoicedAndCutTo(20_000);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    await prepare();
    await settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 0, status: "SUCCEEDED" });
    expect(await prisma.bookingEvent.count({ where: { bookingId: BOOKING_ID, reason: IB_SETTLEMENT_FIGURE_CHECK_EVENT_REASON } })).toBe(1);
    await expectCancelCredits(20_000);

    await write();
    expect(await correctionCounts()).toBe(true);
    // With the credit's note in Xero, the $200 credited and the $100 correction are the whole $300 recorded.
    await accountCreditNoteLands(20_000);
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 30_000, status: "REFUNDED" });
  }, 60_000);

  it("MUTATION (#5561) EXCESS ALERT: a correction voided after a kept settle leaves $100 above the booking's $200 price, which the cancel keeps, so the void records one alert and the inbound cron sends it once", async () => {
    await bookInvoicedAndCutTo(20_000);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    await syncNote(CORRECTION, 10_000);
    await settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
    expect(await excessMarkers()).toEqual([]);

    await voidNote(CORRECTION, 10_000);
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 0, status: "SUCCEEDED" });
    // A repeated reading of the void moves nothing, so it records nothing more.
    await voidNote(CORRECTION, 10_000);
    const [marker, ...more] = await excessMarkers();
    expect(more).toEqual([]);
    expect(marker).toMatchObject({
      amountCents: 10_000,
      snapshot: { invoiceId: INVOICE_ID, invoiceNumber: "INV-4449", recordedCents: 30_000, cashCents: null, owedCents: 20_000, uncountedNote: { creditNoteId: CORRECTION.noteId, stoppedCents: 10_000, excessCents: 10_000, withEarlierAlertsCents: null }, alertSentAt: null },
    });

    const email = await import("@/lib/email");
    const send = vi.spyOn(email, "sendAdminBankTransferSettlementFigureAlert").mockResolvedValue("sent");
    try {
      const { retryCashSettlementAlerts } = await import("@/lib/xero-inbound/cash-settlement-alert-retry");
      await prisma.bookingEvent.updateMany({ where: { bookingId: BOOKING_ID }, data: { createdAt: new Date("2026-06-30T12:00:00.000Z") } });
      await retryCashSettlementAlerts(CLUB_FORMAT_TEST);
      await retryCashSettlementAlerts(CLUB_FORMAT_TEST);
      expect(send.mock.calls.filter(([alert]) => alert.uncountedExcessCents !== null)).toEqual([
        [expect.objectContaining({ bookingId: BOOKING_ID, uncountedExcessCents: 10_000, cashCents: null, owedCents: 20_000, owed: null, keptReason: null }), CLUB_FORMAT_TEST],
      ]);
    } finally {
      send.mockRestore();
    }
    // The excess is what a cancel at the $200 price keeps: only the officer can say whether it was ever paid.
    await expectCancelCredits(20_000);
    // The cancel keeps the same cents the void already asked about, so it asks nothing more.
    expect(await excessMarkers()).toHaveLength(1);
  }, 60_000);

  it("EXCESS ALERT, PRICE COVERS IT: a voided correction the booking's price accounts for records no alert, and the cancel credits all of it", async () => {
    await bookInvoicedAndCutTo(30_000);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    await syncNote(CORRECTION, 10_000);
    await settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
    await voidNote(CORRECTION, 10_000);
    expect(await excessMarkers()).toEqual([]);
    await expectCancelCredits(30_000);
  }, 60_000);

  it.each([
    { state: "linked", status: null, resolved: false },
    { state: "queued", status: "PENDING", resolved: false },
    { state: "failed", status: "FAILED", resolved: false },
    { state: "made by hand", status: "FAILED", resolved: true },
  ])("MUTATION (#5561) EXCESS ALERT, RISE BILLED IN XERO ($state): a rise to 30,000c on a supplementary invoice is not on the receipt, so a correction voided after the settle still records its 10,000c", async ({ status, resolved }) => {
    await bookInvoicedAndCutTo(30_000);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    await syncNote(CORRECTION, 10_000);
    await settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
    // The $200 booking raised by $100, as the edit and its supplementary invoice leave it.
    await prisma.bookingModification.create({
      data: { id: RISE_MODIFICATION_ID, bookingId: BOOKING_ID, memberId: MEMBER_ID, modificationType: "BATCH_MODIFY", previousData: {}, newData: {}, priceDiffCents: 10_000, changeFeeCents: 0 },
    });
    if (status === null) {
      await prisma.xeroObjectLink.create({
        data: { localModel: "BookingModification", localId: RISE_MODIFICATION_ID, xeroObjectType: "INVOICE", xeroObjectId: `${RISE_MODIFICATION_ID}-invoice`, role: "SUPPLEMENTARY_INVOICE", active: true },
      });
    } else {
      await prisma.xeroSyncOperation.create({
        data: { ...SUPPLEMENTARY_INVOICE_CREATE_WHERE, localModel: "BookingModification", localId: RISE_MODIFICATION_ID, status, manuallyResolvedAt: resolved ? CHECK_IN : null },
      });
    }
    await voidNote(CORRECTION, 10_000);
    expect(await excessMarkers()).toMatchObject([{ amountCents: 10_000, snapshot: { owedCents: 30_000, hasSupplementaryInvoice: true } }]);
    // The cancel caps at the whole $300 price with nothing off for the supplementary invoice, so it gives back the $100 the
    // alert asked about: an officer who refunded it first must have recorded it on the payment.
    await expectCancelCredits(30_000);
  }, 60_000);

  it.each([
    { state: "live", link: "AUTHORISED", operation: "SUCCEEDED", excess: [9_000] },
    { state: "queued", link: null, operation: "PENDING", excess: [9_000] },
    { state: "voided", link: "VOIDED", operation: "SUCCEEDED", excess: [] },
  ])("MUTATION (ALP-1070) EXCESS ALERT, TWO RISES ON ONE INVOICE ($state): 5,000c and 4,000c billed together on the first edit's supplementary invoice are 9,000c off the receipt, and nothing once it is voided", async ({ link, operation, excess }) => {
    await keptWithCorrection(30_000);
    const secondId = `${RISE_MODIFICATION_ID}-second`;
    for (const [id, priceDiffCents] of [[RISE_MODIFICATION_ID, 5_000], [secondId, 4_000]] as const) {
      await prisma.bookingModification.create({
        data: { id, bookingId: BOOKING_ID, memberId: MEMBER_ID, modificationType: "BATCH_MODIFY", previousData: {}, newData: {}, priceDiffCents, changeFeeCents: 0 },
      });
    }
    // The REAL enqueue, as the primary invoice's gap check calls it for two edits that landed mid-create.
    const { enqueueXeroSupplementaryInvoiceOperation } = await import("@/lib/xero-supplementary-invoice-enqueue");
    const { queueOperationId } = await enqueueXeroSupplementaryInvoiceOperation(
      { bookingId: BOOKING_ID, priceDiffCents: 9_000, changeFeeCents: 0, bookingModificationId: RISE_MODIFICATION_ID },
      { recordPayment: false, primaryInvoiceGap: { coveredCaptures: [], billedChangeIds: [RISE_MODIFICATION_ID, secondId] } },
    );
    const xeroObjectId = link ? `${RISE_MODIFICATION_ID}-gap-invoice` : null;
    await prisma.xeroSyncOperation.update({ where: { id: queueOperationId! }, data: { status: operation as "PENDING" | "SUCCEEDED", xeroObjectId } });
    if (xeroObjectId) {
      await prisma.xeroObjectLink.create({
        data: { localModel: "BookingModification", localId: RISE_MODIFICATION_ID, xeroObjectType: "INVOICE", xeroObjectId, role: "SUPPLEMENTARY_INVOICE", active: true, metadata: { status: link } },
      });
    }
    await voidNote(CORRECTION, 10_000);
    expect((await excessMarkers()).map((marker) => marker.amountCents)).toEqual(excess);
  }, 60_000);

  it("MUTATION (#5561) EXCESS ALERT, RECORDED BEFORE THE CANCEL: the $100 an officer gave back, added to the payment's refunded amount as the alert asks, is not given back again by the cancel, nor alerted again", async () => {
    await keptWithCorrection(30_000);
    await prisma.bookingModification.create({
      data: { id: RISE_MODIFICATION_ID, bookingId: BOOKING_ID, memberId: MEMBER_ID, modificationType: "BATCH_MODIFY", previousData: {}, newData: {}, priceDiffCents: 10_000, changeFeeCents: 0 },
    });
    await prisma.xeroObjectLink.create({
      data: { localModel: "BookingModification", localId: RISE_MODIFICATION_ID, xeroObjectType: "INVOICE", xeroObjectId: `${RISE_MODIFICATION_ID}-invoice`, role: "SUPPLEMENTARY_INVOICE", active: true },
    });
    await voidNote(CORRECTION, 10_000);
    expect(await excessMarkers()).toHaveLength(1);
    // MAINTENANCE.md: on the payment and on its bank-transfer record, together.
    await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: 10_000, status: "PARTIALLY_REFUNDED" } });
    await prisma.paymentTransaction.update({ where: { id: PRIMARY_ID }, data: { refundedAmountCents: 10_000, status: "PARTIALLY_REFUNDED" } });
    expect(await sweptExcesses()).toEqual([]);
    await expectCancelCredits(20_000);
  }, 60_000);

  it("MUTATION (#5561) EXCESS ALERT, RISE AND CUT BOTH VOIDED: with the supplementary invoice cancelled in Xero too, the $300 paid is the $300 price, so nothing is alerted and the cancel credits all of it", async () => {
    await keptWithCorrection(30_000);
    await prisma.bookingModification.create({
      data: { id: RISE_MODIFICATION_ID, bookingId: BOOKING_ID, memberId: MEMBER_ID, modificationType: "BATCH_MODIFY", previousData: {}, newData: {}, priceDiffCents: 10_000, changeFeeCents: 0 },
    });
    await prisma.xeroObjectLink.create({
      data: { localModel: "BookingModification", localId: RISE_MODIFICATION_ID, xeroObjectType: "INVOICE", xeroObjectId: `${RISE_MODIFICATION_ID}-invoice`, role: "SUPPLEMENTARY_INVOICE", active: true, metadata: { status: "VOIDED" } },
    });
    await voidNote(CORRECTION, 10_000);
    expect(await excessMarkers()).toEqual([]);
    await expectCancelCredits(30_000);
  }, 60_000);

  it("EXCESS ALERT, CREDIT APPLIED: applied credit is not on the receipt either, so $300 against a $300 price with $100 of credit alerts $100, and the cancel then gives back all $300", async () => {
    await keptWithCorrection(30_000);
    await prisma.memberCredit.create({ data: { memberId: MEMBER_ID, amountCents: 10_000, type: "ADMIN_ADJUSTMENT", description: "race-4449 credit" } });
    await prisma.memberCredit.create({ data: { memberId: MEMBER_ID, amountCents: -10_000, type: "BOOKING_APPLIED", description: "race-4449 applied", appliedToBookingId: BOOKING_ID } });
    await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { creditAppliedCents: 10_000 } });
    await voidNote(CORRECTION, 10_000);
    expect(await excessMarkers()).toMatchObject([{ amountCents: 10_000, snapshot: { owedCents: 20_000 } }]);
    const result = await bookingCancel.cancelBooking(BOOKING_ID, MEMBER_ID, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card");
    expect(result.status).toBe(200);
    const returned = await prisma.memberCredit.findMany({ where: { memberId: MEMBER_ID, sourceBookingId: BOOKING_ID }, select: { amountCents: true } });
    // $300 of the receipt, and the $100 of applied credit restored beside it.
    expect(returned.map((credit) => credit.amountCents).sort((a, b) => a - b)).toEqual([10_000, 30_000]);
  }, 60_000);

  it("MUTATION (#5561) EXCESS ALERT, CUT AND PUT BACK: an allocation cut to $60 records the $40 it stopped counting, and put back in full before the sweep it closes the marker and emails nobody", async () => {
    await keptWithCorrection(20_000);
    await syncNote(CORRECTION, 6_000, INVOICE_ID, new Date("2026-06-30T12:00:00.000Z"));
    expect(await excessMarkers()).toMatchObject([{ amountCents: 4_000, snapshot: { uncountedNote: { creditNoteId: CORRECTION.noteId, excessCents: 4_000 } } }]);
    // The allocation written last is the one that counts, so the frozen clock moves on a minute for it.
    vi.setSystemTime(new Date("2026-07-01T00:01:00.000Z"));
    try {
      await syncNote(CORRECTION, 10_000, INVOICE_ID, new Date("2026-06-30T13:00:00.000Z"));
    } finally {
      vi.setSystemTime(new Date("2026-07-01T00:00:00.000Z"));
    }
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 10_000 });
    expect(await sweptExcesses()).toEqual([]);
    expect(await excessMarkers()).toEqual([]);
    expect(await prisma.bookingEvent.findMany({ where: { bookingId: BOOKING_ID, reason: IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON }, select: { amountCents: true } })).toEqual([{ amountCents: null }]);
  }, 60_000);

  it("MUTATION (#5561) EXCESS ALERT, CANCELLED BEFORE THE SEND: the cancel keeps the $100, so the sweep still emails it", async () => {
    await keptWithCorrection(20_000);
    await voidNote(CORRECTION, 10_000);
    await expectCancelCredits(20_000);
    expect(await sweptExcesses()).toEqual([10_000]);
  }, 60_000);

  it("MUTATION (#5561) EXCESS ALERT, CANCELLED UNDER A POLICY BEFORE THE SEND: at a $300 price the 50% cancel decided the whole $300 paid, the $100 asked about with it, so nothing is emailed", async () => {
    await keptWithCorrection(30_000);
    await prisma.bookingModification.create({
      data: { id: RISE_MODIFICATION_ID, bookingId: BOOKING_ID, memberId: MEMBER_ID, modificationType: "BATCH_MODIFY", previousData: {}, newData: {}, priceDiffCents: 10_000, changeFeeCents: 0 },
    });
    await prisma.xeroObjectLink.create({
      data: { localModel: "BookingModification", localId: RISE_MODIFICATION_ID, xeroObjectType: "INVOICE", xeroObjectId: `${RISE_MODIFICATION_ID}-invoice`, role: "SUPPLEMENTARY_INVOICE", active: true },
    });
    await voidNote(CORRECTION, 10_000);
    expect(await excessMarkers()).toHaveLength(1);
    await expectHalfPolicyCancelCredits(15_000);
    expect(await excessMarkers()).toEqual([]);
    expect(await sweptExcesses()).toEqual([]);
  }, 60_000);

  it("MUTATION (#5561) EXCESS ALERT, CANCELLED UNDER A POLICY ABOVE THE PRICE: a 50% cancel at $250 keeps $50 the policy never decided, and only that is emailed", async () => {
    await keptWithCorrection(20_000);
    await voidNote(CORRECTION, 10_000);
    await prisma.booking.update({ where: { id: BOOKING_ID }, data: { finalPriceCents: 25_000, totalPriceCents: 25_000 } });
    await expectHalfPolicyCancelCredits(12_500);
    expect(await sweptExcesses()).toEqual([5_000]);
  }, 60_000);

  it.each([
    { state: "voided", stop: () => voidNote(CORRECTION, 10_000), cents: 10_000 },
    { state: "taken off the invoice", stop: () => removeAllocation(CORRECTION, 10_000), cents: 10_000 },
    { state: "cut to 6,000c", stop: () => syncNote(CORRECTION, 6_000, INVOICE_ID, new Date("2026-06-30T12:00:00.000Z")), cents: 4_000 },
  ])("MUTATION (#5561) EXCESS AT THE CANCEL: a correction $state by a release that alerted nothing is recorded by the cancel that keeps its $cents cents, and the sweep emails it once", async ({ stop, cents }) => {
    await keptWithCorrection(20_000);
    await stop();
    // As a release before this alert left it: the total lowered and no marker.
    await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID, reason: IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON } });
    await expectCancelCredits(20_000);
    expect(await excessMarkers()).toMatchObject([{ amountCents: cents, snapshot: { invoiceId: INVOICE_ID, recordedCents: 30_000, owedCents: 0, uncountedNote: { creditNoteId: CORRECTION.noteId, stoppedCents: cents, excessCents: cents, withEarlierAlertsCents: null, keptAboveCents: cents } } }]);
    expect(await sweptExcesses()).toEqual([cents]);
  }, 60_000);

  it("MUTATION (#5561) EXCESS AT THE CANCEL, KEPT BY A POLICY: a correction voided at a price that covers it asks nothing, a later cut to $200 gives back half of its $100, and the cancel asks about the $50 kept, all of it the policy's", async () => {
    await keptWithCorrection(30_000);
    await voidNote(CORRECTION, 10_000);
    expect(await excessMarkers()).toEqual([]);
    await cutKeepingHalf(20_000);
    await expectCancelCredits(20_000);
    expect(await excessMarkers()).toMatchObject([{ amountCents: 5_000, snapshot: { uncountedNote: { creditNoteId: CORRECTION.noteId, stoppedCents: 10_000, excessCents: 5_000, keptAboveCents: 5_000 } } }]);
    // $50 less the $50 a policy kept leaves nothing owed.
    await expectCancelEmail({ excess: "$50.00", keptAbove: "$50.00" });
  }, 60_000);

  it("MUTATION (#5561) EXCESS AT THE CANCEL, BESIDE A POLICY'S MONEY: a correction that took the price to $200 and was voided unreported, then a cut to $100 that gives back half, and the cancel asks about the note's $100 of the $150 it keeps", async () => {
    await keptWithCorrection(20_000);
    await voidNote(CORRECTION, 10_000);
    // As a release before this alert left it: the total lowered and no marker.
    await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID, reason: IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON } });
    await cutKeepingHalf(10_000);
    await expectCancelCredits(10_000);
    expect(await excessMarkers()).toMatchObject([{ amountCents: 10_000, snapshot: { uncountedNote: { creditNoteId: CORRECTION.noteId, stoppedCents: 10_000, excessCents: 10_000, keptAboveCents: 15_000 } } }]);
    // $150 less the $50 a policy kept leaves $100: all the email asks about may be owed.
    await expectCancelEmail({ excess: "$100.00", keptAbove: "$150.00" });
  }, 60_000);

  it("MUTATION (#5561) EXCESS ALERT, PUT BACK WITH A POLICY'S MONEY LEFT: with the note back on the invoice before the send, the $100 an edit's policy kept is not emailed in its place", async () => {
    await keptWithCorrection(20_000);
    await syncNote(CORRECTION, 0, INVOICE_ID, new Date("2026-06-30T12:00:00.000Z"));
    expect(await excessMarkers()).toMatchObject([{ amountCents: 10_000 }]);
    // A cut to $100 inside the policy's no-refund window: the club keeps that $100.
    await prisma.booking.update({ where: { id: BOOKING_ID }, data: { finalPriceCents: 10_000, totalPriceCents: 10_000 } });
    vi.setSystemTime(new Date("2026-07-01T00:01:00.000Z"));
    try {
      await syncNote(CORRECTION, 10_000, INVOICE_ID, new Date("2026-06-30T13:00:00.000Z"));
    } finally {
      vi.setSystemTime(new Date("2026-07-01T00:00:00.000Z"));
    }
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 10_000 });
    expect(await sweptExcesses()).toEqual([]);
    expect(await excessMarkers()).toEqual([]);
  }, 60_000);

  it.each([
    { change: "its $50 taken off the other booking's invoice", stop: () => syncSplitNote([{ invoiceId: INVOICE_ID, cents: 10_000 }], new Date("2026-06-30T12:00:00.000Z")), cents: 5_000 },
    { change: "voided whole", stop: () => voidNote(CORRECTION, 15_000), cents: 15_000 },
  ])("MUTATION (#5561) EXCESS ALERT, SPLIT OVER TWO BOOKINGS' INVOICES: a 15,000c correction with 5,000c of it on another booking's invoice, $change, is emailed about for all $cents cents it stopped counting here", async ({ stop, cents }) => {
    await keptWithSplitCorrection();
    await stop();
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 15_000 - cents });
    expect(await excessMarkers()).toMatchObject([{ amountCents: cents, snapshot: { uncountedNote: { creditNoteId: CORRECTION.noteId, excessCents: cents } } }]);
    expect(await sweptExcesses()).toEqual([cents]);
  }, 60_000);

  it("MUTATION (#5561) EXCESS AT THE CANCEL, STILL COUNTED: a correction still on the invoice leaves nothing above the price, so the cancel records nothing", async () => {
    await keptWithCorrection(20_000);
    await expectCancelCredits(20_000);
    expect(await excessMarkers()).toEqual([]);
  }, 60_000);

  it("MUTATION (#5561) EXCESS AT THE CANCEL, NOT THE NOTE'S: money above the price that no correction explains is not asked about, and never more than the note took off is", async () => {
    await keptWithCorrection(20_000);
    // The price stands $150 below the receipt net: $50 of it was above the price before the note went.
    await prisma.booking.update({ where: { id: BOOKING_ID }, data: { finalPriceCents: 15_000, totalPriceCents: 15_000 } });
    await voidNote(CORRECTION, 10_000);
    await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID, reason: IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON } });
    await expectCancelCredits(15_000);
    expect(await excessMarkers()).toMatchObject([{ amountCents: 10_000 }]);
  }, 60_000);

  it("EXCESS ALERT, ALREADY CANCELLED: a correction voided after a real cancel moves nothing, for the cancel recorded the total on the receipt, and the bank-transfer floor's alert is the one that reports it", async () => {
    await bookInvoicedAndCutTo(20_000);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    await syncNote(CORRECTION, 10_000);
    await settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
    // A policy that refunds nothing queues no refund note, which would otherwise hold the floor's alert until it lands.
    await prisma.cancellationPolicy.updateMany({ where: { lodgeId: LODGE_ID }, data: { refundPercentage: 0 } });
    try {
      await expectCancelCredits(0);
    } finally {
      await prisma.cancellationPolicy.updateMany({ where: { lodgeId: LODGE_ID }, data: { refundPercentage: 100 } });
    }
    const xeroErrors = vi.spyOn(await import("@/lib/xero-error-alert"), "notifyXeroSyncError").mockResolvedValue(undefined);
    try {
      await voidNote(CORRECTION, 10_000);
      expect(xeroErrors).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: expect.stringContaining(PAYMENT_ID) }));
    } finally {
      xeroErrors.mockRestore();
    }
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 10_000 });
    expect(await excessMarkers()).toEqual([]);
  }, 60_000);

  it("EXCESS ALERT, NEVER PAID: a correction voided while the bank transfer is still owed records no alert, for no money was recorded", async () => {
    await bookInvoicedAndCutTo(20_000);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    await syncNote(CORRECTION, 10_000);
    // An older fold of the correction on the unpaid transfer, as releases before #3979 left it.
    await prisma.payment.update({ where: { id: PAYMENT_ID }, data: { refundedAmountCents: 10_000, status: "PARTIALLY_REFUNDED" } });
    await voidNote(CORRECTION, 10_000);
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 0, status: "PENDING" });
    expect(await excessMarkers()).toEqual([]);
  }, 60_000);

  it("A CORRECTION SYNCED BEFORE THE SETTLE: the keep counts it in its own transaction, so a writer queued on lock(1) reads $200 of net and the cancel credits $200", async () => {
    await bookInvoicedAndCutTo(20_000);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    // Synced before the transfer: against an uncaptured receipt it counts nothing.
    await syncNote(CORRECTION, 10_000);
    expect(await paymentFigures()).toMatchObject({ amountCents: 30_000, refundedAmountCents: 0, status: "PENDING" });

    const receipt = await holdReceiptRow();
    const settling = settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
    let reading: Promise<number> | null = null;
    try {
      const [settlePid] = await untilQueuedBehind(receipt.pid);
      reading = readQueuedOnCancelLocks();
      await untilQueuedBehind(settlePid);
      receipt.release();
      expect(await reading).toBe(10_000);
    } finally {
      receipt.release();
      await receipt.done;
      await settling;
      await reading?.catch(() => undefined);
    }

    await expectCancelCredits(20_000);
  }, 60_000);
  // #5289 C: the allocation write locks and decides the payment the settle finds, one named only by its invoice link included.
  it("LINK-ONLY, SETTLE FIRST: a payment with no invoice id stamped, found by its invoice link: the correction's allocation waits on the settle's Payment row and counts it as it commits, so a writer queued on lock(1) never reads the allocation without its $100", async () => {
    await bookInvoicedAndCutTo(20_000, { stamped: false });
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    // Before #5289 the write found no payment by the invoice id and took no lock, so this never queued.
    await changeQueuedBehindSettle("allocation write", () => syncNote(CORRECTION, 10_000), { countsAfter: true });
    await expectCancelCredits(20_000);
  }, 60_000);

  it("LINK-ONLY, SYNC FIRST: the allocation write holds the link-only payment's Payment row while the settle waits on it, and the keep counts the correction before a writer queued on lock(1) reads it", async () => {
    await bookInvoicedAndCutTo(20_000, { stamped: false });
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    const link = allocationLink(CORRECTION, 10_000);

    const reservation = await holdLocks(
      (tx) =>
        tx.xeroObjectLink.create({
          data: { localModel: link.localModel, localId: link.localId, xeroObjectType: link.xeroObjectType, xeroObjectId: link.xeroObjectId, role: link.role, active: false },
        }),
      { rollback: true },
    );
    let settling: ReturnType<typeof settleKept> | null = null;
    let reading: Promise<number> | null = null;
    const syncing = syncNote(CORRECTION, 10_000);
    try {
      const [syncPid] = await untilQueuedBehind(reservation.pid);
      settling = settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
      const [settlePid] = await untilQueuedBehind(syncPid);
      reading = readQueuedOnCancelLocks();
      await untilQueuedBehind(settlePid);
      reservation.release();
      expect(await reading).toBe(10_000);
    } finally {
      reservation.release();
      await reservation.done;
      await syncing.catch(() => undefined);
      await settling;
      await reading?.catch(() => undefined);
    }

    await expectCancelCredits(20_000);
  }, 60_000);

  it("ONE INVOICE PER PAYMENT: a payment linked to an older invoice besides its own counts only its own invoice's correction, the one the settle decides with, whichever note syncs after the settle", async () => {
    await bookInvoicedAndCutTo(15_000);
    await prisma.xeroObjectLink.create({
      data: { localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "INVOICE", xeroObjectId: OLD_INVOICE_ID, role: "PRIMARY_INVOICE", active: true },
    });
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    await queueModificationNote(OLD_CORRECTION, 5_000, { noteWording: "invoice-correction" }, OLD_INVOICE_ID);
    await syncNote(CORRECTION, 10_000);
    await syncNote(OLD_CORRECTION, 5_000, OLD_INVOICE_ID);

    await settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 10_000 });
    // The older invoice's note syncs again: its allocation write and recount add nothing on top.
    await syncNote(OLD_CORRECTION, 5_000, OLD_INVOICE_ID);
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 10_000, status: "PARTIALLY_REFUNDED" });
    await syncNote(CORRECTION, 10_000);
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 10_000, status: "PARTIALLY_REFUNDED" });
  }, 60_000);
  // #5289 B: the app's own allocation of an edit's note takes the Payment row first and decides the whole total.
  it("OUTBOUND, SETTLE FIRST: the app's own completion of the correction's allocation waits on the settle's Payment row and counts it as it commits, so a writer queued on lock(1) never reads the allocation without its $100", async () => {
    await bookInvoicedAndCutTo(20_000);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    await claimOutboundNote(CORRECTION);
    // Before #5289 the completion took no Payment row and committed at once.
    await changeQueuedBehindSettle("completion", () => completeOutboundNote(CORRECTION, 10_000), { countsAfter: true });
    await expectCancelCredits(20_000);
  }, 60_000);

  it("OUTBOUND FIRST: the completion holds the Payment row while it waits on its operation row, the settle queues behind it, and the keep counts the allocation before a writer queued on lock(1) reads it", async () => {
    await bookInvoicedAndCutTo(20_000);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    const operationId = await claimOutboundNote(CORRECTION);

    // Hold the operation row, so the completion parks on its claim after it has taken the Payment row.
    const operationRow = await holdLocks((tx) => tx.$queryRaw`SELECT id FROM "XeroSyncOperation" WHERE id = ${operationId} FOR UPDATE`);
    let settling: ReturnType<typeof settleKept> | null = null;
    let reading: Promise<number> | null = null;
    const completing = completeOutboundNote(CORRECTION, 10_000);
    try {
      const [completionPid] = await untilQueuedBehind(operationRow.pid);
      settling = settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
      const [settlePid] = await untilQueuedBehind(completionPid);
      reading = readQueuedOnCancelLocks();
      await untilQueuedBehind(settlePid);
      operationRow.release();
      expect(await reading).toBe(10_000);
    } finally {
      operationRow.release();
      await operationRow.done;
      await completing.catch(() => undefined);
      await settling;
      await reading?.catch(() => undefined);
    }

    await expectCancelCredits(20_000);
  }, 60_000);

  it("OUTBOUND, AFTER THE SETTLE: the completion decides the whole total and moves updatedAt; a PARTIAL one with no allocation link, and one refused on a lost claim, decide nothing", async () => {
    await bookInvoicedAndCutTo(20_000);
    await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
    await claimOutboundNote(CORRECTION);
    await settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 0, status: "SUCCEEDED" });

    // The allocation failed in Xero: no allocation link, so nothing to decide.
    const before = await paymentUpdatedAt();
    await completeOutboundNote(CORRECTION, 10_000, { partial: "allocation-failed" });
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 0 });
    expect((await paymentUpdatedAt()).getTime()).toBe(before.getTime());

    // A part-success whose claim was lost (an officer queued a Retry) is refused and writes no link: nothing decided.
    await claimOutboundNote(CORRECTION);
    await prisma.xeroSyncOperation.updateMany({ where: { localId: CORRECTION.modificationId }, data: { status: "PENDING", startedAt: null } });
    await completeOutboundNote(CORRECTION, 10_000, { partial: "allocated" });
    expect(await allocationActive(CORRECTION, 10_000)).toBe(null);
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 0 });
    expect((await paymentUpdatedAt()).getTime()).toBe(before.getTime());

    await claimOutboundNote(CORRECTION);

    await completeOutboundNote(CORRECTION, 10_000);
    expect(await paymentFigures()).toMatchObject({ refundedAmountCents: 10_000, status: "PARTIALLY_REFUNDED" });
    expect((await paymentUpdatedAt()).getTime()).toBeGreaterThan(before.getTime());
    await expectCancelCredits(20_000);
  }, 60_000);
});
