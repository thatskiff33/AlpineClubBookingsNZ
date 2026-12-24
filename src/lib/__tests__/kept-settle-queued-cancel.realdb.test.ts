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
import type { Invoice } from "xero-node";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";
import { syncFakeXeroCreditNote } from "./support/fake-xero-credit-note-sync";

import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { realElapsedMs } from "@/lib/__tests__/helpers/clock";
import { IB_SETTLEMENT_FIGURE_CHECK_EVENT_REASON, IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON, IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON } from "@/lib/manual-settlement-reversal-event";
import { SUPPLEMENTARY_INVOICE_CREATE_WHERE } from "@/lib/xero-supplementary-invoice-statuses";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const MEMBER_ID = "race-4449-member";
const LODGE_ID = "race-4449-lodge";
const BOOKING_ID = "race-4449-booking";
const PAYMENT_ID = "race-4449-payment";
const PRIMARY_ID = "race-4449-primary";
const GUEST_ID = "race-4449-guest";
const INVOICE_ID = "race-4449-invoice";
// #5289 C: an older invoice the payment is still linked to, besides its own.
const OLD_INVOICE_ID = "race-4449-old-invoice";
// The edit's invoice correction, and an older edit's note worded as a refund.
const CORRECTION = { noteId: "race-4449-correction", modificationId: "race-4449-modification" };
const REFUND = { noteId: "race-4449-refund", modificationId: "race-4449-modification-refund" };
// #5289 C: a correction allocated to the older invoice.
const OLD_CORRECTION = { noteId: "race-4449-old-correction", modificationId: "race-4449-modification-old" };
// The Xero note of the account credit a cancel gives back.
const ACCOUNT_NOTE_ID = "race-4449-account-note";
// #5561: a later price rise, billed on its own supplementary invoice.
const RISE_MODIFICATION_ID = "race-4449-modification-rise";
// #5561: another booking, on whose invoice part of a split correction sits.
const OTHER_BOOKING_ID = "race-4449-other-booking";
const OTHER_PAYMENT_ID = "race-4449-other-payment";
const OTHER_INVOICE_ID = "race-4449-other-invoice";
const CHECK_IN = new Date("2027-09-01T00:00:00.000Z");
const CHECK_OUT = new Date("2027-09-02T00:00:00.000Z");

type NoteIds = { noteId: string; modificationId: string };

/** Standalone fail-closed copy: importing this file must not register another suite. */
export function assertSafeKeptSettleQueuedCancelRaceDbUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Kept-settle queued-cancel proofs need a valid CONCURRENCY_RACE_DATABASE_URL.");
  }
  const port = Number.parseInt(parsed.port, 10);
  if (!Number.isFinite(port) || port === 5432 || port < 55442) {
    throw new Error(
      `Refusing to run kept-settle queued-cancel proofs against port ${parsed.port || "(none)"}: use a throwaway PostgreSQL on 55442+ (never 5432).`,
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) {
    throw new Error("Kept-settle queued-cancel proof DB must be loopback-only.");
  }
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!databaseName.includes("concurrency_race_1881")) {
    throw new Error("Kept-settle queued-cancel proof DB name must contain 'concurrency_race_1881'.");
  }
}

let prisma: PrismaClient;
let paidEffects: typeof import("@/lib/xero-inbound/invoice-paid-effects");
let bookingCancel: typeof import("@/lib/booking-cancel");
let amounts: typeof import("@/lib/xero-inbound/amounts");

