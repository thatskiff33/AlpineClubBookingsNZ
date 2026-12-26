/**
 * #6010 (`INV-ADDPAY-069`): the card payment, its Stripe refunds and its Xero
 * refund notes, for the real-PostgreSQL proofs of what a voided note holds
 * back (`card-refund-void-hold.realdb.test.ts`,
 * `card-refund-void-queued-note.realdb.test.ts`) and what an officer's answer
 * settles (`card-refund-void-answer.realdb.test.ts`,
 * `card-refund-void-hand-resolved-reversal.realdb.test.ts`,
 * `card-refund-void-replaced-reversal.realdb.test.ts`). One home, so the suites
 * void a note the way the inbound sync does and run a queued note through the
 * real outbox against the same fake Xero. Fixtures are prefixed by the suite.
 */
import { vi } from "vitest";
import type { Prisma } from "@prisma/client";

import type { BankRefundVoidMarker } from "@/lib/bank-refund-void-marker";
import { releaseBookingJournalForTeardown } from "./booking-financial-history-teardown";
import { CLUB_FORMAT_TEST } from "./club-format-fixture";
import { assertSafeRaceDbUrl } from "./race-db-url";

const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PAID_CENTS = 40_000;

/** One refund note link of the payment's. */
export interface SeededNote {
  id: string;
  cents: number;
  /** As an inbound sync leaves it: `live`, `voided` (link off), or `voided-active` (until the nightly heal turns it off). */
  state?: "live" | "voided" | "voided-active";
  marker?: BankRefundVoidMarker;
  metadata?: Prisma.InputJsonObject;
  /** When the app last wrote the link: a voided one's found date. */
  updatedAt?: Date;
}

/** What an officer picks, as the answer route passes it on. */
export type FixtureAnswer = { answer: "fresh-note" } | { answer: "recorded-in-xero"; creditNoteNumber: string } | { answer: "none-needed"; reason: string };

/** A sales invoice an officer made in Xero themself, for the member's contact unless told otherwise. */
export interface HandMadeInvoice {
  id: string;
  cents: number;
  /** `INV-<id>` unless given. */
  number?: string;
  status?: string;
  type?: string;
  contactId?: string;
}