async function clean(): Promise<void> {
  const modificationIds = [CORRECTION.modificationId, REFUND.modificationId, OLD_CORRECTION.modificationId, RISE_MODIFICATION_ID];
  await releaseBookingJournalForTeardown(prisma, [BOOKING_ID]);
  await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.xeroObjectLink.deleteMany({
    where: {
      OR: [
        { localId: { in: [PAYMENT_ID, BOOKING_ID, ...modificationIds] } },
        { xeroObjectId: { in: [INVOICE_ID, OLD_INVOICE_ID, CORRECTION.noteId, REFUND.noteId, OLD_CORRECTION.noteId, ACCOUNT_NOTE_ID] } },
      ],
    },
  });
  await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [PAYMENT_ID, BOOKING_ID, ...modificationIds] } } });
  await prisma.auditLog.deleteMany({
    where: {
      OR: [
        { entityId: { in: [BOOKING_ID, PAYMENT_ID] } },
        { targetId: BOOKING_ID },
        ...[CORRECTION.noteId, REFUND.noteId, OLD_CORRECTION.noteId, ACCOUNT_NOTE_ID].map((noteId) => ({ metadata: { path: ["creditNoteId"], equals: noteId } })),
      ],
    },
  });
  await prisma.memberCredit.deleteMany({ where: { memberId: MEMBER_ID } });
  await prisma.manualRefundTask.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.bedAllocation.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.bookingModification.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID } });
  await prisma.payment.deleteMany({ where: { id: PAYMENT_ID } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId: OTHER_BOOKING_ID } });
  await prisma.payment.deleteMany({ where: { id: OTHER_PAYMENT_ID } });
  await prisma.booking.deleteMany({ where: { id: { in: [BOOKING_ID, OTHER_BOOKING_ID] } } });
}

/**
 * A held Internet Banking booking at $300 as `booking-create.ts` writes it, its
 * invoice linked as the invoice job links it, and its price then cut to `priceCents`.
 * #5289 C: `stamped: false` leaves the invoice id unstamped on the payment and its
 * receipt, so only the link names the payment, as the settle can still find it.
 */
async function bookInvoicedAndCutTo(priceCents: number, options: { stamped?: boolean } = {}): Promise<void> {
  const invoice = options.stamped === false ? { xeroInvoiceId: null, xeroInvoiceNumber: null } : { xeroInvoiceId: INVOICE_ID, xeroInvoiceNumber: "INV-4449" };
  await prisma.booking.create({
    data: {
      id: BOOKING_ID,
      memberId: MEMBER_ID,
      lodgeId: LODGE_ID,
      checkIn: CHECK_IN,
      checkOut: CHECK_OUT,
      status: "CONFIRMED",
      totalPriceCents: priceCents,
      finalPriceCents: priceCents,
    },
  });
  await prisma.bookingGuest.create({
    data: {
      id: GUEST_ID,
      bookingId: BOOKING_ID,
      firstName: "Queued",
      lastName: "Cancel",
      ageTier: "ADULT",
      isMember: true,
      stayStart: CHECK_IN,
      stayEnd: CHECK_OUT,
      priceCents,
      nights: { create: [{ stayDate: CHECK_IN, priceCents, priceSource: "SOLD" }] },
    },
  });
  await prisma.payment.create({
    data: {
      id: PAYMENT_ID,
      bookingId: BOOKING_ID,
      amountCents: 30_000,
      source: "INTERNET_BANKING",
      status: "PENDING",
      reference: "BOOKING-RACE4449",
      internetBankingHoldSlots: true,
      ...invoice,
      transactions: {
        create: {
          id: PRIMARY_ID,
          kind: "PRIMARY",
          source: "INTERNET_BANKING",
          amountCents: 30_000,
          status: "PENDING",
          reference: "BOOKING-RACE4449",
          reason: "internet_banking_booking_payment",
          ...invoice,
        },
      },
    },
  });
  await prisma.xeroObjectLink.create({
    data: { localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "INVOICE", xeroObjectId: INVOICE_ID, role: "PRIMARY_INVOICE", active: true },
  });
}

/** An edit's modification note, in the rows its builder leaves: the outbound operation and the note's link to the edit. */
async function queueModificationNote(ids: NoteIds, noteCents: number, wording: Record<string, unknown>, invoiceId = INVOICE_ID): Promise<void> {
  await prisma.bookingModification.create({
    data: {
      id: ids.modificationId,
      bookingId: BOOKING_ID,
      memberId: MEMBER_ID,
      modificationType: "BATCH_MODIFY",
      previousData: {},
      newData: {},
      priceDiffCents: -noteCents,
      changeFeeCents: 0,
    },
  });
  await prisma.xeroSyncOperation.create({
    data: {
      direction: "OUTBOUND",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "BookingModification",
      localId: ids.modificationId,
      idempotencyKey: `race-4449-mod-credit-note-${ids.noteId}`,
      correlationKey: `race-4449-mod-credit-note-${ids.noteId}`,
      status: "SUCCEEDED",
      xeroObjectType: "CREDIT_NOTE",
      xeroObjectId: ids.noteId,
      requestPayload: { invoiceId, refundAmountCents: noteCents, ...wording },
    },
  });
  await prisma.xeroObjectLink.create({
    data: { localModel: "BookingModification", localId: ids.modificationId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: ids.noteId, role: "MODIFICATION_CREDIT_NOTE", active: true },
  });
}

/** The allocation link the sync writes for the note on the edit (`buildSyntheticAllocationLinkId`). */
function allocationLink(ids: NoteIds, noteCents: number) {
  return {
    localModel: "BookingModification",
    localId: ids.modificationId,
    xeroObjectType: "ALLOCATION",
    xeroObjectId: amounts.buildSyntheticAllocationLinkId(ids.noteId, INVOICE_ID, noteCents),
    role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
    metadata: { creditNoteId: ids.noteId, invoiceId: INVOICE_ID, amountCents: noteCents },
  };
}

/**
 * The REAL inbound credit-note sync (`reconcileXeroCreditNote`, #5289 G) of the
 * AUTHORISED note, fully allocated to `invoiceId`, against a fake Xero (no
 * provider call): the note's own link, its allocation through the allocation
 * write, then the current note's contribution and the refunded-total recount.
 */
async function syncNote(ids: NoteIds, noteCents: number, invoiceId = INVOICE_ID, updatedDateUTC = new Date("2026-06-30T11:00:00.000Z")): Promise<void> {
  await syncFakeXeroCreditNote({
    creditNoteID: ids.noteId,
    creditNoteNumber: `CN-${ids.noteId}`,
    status: "AUTHORISED",
    total: noteCents / 100,
    appliedAmount: noteCents / 100,
    remainingCredit: 0,
    updatedDateUTC,
    allocations: [{ invoice: { invoiceID: invoiceId }, amount: noteCents / 100 }],
    payments: [],
  });
}

/**
 * The REAL inbound credit-note sync (#5289 G) of a newer reading of the
 * AUTHORISED note that no longer lists the invoice: its removal
 * (`retireUnlistedCreditNoteAllocations`) turns the allocation off under the
 * payment's Payment row (#4449 verify).
 */
async function removeAllocation(ids: NoteIds, noteCents: number): Promise<void> {
  await syncFakeXeroCreditNote({
    creditNoteID: ids.noteId,
    creditNoteNumber: `CN-${ids.noteId}`,
    status: "AUTHORISED",
    total: noteCents / 100,
    appliedAmount: 0,
    remainingCredit: noteCents / 100,
    updatedDateUTC: new Date("2026-06-30T12:00:00.000Z"),
    allocations: [],
    payments: [],
  });
}

/**
 * #5251: the REAL inbound credit-note sync of a newer reading that voids the
 * note in Xero. It writes the note's own status first, then removes the
 * allocation (#5289 A).
 */
async function voidNote(ids: NoteIds, noteCents: number): Promise<void> {
  await syncFakeXeroCreditNote({
    creditNoteID: ids.noteId,
    creditNoteNumber: `CN-${ids.noteId}`,
    status: "VOIDED",
    total: noteCents / 100,
    appliedAmount: 0,
    remainingCredit: 0,
    updatedDateUTC: new Date("2026-06-30T12:00:00.000Z"),
    allocations: [],
    payments: [],
  });
}

/** The note's own `MODIFICATION_CREDIT_NOTE` link on its edit, as committed. */
function noteLinkWhere(ids: NoteIds) {
  return { localModel: "BookingModification", localId: ids.modificationId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: ids.noteId, role: "MODIFICATION_CREDIT_NOTE" };
}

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
 * Xero reports the invoice PAID with an unquantifiable amount paid, so the cash
 * is incomplete and the settle keeps the stored $300, captured at that figure.
 */