export async function cardRefundVoidRaceFixture(prefix: string, label: string) {
  assertSafeRaceDbUrl(RACE_DB_URL, label);
  process.env.DATABASE_URL = RACE_DB_URL;
  const { prisma } = await import("@/lib/prisma");
  const memberId = `${prefix}-member`;
  const lodgeId = `${prefix}-lodge`;
  const bookingId = `${prefix}-booking`;
  const paymentId = `${prefix}-payment`;
  const transactionId = `${prefix}-txn`;
  const taskId = `${prefix}-task`;
  const intentId = `pi_${prefix}`;
  let refunds = 0;
  let made: Array<{ id: string; cents: number }> = [];
  let handMade: Array<{ id: string; cents: number; status: string }> = [];
  let handMadeInvoices: HandMadeInvoice[] = [];

  async function clear() {
    await prisma.xeroSyncOperation.deleteMany({ where: { localId: { startsWith: prefix } } });
    await prisma.xeroObjectLink.deleteMany({ where: { localId: { startsWith: prefix } } });
    await prisma.auditLog.deleteMany({ where: { targetId: bookingId } });
    await releaseBookingJournalForTeardown(prisma, [bookingId]);
    await prisma.bookingLedgerLine.deleteMany({ where: { bookingId } });
    await prisma.manualRefundTask.deleteMany({ where: { bookingId } });
    await prisma.memberCredit.deleteMany({ where: { sourceBookingId: bookingId } });
    await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId } });
    await prisma.paymentRefund.deleteMany({ where: { payment: { bookingId } } });
    await prisma.paymentTransaction.deleteMany({ where: { payment: { bookingId } } });
    await prisma.payment.deleteMany({ where: { bookingId } });
    refunds = 0;
    made = [];
    handMade = [];
    handMadeInvoices = [];
  }

  async function remove() {
    await clear();
    await prisma.booking.deleteMany({ where: { id: bookingId } });
    await prisma.lodge.deleteMany({ where: { id: lodgeId } });
    await prisma.member.deleteMany({ where: { id: memberId } });
  }

  async function create() {
    await remove();
    await prisma.member.create({
      data: { id: memberId, email: `${memberId}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Void", lastName: "Hold", role: "USER", ageTier: "ADULT" },
    });
    await prisma.lodge.create({ data: { id: lodgeId, name: `Race ${prefix} Lodge`, slug: prefix } });
    await prisma.booking.create({
      data: {
        id: bookingId, memberId, lodgeId, status: "CANCELLED", totalPriceCents: PAID_CENTS, finalPriceCents: PAID_CENTS,
        checkIn: new Date("2026-08-01T00:00:00.000Z"), checkOut: new Date("2026-08-03T00:00:00.000Z"),
      },
    });
  }

  /** A $400 card payment, on the booking's Xero invoice unless `invoiced` says it never was. */
  async function cardPayment(options?: { invoiced?: boolean; transactionReason?: string }) {
    await prisma.payment.create({
      data: {
        id: paymentId, bookingId, amountCents: PAID_CENTS, source: "STRIPE", status: "SUCCEEDED", stripePaymentIntentId: intentId,
        xeroInvoiceId: options?.invoiced === false ? null : `inv-${prefix}`,
        transactions: {
          create: {
            id: transactionId, kind: "PRIMARY", source: "STRIPE", stripePaymentIntentId: intentId, amountCents: PAID_CENTS, status: "SUCCEEDED",
            reason: options?.transactionReason ?? null,
          },
        },
      },
    });
  }

  /** A refund Stripe confirmed, on the ledger and the payment's total. */
  async function cardRefund(cents: number, db: Prisma.TransactionClient = prisma) {
    refunds += 1;
    await db.paymentRefund.create({
      data: {
        paymentId, paymentTransactionId: transactionId, stripeRefundId: `re_${prefix}_${refunds}`, stripePaymentIntentId: intentId,
        amountCents: cents, currency: "nzd", status: "succeeded", stripeCreatedAt: new Date("2026-06-01T00:00:00.000Z"),
      },
    });
    await db.payment.update({ where: { id: paymentId }, data: { refundedAmountCents: { increment: cents }, status: "PARTIALLY_REFUNDED" } });
    await db.paymentTransaction.update({ where: { id: transactionId }, data: { refundedAmountCents: { increment: cents }, status: "PARTIALLY_REFUNDED" } });
  }

  /** Stripe takes the payment's `nth` refund back, as the webhook records it: the row stays, `failed`, and the totals fall. */
  async function failRefund(nth: number) {
    const { amountCents } = await prisma.paymentRefund.update({ where: { stripeRefundId: `re_${prefix}_${nth}` }, data: { status: "failed" } });
    await prisma.payment.update({ where: { id: paymentId }, data: { refundedAmountCents: { decrement: amountCents } } });
    await prisma.paymentTransaction.update({ where: { id: transactionId }, data: { refundedAmountCents: { decrement: amountCents } } });
  }

  /** The same, told by Stripe: the webhook's own recorder. One the app made (`byTheApp`) is owed again; a dashboard one is not. */
  async function stripeFailsRefund(nth: number, options?: { byTheApp?: boolean }) {
    const { recordRefusedCardRefund } = await import("@/lib/card-refund-status-sync");
    const row = await prisma.paymentRefund.findUniqueOrThrow({ where: { stripeRefundId: `re_${prefix}_${nth}` } });
    return recordRefusedCardRefund({
      id: row.stripeRefundId, object: "refund", amount: row.amountCents, currency: "nzd", status: "failed", reason: null,
      created: Math.floor(Date.parse("2026-06-01T00:00:00.000Z") / 1000), charge: null, payment_intent: intentId, metadata: options?.byTheApp ? { bookingId } : null,
    } as never);
  }

  /**
   * The app sends the payment's `nth` refund again under its own key, which it does once a refund is seen to fail:
   * within a day Stripe replays its first answer, so the caller is told it counts while the row holds it failed.
   */
  async function appReplaysRefund(nth: number) {
    const { recordStripeRefundsAgainstTransaction } = await import("@/lib/payment-transactions");
    const row = await prisma.paymentRefund.findUniqueOrThrow({ where: { stripeRefundId: `re_${prefix}_${nth}` } });
    return recordStripeRefundsAgainstTransaction({
      paymentId, paymentTransactionId: transactionId, fallbackPaymentIntentId: intentId,
      refunds: [{
        id: row.stripeRefundId, amount: row.amountCents, currency: "nzd", status: "pending", reason: null,
        created: Math.floor(Date.parse("2026-06-01T00:00:00.000Z") / 1000), charge: null, payment_intent: intentId, metadata: { bookingId },
      }] as never,
    });
  }

  /**
   * Account credit the booking issued, which no credit note of a card refund answers. On the payment's refunded
   * total too when `onTotal`, as returning part of the payment as credit records it.
   */
  async function accountCredit(cents: number, options?: { onTotal?: boolean }) {
    await prisma.memberCredit.create({ data: { memberId, sourceBookingId: bookingId, amountCents: cents, type: "CANCELLATION_REFUND", description: prefix } });
    if (!options?.onTotal) return;
    await prisma.payment.update({ where: { id: paymentId }, data: { refundedAmountCents: { increment: cents }, status: "PARTIALLY_REFUNDED" } });
    await prisma.paymentTransaction.update({ where: { id: transactionId }, data: { refundedAmountCents: { increment: cents }, status: "PARTIALLY_REFUNDED" } });
  }

  const setRefundedTotal = (cents: number) => prisma.payment.update({ where: { id: paymentId }, data: { refundedAmountCents: cents } });

  const linkOf = (noteId: string) => prisma.xeroObjectLink.findFirstOrThrow({ where: { localId: paymentId, xeroObjectId: noteId } });

  async function note({ id, cents, state = "live", marker, metadata, updatedAt }: SeededNote) {
    await prisma.xeroObjectLink.create({
      data: {
        localModel: "Payment", localId: paymentId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: id, xeroObjectNumber: `CN-${id}`, role: "REFUND_CREDIT_NOTE",
        active: state !== "voided",
        metadata: {
          amountCents: cents, status: state === "live" ? "AUTHORISED" : "VOIDED", ...metadata,
          ...(marker ? { bankRefundVoid: { ...marker } } : {}),
        },
        ...(updatedAt ? { updatedAt } : {}),
      },
    });
  }

  /** What the inbound sync writes when someone voids the note in Xero. */
  async function inboundVoid(noteId: string) {
    const { upsertXeroObjectLink } = await import("@/lib/xero-sync");
    await upsertXeroObjectLink({
      localModel: "Payment", localId: paymentId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, xeroObjectNumber: `CN-${noteId}`,
      role: "REFUND_CREDIT_NOTE", metadata: { status: "VOIDED" }, mergeMetadata: true,
    });
    // #4161's nightly heal turns a cancelled link off.
    await prisma.xeroObjectLink.updateMany({ where: { localId: paymentId, xeroObjectId: noteId }, data: { active: false } });
  }

  async function gap() {
    const { readRefundCreditNoteGap } = await import("@/lib/xero-refund-credit-note-gap");
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { id: true, bookingId: true, refundedAmountCents: true } });
    const { uncoveredCents, awaitingOfficerCents, noneNeededCents, cardNoteRaisableCents, paidAnotherWayUncoveredCents } = await readRefundCreditNoteGap(payment);
    return { uncoveredCents, awaitingOfficerCents, noneNeededCents, cardNoteRaisableCents, paidAnotherWayUncoveredCents };
  }

  /** The rows an officer is asked about, for this payment. */
  async function asked() {
    const { listCardRefundVoidsToAnswer } = await import("@/lib/card-refund-void-scan");
    return (await listCardRefundVoidsToAnswer()).filter((item) => item.paymentId === paymentId);
  }

  /** The nightly missing-note list's row for this payment, past its 24-hour grace. */
  async function missingNoteRow() {
    const { getRefundsMissingXeroCreditNotes } = await import("@/lib/xero-admin-health");
    const list = await getRefundsMissingXeroCreditNotes({ now: new Date("2100-01-01T00:00:00.000Z") });
    return list.payments.find((row) => row.paymentId === paymentId) ?? null;
  }

  /** The officer's answer about a voided note, through the real service: about the cents it holds now unless told otherwise. */
  async function answer(noteId: string, picked: FixtureAnswer, options?: { heldCents?: number; actingMemberId?: string }) {
    const { answerVoidedCardRefundNote } = await import("@/lib/card-refund-void-answer");
    const linkId = (await linkOf(noteId)).id;
    const expectedHeldCents = options?.heldCents ?? (await asked()).find((item) => item.linkId === linkId)?.heldCents ?? 1;
    const input = { linkId, expectedHeldCents, actingMemberId: options?.actingMemberId ?? memberId };
    return withFakeXero(() => answerVoidedCardRefundNote(picked.answer === "recorded-in-xero" ? { ...input, ...picked, format: CLUB_FORMAT_TEST } : { ...input, ...picked }));
  }

  /** A credit note the officer has made in Xero themself, numbered as the fixture's others are. */
  const noteMadeInXero = (id: string, cents: number, status = "AUTHORISED") => {
    handMade = [...handMade.filter((note) => note.id !== id), { id, cents, status }];
    return `CN-${id}`;
  };

  async function enqueue(cents: number, options?: { paymentIntentId?: string; paidAnotherWayTaskId?: string }) {
    const { enqueueXeroRefundCreditNoteOperation } = await import("@/lib/xero-operation-outbox");
    return enqueueXeroRefundCreditNoteOperation(paymentId, cents, options);
  }

  const noteRows = () =>
    prisma.xeroSyncOperation.findMany({
      where: { localModel: "Payment", localId: paymentId, entityType: "CREDIT_NOTE", operationType: "CREATE" },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, status: true, xeroObjectId: true, requestPayload: true, responsePayload: true, lastErrorMessage: true },
    });

  /** A bank-paid close of `cents` on the payment, whose own note was made and then voided. */
  async function closeWithVoidedNote(cents: number) {
    const { cardRefundPaidAnotherWayOccurrenceKey } = await import("@/lib/manual-refund-task-settlement-rules");
    await prisma.payment.update({ where: { id: paymentId }, data: { refundedAmountCents: { increment: cents } } });
    await prisma.paymentTransaction.update({ where: { id: transactionId }, data: { refundedAmountCents: { increment: cents } } });
    await prisma.manualRefundTask.create({
      data: {
        id: taskId, bookingId, paymentId, amountCents: cents, raisedAmountCents: cents, status: "COMPLETED",
        kind: "CANCELLED_BOOKING_HAND_BACK", reason: `${prefix} bank-paid close`,
        occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey(`${prefix}-operation`, { xeroRefundNote: "now" }),
      },
    });
    await prisma.xeroSyncOperation.create({ data: { ...closeNoteRow(cents), status: "SUCCEEDED", xeroObjectId: `${prefix}-close`, correlationKey: `${prefix}-close`, idempotencyKey: `${prefix}-close` } });
    await note({ id: `${prefix}-close`, cents, state: "voided", metadata: { perDelta: true } });
  }

  /** A create row for the close's own note, as the enqueue writes it. */
  const closeNoteRow = (cents: number) => ({
    direction: "OUTBOUND" as const, entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: paymentId,
    queueType: "REFUND_CREDIT_NOTE", requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: cents, paidAnotherWayTaskId: taskId },
  });

  /** The reversal invoice of a failed refund closed "Paid another way", as the close queues it. */
  const reversalRow = (cents: number, status: "PENDING" | "FAILED") => ({
    direction: "OUTBOUND" as const, entityType: "INVOICE", operationType: "CREATE", localModel: "Payment", localId: paymentId, status, queueType: "CARD_REFUND_REVERSAL_INVOICE",
    requestPayload: { queueType: "CARD_REFUND_REVERSAL_INVOICE", bookingId, paymentId, closeTaskId: taskId, amountCents: cents, closedOn: "2026-06-30" },
    correlationKey: `${prefix}-reversal`, idempotencyKey: `${prefix}-reversal`,
  });

  /**
   * The payment's `nth` refund, made by the app, fails at Stripe and is given up on, and the treasurer closes it
   * "Paid another way" for its whole amount, through the real doors. Returns the rows the close queued.
   */
  async function failAndCloseRefund(nth: number) {
    await stripeFailsRefund(nth, { byTheApp: true });
    const owed = await prisma.paymentRecoveryOperation.findFirstOrThrow({ where: { paymentId, idempotencyKey: { contains: `re_${prefix}_${nth}` } } });
    await prisma.paymentRecoveryOperation.update({ where: { id: owed.id }, data: { status: "FAILED", attempts: 5, nextRetryAt: null } });
    const { closeCardRefundPaidAnotherWay } = await import("@/lib/card-refund-paid-another-way");
    const closed = await closeCardRefundPaidAnotherWay({
      operationId: owed.id, amountCents: owed.amountCents, paidBack: "full", expectedOwedCents: owed.amountCents, note: `${prefix} bank transfer`, actingMemberId: memberId,
    });
    const queued = (queueType: string) => prisma.xeroSyncOperation.findFirst({ where: { localId: paymentId, queueType, status: "PENDING" }, orderBy: { createdAt: "desc" } });
    return { closed, reversal: await queued("CARD_REFUND_REVERSAL_INVOICE"), bankNote: await queued("REFUND_CREDIT_NOTE") };
  }

  /** An invoice the officer has made in Xero themself. Returns its number. */
  const invoiceMadeInXero = (invoice: HandMadeInvoice) => {
    handMadeInvoices = [...handMadeInvoices.filter(({ id }) => id !== invoice.id), invoice];
    return numberOf(invoice);
  };
  const numberOf = ({ id, number = `INV-${id}` }: HandMadeInvoice) => number;

  /** The REAL outbox over the fake Xero (`withFakeXero`). */
  const runQueuedNotes = (whileCreating?: () => Promise<void>) =>
    withFakeXero(async () => {
      const { processQueuedXeroOutboxOperations } = await import("@/lib/xero-operation-outbox");
      return processQueuedXeroOutboxOperations();
    }, whileCreating);

  const asXeroNote = ({ id, cents, status }: (typeof handMade)[number]) => ({
    creditNoteID: id, creditNoteNumber: `CN-${id}`, status, type: "ACCRECCREDIT", total: cents / 100, remainingCredit: cents / 100, payments: [], allocations: [],
    updatedDateUTC: new Date("2026-06-30T00:00:00.000Z"), contact: { contactID: `contact-${prefix}` },
  });

  const asXeroInvoice = ({ id, cents, number, status = "AUTHORISED", type = "ACCREC", contactId = `contact-${prefix}` }: HandMadeInvoice) => ({
    invoiceID: id, invoiceNumber: numberOf({ id, cents, number }), status, type, total: cents / 100, date: "2026-06-30", contact: { contactID: contactId }, payments: [],
  });

  let xeroIsFake = false;
  /**
   * Runs a worker over a fake Xero that makes any note it is asked for; `whileCreating` runs inside Xero's answer.
   * An answer given while a run is on shares its Xero, or its end would leave the run with none.
   */
  async function withFakeXero<T>(run: () => Promise<T>, whileCreating?: () => Promise<void>): Promise<T> {
    if (xeroIsFake) return run();
    const accountingApi = {
      createCreditNotes: async (_tenant: string, body: { creditNotes: Array<{ lineItems: Array<{ unitAmount: number }> }> }) => {
        const total = body.creditNotes[0]!.lineItems[0]!.unitAmount;
        const id = `${prefix}-made-${made.length + 1}`;
        made.push({ id, cents: Math.round(total * 100) });
        await whileCreating?.();
        return { body: { creditNotes: [{ creditNoteID: id, creditNoteNumber: `CN-${id}`, total, remainingCredit: total, status: "AUTHORISED", payments: [] }] } };
      },
      // The notes an officer made themself, found by number and read again by id.
      getCreditNotes: async (_tenant: string, _since: unknown, where: string) => ({ body: { creditNotes: handMade.filter(({ id }) => where.includes(`"CN-${id}"`)).map(asXeroNote) } }),
      getCreditNote: async (_tenant: string, id: string) => ({ body: { creditNotes: handMade.filter((note) => note.id === id).map(asXeroNote) } }),
      getInvoices: async (_tenant: string, _since: unknown, where: string) => ({ body: { invoices: handMadeInvoices.filter((invoice) => where.includes(`"${numberOf(invoice)}"`)).map(asXeroInvoice) } }),
      getInvoice: async (_tenant: string, id: string) => {
        const own = handMadeInvoices.filter((invoice) => invoice.id === id).map(asXeroInvoice);
        return { body: { invoices: own.length > 0 ? own : [{ contact: { contactID: `contact-${prefix}` } }] } };
      },
    };
    const apiClient = await import("@/lib/xero-api-client");
    const contacts = await import("@/lib/xero-contacts");
    const invoicedParty = await import("@/lib/organisation-xero-contacts");
    const invoicePayments = await import("@/lib/xero-invoice-payments");
    const spies = [
      vi.spyOn(apiClient, "getAuthenticatedXeroClient").mockResolvedValue({ xero: { accountingApi }, tenantId: `tenant-${prefix}` } as never),
      vi.spyOn(apiClient, "callXeroApi").mockImplementation(((call: () => unknown) => call()) as never),
      vi.spyOn(invoicedParty, "findOrCreateXeroContactForInvoicedParty").mockResolvedValue(`contact-${prefix}`),
      vi.spyOn(contacts, "retryXeroWriteWithContactRepair").mockImplementation((async (opts: { run: (input: { contactId: string }) => unknown; currentContactId: string }) =>
        opts.run({ contactId: opts.currentContactId })) as never),
      vi.spyOn(invoicePayments, "resolveRefundSettlement").mockResolvedValue({ kind: "unsettled", reason: prefix }),
    ];
    xeroIsFake = true;
    try {
      return await run();
    } finally {
      xeroIsFake = false;
      for (const spy of spies) spy.mockRestore();
    }
  }

  return {
    prisma, memberId, bookingId, paymentId, taskId, intentId, create, clear, remove, cardPayment, cardRefund, failRefund, stripeFailsRefund, appReplaysRefund, accountCredit, setRefundedTotal, note, linkOf, inboundVoid,
    gap, asked, answer, noteMadeInXero, missingNoteRow, enqueue, noteRows, closeWithVoidedNote, closeNoteRow, reversalRow, failAndCloseRefund, invoiceMadeInXero, runQueuedNotes, withFakeXero,
    /** Every note the fake Xero made, in order. */
    made: () => made,
  };
}

export type CardRefundVoidRaceFixture = Awaited<ReturnType<typeof cardRefundVoidRaceFixture>>;