function settleKept(appliedNotes: Array<{ id: string; cents: number }>) {
  const invoice = {
    invoiceID: INVOICE_ID,
    invoiceNumber: "INV-4449",
    status: "PAID",
    amountPaid: "degraded",
    total: 300,
    payments: [{ paymentID: "race-4449-xpay", amount: 0, status: "AUTHORISED" }],
    creditNotes: appliedNotes.map((note) => ({ creditNoteID: note.id, appliedAmount: note.cents / 100 })),
  } as unknown as Invoice;
  return paidEffects.syncInternetBankingPaymentsForPaidInvoice(invoice, [PAYMENT_ID], CLUB_FORMAT_TEST);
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

/** As `readQueuedOnCancelLocks`, with whether the correction counts as committed when the total was read. */
function readCorrectionQueuedOnCancelLocks(): Promise<{ correctionCounts: boolean; refundedAmountCents: number }> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      const [{ refundedAmountCents }] = await tx.$queryRaw<Array<{ refundedAmountCents: number }>>`
        SELECT "refundedAmountCents" FROM "Payment" WHERE id = ${PAYMENT_ID} FOR NO KEY UPDATE
      `;
      return { correctionCounts: await correctionCounts(tx), refundedAmountCents };
    },
    { maxWait: 10_000, timeout: 60_000 },
  );
}

/** Whether the committed links count the $100 correction as refunded: its allocation is on, and its note is not voided. */
async function correctionCounts(db: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0] = prisma): Promise<boolean> {
  const allocation = allocationLink(CORRECTION, 10_000);
  const allocated = await db.xeroObjectLink.count({
    where: { localId: allocation.localId, xeroObjectType: allocation.xeroObjectType, xeroObjectId: allocation.xeroObjectId, role: allocation.role, active: true },
  });
  const note = await db.xeroObjectLink.findFirst({ where: { ...noteLinkWhere(CORRECTION), active: true }, select: { metadata: true } });
  return allocated === 1 && note !== null && (note.metadata as Record<string, unknown> | null)?.status !== "VOIDED";
}

/** The REAL cancel once every writer has finished: everything back, so its credit is the payment's net. */
async function expectCancelCredits(cents: number): Promise<void> {
  expect(await cancelCredits()).toBe(cents);
}
/** The real cancel where the club's policy gives half back, whatever the notice. */
async function expectHalfPolicyCancelCredits(cents: number): Promise<void> {
  const cancellation = await import("@/lib/cancellation");
  const policy = vi.spyOn(cancellation, "loadCancellationPolicy").mockResolvedValue([{ daysBeforeStay: 0, refundPercentage: 50, creditRefundPercentage: 50 }]);
  try {
    await expectCancelCredits(cents);
  } finally {
    policy.mockRestore();
  }
}
async function cancelCredits(): Promise<number> {
  const result = await bookingCancel.cancelBooking(BOOKING_ID, MEMBER_ID, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card");
  expect(result.status).toBe(200);
  const credits = await prisma.memberCredit.findMany({
    where: { memberId: MEMBER_ID, sourceBookingId: BOOKING_ID, type: "CANCELLATION_REFUND" },
    select: { amountCents: true },
  });
  return credits.reduce((sum, credit) => sum + credit.amountCents, 0);
}

/** The markers a voided or removed note's uncounted excess left (#5561), oldest first; the settle's own are not among them. */
async function excessMarkers() {
  return prisma.bookingEvent.findMany({
    where: { bookingId: BOOKING_ID, reason: IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON },
    orderBy: { createdAt: "asc" },
    select: { amountCents: true, snapshot: true },
  });
}

/** $300 recorded on a kept settle, a $100 correction on the invoice counted refunded, and the price now `priceCents`. */
async function keptWithCorrection(priceCents: number): Promise<void> {
  await bookInvoicedAndCutTo(priceCents);
  await queueModificationNote(CORRECTION, 10_000, { noteWording: "invoice-correction" });
  await syncNote(CORRECTION, 10_000);
  await settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
}

/** The REAL inbound credit-note sync of the AUTHORISED correction as Xero lists it: what it takes off each invoice. */
async function syncSplitNote(allocations: Array<{ invoiceId: string; cents: number }>, updatedDateUTC: Date): Promise<void> {
  const appliedCents = allocations.reduce((sum, { cents }) => sum + cents, 0);
  await syncFakeXeroCreditNote({
    creditNoteID: CORRECTION.noteId,
    creditNoteNumber: `CN-${CORRECTION.noteId}`,
    status: "AUTHORISED",
    total: 150,
    appliedAmount: appliedCents / 100,
    remainingCredit: (15_000 - appliedCents) / 100,
    updatedDateUTC,
    allocations: allocations.map(({ invoiceId, cents }) => ({ invoice: { invoiceID: invoiceId }, amount: cents / 100 })),
    payments: [],
  });
}

/** $300 recorded on a kept settle at a $150 price, its $150 correction split: $100 on this booking's invoice, $50 on another booking's. All $150 counts refunded here (#5466). */
async function keptWithSplitCorrection(): Promise<void> {
  await prisma.booking.create({
    data: {
      id: OTHER_BOOKING_ID, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: new Date("2027-10-01T00:00:00.000Z"), checkOut: new Date("2027-10-02T00:00:00.000Z"),
      status: "CONFIRMED", totalPriceCents: 10_000, finalPriceCents: 10_000,
      payment: { create: { id: OTHER_PAYMENT_ID, amountCents: 10_000, source: "INTERNET_BANKING", status: "PENDING", reference: "BOOKING-RACE4449B", xeroInvoiceId: OTHER_INVOICE_ID } },
    },
  });
  await bookInvoicedAndCutTo(15_000);
  await queueModificationNote(CORRECTION, 15_000, { noteWording: "invoice-correction" });
  await syncSplitNote([{ invoiceId: INVOICE_ID, cents: 10_000 }, { invoiceId: OTHER_INVOICE_ID, cents: 5_000 }], new Date("2026-06-30T11:00:00.000Z"));
  await settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
  expect(await paymentFigures()).toMatchObject({ amountCents: 30_000, refundedAmountCents: 15_000 });
  expect(await excessMarkers()).toEqual([]);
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

/** Wait until `done` holds, polled on the real clock. */
async function until(done: () => boolean): Promise<void> {
  const startedAt = process.hrtime.bigint();
  while (!done()) {
    if (realElapsedMs(startedAt) >= 20_000) throw new Error("Waited 20 seconds for a step that never came");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The backend ids queued behind `blockerPid` (`pg_blocking_pids`), polled on the real clock. */
async function untilQueuedBehind(
  blockerPid: number,
  options: { count?: number; unless?: () => boolean } = {},
): Promise<number[]> {
  const count = options.count ?? 1;
  const startedAt = process.hrtime.bigint();
  while (realElapsedMs(startedAt) < 20_000) {
    if (options.unless?.()) return [];
    const rows = await prisma.$queryRaw<Array<{ pid: number }>>`
      SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND ${blockerPid}::int = ANY(pg_blocking_pids(pid))
    `;
    if (rows.length >= count) return rows.map((row) => row.pid);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Fewer than ${count} backends queued behind ${blockerPid}`);
}

/**
 * A transaction that runs `hold` and then keeps its locks until released.
 * `rollback` undoes what `hold` wrote, so a reserved row disappears again.
 */
async function holdLocks(hold: (tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0]) => Promise<unknown>, options: { rollback?: boolean } = {}) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let pid = 0;
  const holder = prisma
    .$transaction(
      async (tx) => {
        pid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
        await hold(tx);
        await released;
        if (options.rollback) throw new Error("race-4449 holder rolled back");
      },
      { maxWait: 10_000, timeout: 60_000 },
    )
    .catch((error: unknown) => {
      if (!(options.rollback && error instanceof Error && error.message === "race-4449 holder rolled back")) throw error;
    });
  const startedAt = process.hrtime.bigint();
  while (pid === 0 && realElapsedMs(startedAt) < 10_000) await new Promise((resolve) => setTimeout(resolve, 10));
  return { pid, release, done: holder };
}

/** Hold the receipt row, so the settle stops at its receipt write with its locks and the Payment row taken. */
function holdReceiptRow() {
  return holdLocks((tx) => tx.$queryRaw`SELECT id FROM "PaymentTransaction" WHERE id = ${PRIMARY_ID} FOR UPDATE`);
}

/**
 * Park what decides the refunded total again after a change's own commit, and
 * would hide a change that did not decide it: the settle's recount after its
 * commit, and the rest of the note's sync after its `change`. `reached` says
 * both commits are in. The app's own completion has no such rest.
 */
async function parkLaterRepairs(change: "status write" | "allocation write" | "removal" | "completion") {
  const recount = await import("@/lib/xero-inbound/kept-settle-correction-recount");
  const retire = await import("@/lib/xero-inbound/retire-unlisted-credit-note-allocations");
  const repairs = await import("@/lib/xero-inbound/credit-note-repairs");
  const { afterKeptSettleCommits } = recount;
  const { writeCurrentCreditNoteAllocations, retireUnlistedCreditNoteAllocations } = retire;
  const { repairRefundedPaymentBusinessState } = repairs;
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const parked = { settle: false, change: false };
  const park =
    <Args extends unknown[], Result>(who: keyof typeof parked, run: (...args: Args) => Promise<Result>) =>
    async (...args: Args): Promise<Result> => {
      parked[who] = true;
      await released;
      return run(...args);
    };
  const spies: Array<{ mockRestore: () => unknown }> = [vi.spyOn(recount, "afterKeptSettleCommits").mockImplementation(park("settle", afterKeptSettleCommits))];
  if (change === "status write") spies.push(vi.spyOn(retire, "writeCurrentCreditNoteAllocations").mockImplementation(park("change", writeCurrentCreditNoteAllocations)));
  if (change === "allocation write") spies.push(vi.spyOn(retire, "retireUnlistedCreditNoteAllocations").mockImplementation(park("change", retireUnlistedCreditNoteAllocations)));
  if (change === "removal") spies.push(vi.spyOn(repairs, "repairRefundedPaymentBusinessState").mockImplementation(park("change", repairRefundedPaymentBusinessState)));
  return {
    changeCommitted: () => parked.change,
    settleCommitted: () => parked.settle,
    release,
    restore: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

/**
 * The settle holds `lock(1)` and the Payment row while the correction's
 * `write` queues on the row and a cancel's locks queue on `lock(1)`; then all
 * run. The settle's commit frees both at once, and PostgreSQL does not promise
 * which goes next, so neither does this: whichever does, the reader finds the
 * total and the links that decide it in agreement, because the write commits
 * its links and the total together under the row. Reverted, the write takes no
 * row: its links commit while the settle runs, and the reader finds a total
 * that disagrees with them.
 *
 * - The write first: the reader has the total it decided.
 * - The reader first: it has the settle's total, and links that agree with it.
 *   The cancel is then one made before the correction changed, and the CANCEL
 *   FIRST cases show what it credits and what tells an officer.
 */
async function changeQueuedBehindSettle(
  change: Parameters<typeof parkLaterRepairs>[0],
  write: () => Promise<unknown>,
  { countsAfter }: { countsAfter: boolean },
): Promise<void> {
  const repairs = await parkLaterRepairs(change);
  const receipt = await holdReceiptRow();
  const settling = settleKept([{ id: CORRECTION.noteId, cents: 10_000 }]);
  let writing: Promise<unknown> | null = null;
  let reading: ReturnType<typeof readCorrectionQueuedOnCancelLocks> | null = null;
  try {
    // The settle has read the links, and holds its locks until the receipt row is free.
    const [settlePid] = await untilQueuedBehind(receipt.pid);
    let finished = false;
    writing = write().finally(() => {
      finished = true;
    });
    const committed = () => finished || repairs.changeCommitted();
    await untilQueuedBehind(settlePid, { unless: committed });
    // Soft, so a reverted fix also shows the reader's money below.
    expect.soft(await correctionCounts(), "the correction's change waits for the settle").toBe(!countsAfter);
    reading = readCorrectionQueuedOnCancelLocks();
    await untilQueuedBehind(settlePid, { count: committed() ? 1 : 2 });
    receipt.release();
    const read = await reading;
    expect.soft(read.refundedAmountCents, `read with the correction ${read.correctionCounts ? "counting" : "not counting"}`).toBe(read.correctionCounts ? 10_000 : 0);
    // Both commits in, neither repair run: the write itself decided the total.
    await until(() => committed() && repairs.settleCommitted());
    expect(await correctionCounts()).toBe(countsAfter);
    expect(await paymentFigures()).toMatchObject(countsAfter ? { refundedAmountCents: 10_000, status: "PARTIALLY_REFUNDED" } : { refundedAmountCents: 0, status: "SUCCEEDED" });
  } finally {
    repairs.release();
    receipt.release();
    await receipt.done;
    await settling;
    await writing?.catch(() => undefined);
    await reading?.catch(() => undefined);
    repairs.restore();
  }
}

/** The Xero note of a cancel's account credit: created and recorded by the app, then read back by the inbound sync. */
async function accountCreditNoteLands(cents: number): Promise<void> {
  const operation = await prisma.xeroSyncOperation.findFirstOrThrow({ where: { localModel: "Payment", localId: PAYMENT_ID, queueType: "ACCOUNT_CREDIT_NOTE" } });
  const startedAt = new Date("2026-06-30T13:00:00.000Z");
  await prisma.xeroSyncOperation.update({ where: { id: operation.id }, data: { status: "RUNNING", startedAt } });
  const xeroSync = await import("@/lib/xero-sync");
  const note = { xeroObjectType: "CREDIT_NOTE", xeroObjectId: ACCOUNT_NOTE_ID, xeroObjectNumber: `CN-${ACCOUNT_NOTE_ID}` };
  await xeroSync.completeXeroSyncOperation(
    { id: operation.id, startedAt },
    { responsePayload: { creditNote: { creditNoteID: ACCOUNT_NOTE_ID } }, ...note, extraLinks: [{ localModel: "Payment", localId: PAYMENT_ID, ...note, role: "ACCOUNT_CREDIT_NOTE" }] },
  );
  await syncFakeXeroCreditNote({
    creditNoteID: ACCOUNT_NOTE_ID,
    creditNoteNumber: note.xeroObjectNumber,
    status: "AUTHORISED",
    total: cents / 100,
    appliedAmount: 0,
    remainingCredit: cents / 100,
    updatedDateUTC: new Date("2026-06-30T13:00:00.000Z"),
    allocations: [],
    payments: [],
  });
}

async function paymentFigures() {
  return prisma.payment.findUniqueOrThrow({
    where: { id: PAYMENT_ID },
    select: { amountCents: true, refundedAmountCents: true, status: true },
  });
}

(RUN ? describe : describe.skip)("a cancel queued behind a kept bank-transfer settle reads the net the cash supports, against PostgreSQL (#4449)", () => {
  beforeAll(async () => {
    assertSafeKeptSettleQueuedCancelRaceDbUrl(RACE_DB_URL);
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    paidEffects = await import("@/lib/xero-inbound/invoice-paid-effects");
    bookingCancel = await import("@/lib/booking-cancel");
    amounts = await import("@/lib/xero-inbound/amounts");

    await clean();
    await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE_ID } });
    await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
    await prisma.member.deleteMany({ where: { id: MEMBER_ID } });
    await prisma.member.create({
      data: { id: MEMBER_ID, email: `${MEMBER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Queued", lastName: "Cancel", ageTier: "ADULT" },
    });
    await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 4449 Lodge", slug: "race-4449" } });
    // Everything back, no fee: the cancel's credit IS the payment's net.
    await prisma.cancellationPolicy.create({ data: { lodgeId: LODGE_ID, daysBeforeStay: 0, refundPercentage: 100, fixedFeeCents: 0 } });
  }, 60_000);

  beforeEach(async () => {
    await clean();
  });

  afterAll(async () => {
    if (!prisma) return;
    await clean();
    await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE_ID } });
    await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
    await prisma.member.deleteMany({ where: { id: MEMBER_ID } });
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
