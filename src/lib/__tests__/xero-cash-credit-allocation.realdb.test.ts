/**
 * #5204 (`INV-PAY-167`, `INV-PAY-168`): overpayment-backed credit spent on a
 * booking invoice and handed back, against real PostgreSQL and the stateful
 * Xero fake (`src/test/providers/xero-fake.ts`) behind the real client seam,
 * `callXeroApi` and `withXeroRetry`. No live provider.
 *
 * The owner's decisions it holds the code to: backed cents are allocated from
 * their own overpayment and never become a credit note (17 Nov 2026); a cancel
 * or give-back REMOVES the allocation in Xero, so the overpayment balance comes
 * back (18 Nov 2026). Each crash checkpoint of the return resumes without a
 * second allocation, a locked period fails the return with the owner's words,
 * and no clearing note gets past a return that has not succeeded. Both capacity
 * cancels (a late bank transfer, and a card settlement) run through their real
 * writers: the return clears the invoice it reopens, since neither raises a
 * clearing note of its own.
 *
 * Ordinary Vitest runs skip the whole file. It needs the guarded, disposable
 * loopback PostgreSQL the race harness uses, and owns its `race-5204-cash-`
 * fixtures.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Invoice, XeroClient } from "xero-node";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, untilBlockedBy } from "./support/race-lock-waits";
import { releaseBookingFinancialHistoryForTeardown, releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { IB_LATE_CASH_UNPROVED_EVENT_REASON } from "@/lib/manual-settlement-reversal-event";
import { readCashCreditReturnPayload } from "@/lib/xero-cash-credit-return-payload";
import { XeroFake } from "@/test/providers/xero-fake";
import { xeroTransport } from "@/test/providers/xero-transport";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

/** The one shared double: the LAST realdb file to register a factory wins, so each registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);

vi.mock("@/lib/xero-api-usage", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-usage")),
  recordXeroApiUsage: async () => undefined,
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const P = "race-5204-cash";
const MEMBER_ID = `${P}-member`;
const LODGE_ID = `${P}-lodge`;
// No beds and no configured capacity resolve to zero (#1982): any guest is over capacity.
const FULL_LODGE_ID = `${P}-full-lodge`;
const BOOKING_ID = `${P}-booking`;
const PAYMENT_ID = `${P}-payment`;
const CASH_ROW_ID = `${P}-document`;
const LOT_ID = `${P}-lot`;
const CHECK_IN = new Date("2026-09-10T00:00:00.000Z");
const CHECK_OUT = new Date("2026-09-12T00:00:00.000Z");
const PRICE_CENTS = 15_000;
const LOT_CENTS = 10_000;
const APPLIED_CENTS = 6_000;
const PERIOD_LOCKED =
  "Xero could not return this credit because the accounting period is locked or closed. Finance needs to resolve this in Xero, then retry. The invoice has not been cleared.";

let db: (typeof import("@/lib/prisma"))["prisma"];
let override: typeof import("@/lib/xero-test-client-override");
let engine: typeof import("@/lib/xero-applied-credit-allocation");
let worker: typeof import("@/lib/xero-cash-credit-allocation");
let slices: typeof import("@/lib/xero-cash-credit-slices");
let memberCredit: typeof import("@/lib/member-credit");
let notes: typeof import("@/lib/xero-modification-credit-notes");
let serialization: typeof import("@/lib/xero-applied-credit-operation-serialization");
let refusal: typeof import("@/lib/xero-cash-credit-refusal");
let coverage: typeof import("@/lib/invoice-clearing-amount");
let lots: typeof import("@/lib/xero-applied-credit-lots");
let cashQueue: typeof import("@/lib/xero-cash-credits");
let legacyRepair: typeof import("@/lib/xero-applied-credit-allocation-repair");
let holdEvidence: typeof import("@/lib/internet-banking-hold-payment-evidence");
let paidEffects: typeof import("@/lib/xero-inbound/invoice-paid-effects");
let reconciliation: typeof import("@/lib/payment-reconciliation");
let role: SuiteEnvironmentRoleDeclaration | undefined;

(RUN ? describe : describe.skip)("overpayment-backed credit spent and returned - real PostgreSQL (#5204)", { timeout: 60_000 }, () => {
  let fake: XeroFake;
  let contactId: string;
  let invoiceId: string;
  let overpaymentId: string;

  async function clean() {
    await db.xeroSyncOperation.deleteMany({ where: { localId: LOT_ID } });
    await db.xeroObjectLink.deleteMany({ where: { localId: LOT_ID } });
    await db.xeroCashCredit.updateMany({ where: { appReceiptMemberCreditId: LOT_ID }, data: { appReceiptMemberCreditId: null, xeroBankTransactionId: null } });
    await db.xeroSyncOperation.deleteMany({ where: { OR: [{ localId: { in: [PAYMENT_ID, BOOKING_ID] } }, { idempotencyKey: { contains: P } }] } });
    await db.xeroObjectLink.deleteMany({ where: { localId: { in: [PAYMENT_ID, BOOKING_ID] } } });
    await db.memberCreditCashReturn.deleteMany({ where: { cashAllocation: { appliedToBookingId: BOOKING_ID } } });
    await db.memberCreditCashAllocation.deleteMany({ where: { appliedToBookingId: BOOKING_ID } });
    await db.memberCreditNoteAllocation.deleteMany({ where: { appliedToBookingId: BOOKING_ID } });
    await releaseBookingJournalForTeardown(db, [BOOKING_ID]);
    await releaseBookingFinancialHistoryForTeardown(db, [BOOKING_ID]);
    await db.bookingLedgerLine.deleteMany({ where: { bookingId: BOOKING_ID } });
    await db.memberCredit.deleteMany({ where: { memberId: MEMBER_ID } });
    await db.adminCreditAdjustmentRequest.deleteMany({ where: { id: `${P}-receipt-request` } });
    await db.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID } });
    await db.manualRefundTask.deleteMany({ where: { bookingId: BOOKING_ID } });
    await db.bedAllocation.deleteMany({ where: { bookingId: BOOKING_ID } });
    await db.paymentRecoveryOperation.deleteMany({ where: { bookingId: BOOKING_ID } });
    await db.paymentRefund.deleteMany({ where: { paymentId: PAYMENT_ID } });
    await db.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID } });
    await db.payment.deleteMany({ where: { id: PAYMENT_ID } });
    await db.bookingGuest.deleteMany({ where: { bookingId: BOOKING_ID } });
    await db.booking.deleteMany({ where: { id: BOOKING_ID } });
    await db.xeroCashCredit.deleteMany({ where: { OR: [{ id: { startsWith: P } }, { xeroDocumentId: { startsWith: P } }] } });
  }

  /**
   * `afterAllocation` runs once Xero has made an allocation, and `afterInvoiceRead` once Xero has read an invoice,
   * each before the app hears of it: where a concurrent writer lands.
   */
  function install(afterAllocation?: () => Promise<void>, afterInvoiceRead?: () => Promise<void>) {
    const session = xeroTransport(fake);
    const accountingApi = session.xero.accountingApi;
    const xero = {
      accountingApi: new Proxy(accountingApi, {
        get(target, property, receiver) {
          if (property === "createOverpaymentAllocations" && afterAllocation) {
            return async (...args: Parameters<typeof accountingApi.createOverpaymentAllocations>) => {
              const made = await target.createOverpaymentAllocations(...args);
              await afterAllocation();
              return made;
            };
          }
          if (property === "getInvoice" && afterInvoiceRead) {
            return async (...args: Parameters<typeof accountingApi.getInvoice>) => {
              const read = await target.getInvoice(...args);
              await afterInvoiceRead();
              return read;
            };
          }
          return Reflect.get(target, property, receiver);
        },
      }),
    };
    override.setXeroClientForTests({ tenantId: session.tenantId, xero: xero as XeroClient });
  }

  /** A booking whose invoice Xero holds, and a 100.00 credit lot backed by the member's overpayment. */
  async function seed(options: { receipt?: boolean; documentContactId?: string; bookingStatus?: "PAYMENT_PENDING" | "CONFIRMED"; captured?: boolean; lodgeId?: string; card?: boolean } = {}) {
    contactId = fake.createContact(`${P}-contact`, MEMBER_ID).contactID;
    invoiceId = fake.createInvoice(`${P}-invoice`, contactId, PRICE_CENTS).invoiceID;
    const documentContact = options.documentContactId ?? contactId;
    if (!options.receipt) overpaymentId = fake.createCashCredit(`${P}-overpayment`, "OVERPAYMENT", documentContact, LOT_CENTS, "2026-06-01").cashCreditID;
    await db.member.update({ where: { id: MEMBER_ID }, data: { xeroContactId: contactId } });
    await db.booking.create({
      data: { id: BOOKING_ID, memberId: MEMBER_ID, lodgeId: options.lodgeId ?? LODGE_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, status: options.bookingStatus ?? "PAYMENT_PENDING", totalPriceCents: PRICE_CENTS, finalPriceCents: PRICE_CENTS },
    });
    await db.bookingGuest.create({
      data: { bookingId: BOOKING_ID, memberId: MEMBER_ID, firstName: "Cash", lastName: "Credit", ageTier: "ADULT", isMember: true, stayStart: CHECK_IN, stayEnd: CHECK_OUT, priceCents: PRICE_CENTS, nights: { create: [{ stayDate: CHECK_IN, priceCents: PRICE_CENTS, priceSource: "SOLD" }] } },
    });
    await db.payment.create({
      data: { id: PAYMENT_ID, bookingId: BOOKING_ID, amountCents: PRICE_CENTS - APPLIED_CENTS, creditAppliedCents: APPLIED_CENTS, source: "INTERNET_BANKING", status: "PENDING", xeroInvoiceId: invoiceId },
    });
    if (options.card) await db.payment.update({ where: { id: PAYMENT_ID }, data: { source: "STRIPE" } });
    if (options.captured) {
      // A card booking: its money was taken, so a cancel leaves the invoice standing as paid.
      await db.payment.update({ where: { id: PAYMENT_ID }, data: { source: "STRIPE", status: "SUCCEEDED" } });
      await db.paymentTransaction.create({ data: { paymentId: PAYMENT_ID, kind: "PRIMARY", source: "STRIPE", status: "SUCCEEDED", amountCents: PRICE_CENTS - APPLIED_CENTS } });
    }
    if (!options.receipt) await db.xeroCashCredit.create({
      data: { id: CASH_ROW_ID, kind: "OVERPAYMENT", xeroDocumentId: overpaymentId, xeroContactId: documentContact, currencyCode: "NZD", totalCents: LOT_CENTS, remainingCents: LOT_CENTS, syncedAt: new Date("2026-07-01T00:00:00.000Z") },
    });
    await db.memberCredit.create({
      data: { id: LOT_ID, memberId: MEMBER_ID, amountCents: LOT_CENTS, type: "ADMIN_ADJUSTMENT", description: "Own money", xeroCashCreditId: options.receipt ? null : CASH_ROW_ID },
    });
    if (options.receipt) {
      const request = await db.adminCreditAdjustmentRequest.create({ data: {
        id: `${P}-receipt-request`, memberId: MEMBER_ID, requestedById: MEMBER_ID, amountCents: LOT_CENTS,
        status: "APPROVED", description: "Own money", ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK", idempotencyKey: P,
      } });
      await db.memberCredit.update({ where: { id: LOT_ID }, data: { approvalRequestId: request.id } });
      const { enqueueOwnMoneyOverpayment } = await import("@/lib/own-money-receipt");
      await db.$transaction((tx) => enqueueOwnMoneyOverpayment(tx, { memberCreditId: LOT_ID, memberId: MEMBER_ID, amountCents: LOT_CENTS, ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK" }, { account: "MEMBER_RECEIPTS_BANK", bankAccountCode: "091" }));
    }
    await db.memberCredit.create({
      data: { memberId: MEMBER_ID, amountCents: -APPLIED_CENTS, type: "BOOKING_APPLIED", description: "Applied to booking", appliedToBookingId: BOOKING_ID },
    });
  }

  const xero = () => fake.snapshot();
  const invoice = () => xero().invoices.find((candidate) => candidate.invoiceID === invoiceId)!;
  const liveCashAllocations = () => xero().cashAllocations.filter((allocation) => allocation.invoiceID === invoiceId);
  const overpayment = () => xero().cashCredits.find((credit) => credit.cashCreditID === overpaymentId)!;
  const slice = () => db.memberCreditCashAllocation.findUniqueOrThrow({ where: { memberCreditId_appliedToBookingId: { memberCreditId: LOT_ID, appliedToBookingId: BOOKING_ID } } });
  // `createdAt` is the frozen clock on every row, so it does not order them.
  // PostgreSQL then returns whichever free space the shared table offered (#4663).
  const returnOperations = () => db.xeroSyncOperation.findMany({
    where: { localModel: "Payment", localId: PAYMENT_ID, queueType: "APPLIED_CREDIT_CASH_RETURN" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const returnPayload = async () => {
    const [operation] = await returnOperations();
    return operation!.requestPayload as { bookingId: string; restorationCreditId: string; clearReturnedCents: boolean };
  };
  const balance = () => memberCredit.getMemberCreditBalance(MEMBER_ID, db as never);
  // A never-captured cancel raises its own clearing note after the restore, sized on what stays
  // held; a captured one raises none, so the return clears what it reopens.
  const cancelWithRefund = (cents: number, callerClearsInvoice = true) =>
    db.$transaction((tx) => memberCredit.restoreCreditFromBooking(MEMBER_ID, BOOKING_ID, tx, cents, { callerClearsInvoice }));

  beforeAll(async () => {
    assertSafeRaceDbUrl(DB_URL, "Xero cash-credit allocation");
    process.env.DATABASE_URL = DB_URL;
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    ({ prisma: db } = await import("@/lib/prisma"));
    override = await import("@/lib/xero-test-client-override");
    engine = await import("@/lib/xero-applied-credit-allocation");
    worker = await import("@/lib/xero-cash-credit-allocation");
    slices = await import("@/lib/xero-cash-credit-slices");
    memberCredit = await import("@/lib/member-credit");
    notes = await import("@/lib/xero-modification-credit-notes");
    serialization = await import("@/lib/xero-applied-credit-operation-serialization");
    refusal = await import("@/lib/xero-cash-credit-refusal");
    coverage = await import("@/lib/invoice-clearing-amount");
    lots = await import("@/lib/xero-applied-credit-lots");
    cashQueue = await import("@/lib/xero-cash-credits");
    legacyRepair = await import("@/lib/xero-applied-credit-allocation-repair");
    holdEvidence = await import("@/lib/internet-banking-hold-payment-evidence");
    paidEffects = await import("@/lib/xero-inbound/invoice-paid-effects");
    reconciliation = await import("@/lib/payment-reconciliation");
    await clean();
    await db.member.deleteMany({ where: { id: MEMBER_ID } });
    await db.lodgeSettings.deleteMany({ where: { lodgeId: LODGE_ID } });
    await db.lodge.deleteMany({ where: { id: { in: [LODGE_ID, FULL_LODGE_ID] } } });
    await db.member.create({ data: { id: MEMBER_ID, email: `${MEMBER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Cash", lastName: "Credit", ageTier: "ADULT" } });
    await db.lodge.create({ data: { id: LODGE_ID, name: "Race 5204 Cash Lodge", slug: P } });
    await db.lodgeSettings.create({ data: { id: LODGE_ID, lodgeId: LODGE_ID, capacity: 10 } });
    await db.lodge.create({ data: { id: FULL_LODGE_ID, name: "Race 5204 Full Lodge", slug: `${P}-full` } });
  });

  beforeEach(async () => {
    await clean();
    resetStripeRaceHooks();
    fake = new XeroFake(`${P}-`);
    install();
  });

  afterAll(async () => {
    try {
      if (!db) return;
      await clean();
      await db.member.deleteMany({ where: { id: MEMBER_ID } });
      await db.lodgeSettings.deleteMany({ where: { lodgeId: LODGE_ID } });
      await db.lodge.deleteMany({ where: { id: { in: [LODGE_ID, FULL_LODGE_ID] } } });
    } finally {
      resetStripeRaceHooks();
      override?.resetXeroClientForTests();
      role?.restore();
    }
  });

  it("spends backed credit as an allocation of its own overpayment, never a credit note, and a rerun sends nothing", async () => {
    await seed();
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);

    expect(liveCashAllocations().map((allocation) => allocation.amountCents)).toEqual([APPLIED_CENTS]);
    expect(xero().creditNotes).toEqual([]);
    expect(overpayment().remainingCents).toBe(LOT_CENTS - APPLIED_CENTS);
    expect(xero().invoices.find((invoice) => invoice.invoiceID === invoiceId)!.amountDueCents).toBe(PRICE_CENTS - APPLIED_CENTS);
    const spent = await slice();
    expect(spent).toMatchObject({ heldCents: APPLIED_CENTS, returningCents: 0, generation: 1, xeroAllocationId: liveCashAllocations()[0]!.allocationID });
    // The applied row is settled with the document that covered it, so nothing is left to allocate.
    const applied = await db.memberCredit.findFirstOrThrow({ where: { appliedToBookingId: BOOKING_ID, type: "BOOKING_APPLIED" } });
    expect(applied).toMatchObject({ xeroCashCreditId: CASH_ROW_ID, xeroCreditNoteId: null });
    await expect(coverage.loadBookingClearingCoverage(db, BOOKING_ID)).resolves.toEqual({ xeroAllocatedAppliedCreditCents: 0, xeroAllocatedCashCreditCents: APPLIED_CENTS });

    await engine.allocateAppliedCreditForBooking(BOOKING_ID);
    expect(liveCashAllocations()).toHaveLength(1);
  });

  // #5204 review: a noteless deduction leaves no stale noteless lot ahead of the backed one.
  it("after an officer deducted an older noteless lot, spends the backed lot from its overpayment and mints no note", async () => {
    // The member's own 60.00 from an old cancellation, then deducted by an officer (noteless: nothing sent to Xero).
    await db.memberCredit.create({
      data: { id: `${P}-old-lot`, memberId: MEMBER_ID, amountCents: APPLIED_CENTS, type: "CANCELLATION_REFUND", description: "Old cancellation credit", createdAt: new Date("2026-01-01T00:00:00.000Z") },
    });
    await db.memberCredit.create({
      data: { memberId: MEMBER_ID, amountCents: -APPLIED_CENTS, type: "ADMIN_ADJUSTMENT", description: "Officer deduction", createdAt: new Date("2026-01-02T00:00:00.000Z") },
    });
    await seed();
    const free = (await lots.loadFreeCreditLots(db as never, [MEMBER_ID])).get(MEMBER_ID)!.lots;
    expect(free.map((lot) => [lot.memberCreditId, lot.remainingCents])).toEqual([[LOT_ID, LOT_CENTS]]);

    await engine.allocateAppliedCreditForBooking(BOOKING_ID);

    // Without the write-down the planner filled from the old lot first, minted a 60.00 note and left the overpayment open.
    expect(xero().creditNotes).toEqual([]);
    expect(liveCashAllocations().map((allocation) => allocation.amountCents)).toEqual([APPLIED_CENTS]);
    expect(overpayment().remainingCents).toBe(LOT_CENTS - APPLIED_CENTS);
    expect(await slice()).toMatchObject({ heldCents: APPLIED_CENTS, xeroAllocationId: liveCashAllocations()[0]!.allocationID });
    await expect(db.memberCreditNoteAllocation.count({ where: { appliedToBookingId: BOOKING_ID } })).resolves.toBe(0);
  });

  it("never reads its own overpayment allocation as money paid towards the invoice, while an operator's still is", async () => {
    await seed();
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);
    const hold = { id: PAYMENT_ID, bookingId: BOOKING_ID, xeroInvoiceId: invoiceId, xeroInvoiceNumber: null };

    // What the hold expiry and the cancel ask before they release or refund: nothing was paid.
    await expect(holdEvidence.readHoldPaymentEvidence(hold)).resolves.toMatchObject({ kind: "unpaid" });

    // Still nothing after a part-refund cancel has returned some of it and kept the rest allocated.
    await cancelWithRefund(4_000);
    await worker.returnCashCreditForBooking(await returnPayload());
    expect(liveCashAllocations().map((allocation) => allocation.amountCents)).toEqual([2_000]);
    await expect(holdEvidence.readHoldPaymentEvidence(hold)).resolves.toMatchObject({ kind: "unpaid" });

    // Member money an operator applied in Xero from another overpayment is a payment, at its own amount.
    const transfer = fake.createCashCredit(`${P}-transfer`, "OVERPAYMENT", contactId, 5_000, "2026-06-20").cashCreditID;
    fake.allocateCashCredit(`${P}-operator`, transfer, invoiceId, 5_000);
    await expect(holdEvidence.readHoldPaymentEvidence(hold)).resolves.toMatchObject({ kind: "paid", paidCents: 5_000, cashComplete: true });
  });

  it("adopts the allocation Xero made when the app died before recording it", async () => {
    await seed();
    const row = await db.memberCreditCashAllocation.create({
      data: { memberCreditId: LOT_ID, xeroCashCreditId: CASH_ROW_ID, appliedToBookingId: BOOKING_ID, heldCents: APPLIED_CENTS },
    });
    const made = fake.allocateCashCredit(slices.cashSliceIdempotencyKey(row.id, APPLIED_CENTS, 1), overpaymentId, invoiceId, APPLIED_CENTS);

    await worker.spendCashSlicesForBooking({ bookingId: BOOKING_ID, paymentId: PAYMENT_ID, invoiceId });

    expect(liveCashAllocations().map((allocation) => allocation.allocationID)).toEqual([made.allocationID]);
    expect((await slice()).xeroAllocationId).toBe(made.allocationID);
  });

  it("refuses an overpayment on another contact, pushing nothing and minting no note", async () => {
    const other = fake.createContact(`${P}-other`, "someone-else").contactID;
    await seed({ documentContactId: other });

    const failure = await engine.allocateAppliedCreditForBooking(BOOKING_ID).catch((error: unknown) => error);

    expect(refusal.isXeroCashCreditRefusalError(failure)).toBe(true);
    expect((failure as { code: string }).code).toBe(refusal.XERO_CASH_CREDIT_REFUSAL_CODES.contactMismatch);
    expect(xero().cashAllocations).toEqual([]);
    expect(xero().creditNotes).toEqual([]);
    expect(overpayment().remainingCents).toBe(LOT_CENTS);
  });

  it("refuses an overpayment already used in Xero, pushing nothing and minting no note", async () => {
    await seed();
    const elsewhere = fake.createInvoice(`${P}-elsewhere`, contactId, 9_000).invoiceID;
    fake.allocateCashCredit(`${P}-by-hand`, overpaymentId, elsewhere, 9_000);

    const failure = await engine.allocateAppliedCreditForBooking(BOOKING_ID).catch((error: unknown) => error);

    expect((failure as { code: string }).code).toBe(refusal.XERO_CASH_CREDIT_REFUSAL_CODES.exhausted);
    // The amount reads as money, in the club's format (`INV-SSOT-001`).
    expect((failure as Error).message).toContain("no longer holds the $60.00 this booking needs from it");
    expect(liveCashAllocations()).toEqual([]);
    expect(xero().creditNotes).toEqual([]);
  });

  it("hands back nothing on a zero refund: the club keeps the credit, still allocated", async () => {
    await seed();
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);

    await expect(cancelWithRefund(0)).resolves.toBe(0);

    expect(await slice()).toMatchObject({ heldCents: APPLIED_CENTS, returningCents: 0 });
    expect(await returnOperations()).toEqual([]);
  });

  it("on a full refund, as a hold expiry restores, returns every cent, and a repeat cancel returns nothing more", async () => {
    await seed();
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);

    // No override: the hold-expiry release and a system void restore everything applied.
    await expect(db.$transaction((tx) => memberCredit.restoreCreditFromBooking(MEMBER_ID, BOOKING_ID, tx))).resolves.toBe(APPLIED_CENTS);
    await expect(cancelWithRefund(APPLIED_CENTS)).resolves.toBe(0);

    expect(await slice()).toMatchObject({ heldCents: 0, returningCents: APPLIED_CENTS });
    expect(await returnOperations()).toHaveLength(1);
    await expect(coverage.loadBookingClearingCoverage(db, BOOKING_ID)).resolves.toEqual({ xeroAllocatedAppliedCreditCents: 0, xeroAllocatedCashCreditCents: 0 });

    await worker.returnCashCreditForBooking(await returnPayload());
    await worker.returnCashCreditForBooking(await returnPayload());

    expect(liveCashAllocations()).toEqual([]);
    expect(overpayment().remainingCents).toBe(LOT_CENTS);
    expect(await slice()).toMatchObject({ heldCents: 0, returningCents: 0, generation: 2, xeroAllocationId: null });
    expect(await balance()).toBe(LOT_CENTS);
    expect(xero().creditNotes).toEqual([]);
  });

  it("on a partial refund, returns the restored cents to the overpayment and keeps the fee allocated under the next generation", async () => {
    await seed();
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);
    const first = liveCashAllocations()[0]!.allocationID;

    await expect(cancelWithRefund(4_000)).resolves.toBe(4_000);
    // INV-PAY-019: the member's balance comes back in the cancel's own transaction.
    expect(await balance()).toBe(LOT_CENTS - APPLIED_CENTS + 4_000);
    expect(await slice()).toMatchObject({ heldCents: 2_000, returningCents: 4_000, generation: 1 });
    expect(await returnPayload()).toMatchObject({ bookingId: BOOKING_ID, clearReturnedCents: false });
    // Returning cents are not cover: the cancel's clearing note is sized on what stays held.
    expect((await coverage.loadBookingClearingCoverage(db, BOOKING_ID)).xeroAllocatedCashCreditCents).toBe(2_000);
    // Nor free credit: the member cannot spend them until Xero has them back.
    const whileReturning = (await lots.loadFreeCreditLots(db as never, [MEMBER_ID])).get(MEMBER_ID)!.lots;
    expect(whileReturning.reduce((sum, lot) => sum + lot.remainingCents, 0)).toBe(LOT_CENTS - APPLIED_CENTS);

    await worker.returnCashCreditForBooking(await returnPayload());

    const kept = liveCashAllocations();
    expect(kept.map((allocation) => allocation.amountCents)).toEqual([2_000]);
    expect(kept[0]!.allocationID).not.toBe(first);
    expect(overpayment().remainingCents).toBe(LOT_CENTS - 2_000);
    expect(await slice()).toMatchObject({ heldCents: 2_000, returningCents: 0, generation: 2, xeroAllocationId: kept[0]!.allocationID });
    // The returned cents are the backed lot's again, counted once: free credit equals the balance.
    const after = (await lots.loadFreeCreditLots(db as never, [MEMBER_ID])).get(MEMBER_ID)!.lots;
    expect(after.map((lot) => [lot.memberCreditId, lot.remainingCents, lot.xeroCashCreditId])).toEqual([[LOT_ID, LOT_CENTS - 2_000, CASH_ROW_ID]]);
    expect(await balance()).toBe(LOT_CENTS - 2_000);
    expect(xero().creditNotes).toEqual([]);
  });

  it("returns a later give-back on the cancelled booking too, and queues the clearing note for it", async () => {
    await seed();
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);
    await cancelWithRefund(4_000);
    await worker.returnCashCreditForBooking(await returnPayload());
    await db.booking.update({ where: { id: BOOKING_ID }, data: { status: "CANCELLED" } });
    // The cancel's own clearing note is already in Xero: the give-back's note is a second one, never folded into it.
    await db.xeroObjectLink.create({
      data: { localModel: "Booking", localId: BOOKING_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: `${P}-cancel-note`, role: "MODIFICATION_CREDIT_NOTE" },
    });

    await db.$transaction((tx) =>
      memberCredit.giveBackAppliedCredit({ memberId: MEMBER_ID, bookingId: BOOKING_ID, giveBackCentsOf: () => 2_000, description: "Given back", format: CLUB_FORMAT_TEST }, tx),
    );
    const operations = await returnOperations();
    expect(operations).toHaveLength(2);
    const restored = await db.memberCredit.findUniqueOrThrow({ where: { restoredFromBookingId: BOOKING_ID }, select: { id: true } });
    const givenBack = await db.memberCredit.findFirstOrThrow({
      where: { memberId: MEMBER_ID, appliedToBookingId: BOOKING_ID, amountCents: 2_000, description: "Given back" },
      select: { id: true },
    });
    // Named by the credit row that queued it. Both returns share one createdAt,
    // so the give-back is not reliably the second row the table hands back.
    const payloadFor = (creditId: string) => {
      const payload = operations.map((row) => readCashCreditReturnPayload(row.requestPayload)).find((row) => row?.restorationCreditId === creditId);
      if (!payload) throw new Error(`no overpayment return was queued for credit ${creditId}`);
      return payload;
    };
    expect(payloadFor(restored.id).clearReturnedCents).toBe(false);
    const giveBack = payloadFor(givenBack.id);
    expect(giveBack.clearReturnedCents).toBe(true);

    await worker.returnCashCreditForBooking(giveBack);

    expect(liveCashAllocations()).toEqual([]);
    expect(overpayment().remainingCents).toBe(LOT_CENTS);
    expect(await slice()).toMatchObject({ heldCents: 0, returningCents: 0, generation: 3, xeroAllocationId: null });
    const clearingNotes = () => db.xeroSyncOperation.findMany({ where: { localModel: "Booking", localId: BOOKING_ID, queueType: "MODIFICATION_CREDIT_NOTE" } });
    const [clearing] = await clearingNotes();
    expect(clearing?.requestPayload).toMatchObject({
      refundAmountCents: 2_000,
      clearsUnpaidInvoice: true,
      reviewTaskId: `cash-credit-return:${giveBack.restorationCreditId}`,
    });

    // A rerun finds its own note by key and queues no second one.
    await worker.returnCashCreditForBooking(giveBack);
    expect(await clearingNotes()).toHaveLength(1);
  });

  it("lets the unpaid cancel's note-slice check pass: the overpayment answers for its cents at every stage", async () => {
    await seed({ bookingStatus: "CONFIRMED" });
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);
    // The check every unpaid cancel, hold expiry and give-back runs before sizing its clearing note.
    const check = () =>
      db.$transaction((tx) => legacyRepair.repairLegacyAppliedCreditNoteAllocationsForBooking(BOOKING_ID, invoiceId, tx, CLUB_FORMAT_TEST));
    const covered = () => coverage.loadCashCoveredAppliedCents(db, BOOKING_ID);

    await expect(check()).resolves.toBe(0);
    await expect(covered()).resolves.toBe(APPLIED_CENTS);

    // A give-back lowers the applied rows by itself, so its cents leave the overpayment's share.
    await db.$transaction((tx) =>
      memberCredit.giveBackAppliedCredit({ memberId: MEMBER_ID, bookingId: BOOKING_ID, giveBackCentsOf: () => 1_000, description: "Given back", format: CLUB_FORMAT_TEST }, tx),
    );
    await expect(covered()).resolves.toBe(APPLIED_CENTS - 1_000);
    await expect(check()).resolves.toBe(0);

    // A cancel's restore is its own row and leaves the applied rows as they were: its cents still count, returned or not.
    await cancelWithRefund(3_000);
    await expect(covered()).resolves.toBe(APPLIED_CENTS - 1_000);
    await expect(check()).resolves.toBe(0);
    for (const operation of await returnOperations()) {
      await worker.returnCashCreditForBooking(operation.requestPayload as Awaited<ReturnType<typeof returnPayload>>);
    }
    expect(await slice()).toMatchObject({ heldCents: 2_000, returningCents: 0 });
    await expect(covered()).resolves.toBe(APPLIED_CENTS - 1_000);
    await expect(check()).resolves.toBe(0);
  });

  it("still allocates a committed slice after a zero-refund cancel of a booking nothing was captured on", async () => {
    await seed();
    // The spend committed its slice and died before Xero; the cancel then keeps every cent as the fee.
    await db.memberCreditCashAllocation.create({
      data: { memberCreditId: LOT_ID, xeroCashCreditId: CASH_ROW_ID, appliedToBookingId: BOOKING_ID, heldCents: APPLIED_CENTS },
    });
    await db.booking.update({ where: { id: BOOKING_ID }, data: { status: "CANCELLED" } });
    await expect(cancelWithRefund(0)).resolves.toBe(0);

    await engine.allocateAppliedCreditForBooking(BOOKING_ID);

    // The clearing note was sized net of these cents, so the invoice only closes once they are allocated.
    expect(liveCashAllocations().map((allocation) => allocation.amountCents)).toEqual([APPLIED_CENTS]);
    expect((await slice()).xeroAllocationId).toBe(liveCashAllocations()[0]!.allocationID);
    expect(xero().creditNotes).toEqual([]);
  });

  it("resumes a return that died after Xero removed the allocation, without a second allocation", async () => {
    await seed();
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);
    await cancelWithRefund(4_000);
    fake.deleteCashAllocation(overpaymentId, (await slice()).xeroAllocationId!);

    await worker.returnCashCreditForBooking(await returnPayload());

    expect(liveCashAllocations().map((allocation) => allocation.amountCents)).toEqual([2_000]);
    expect(await slice()).toMatchObject({ heldCents: 2_000, returningCents: 0, generation: 2 });
  });

  it("resumes a return that died after Xero made the kept allocation, adopting it", async () => {
    await seed();
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);
    await cancelWithRefund(4_000);
    const before = await slice();
    // The removal was confirmed and recorded, and the kept 20.00 allocated, before the run died.
    fake.deleteCashAllocation(overpaymentId, before.xeroAllocationId!);
    await db.memberCreditCashAllocation.update({ where: { id: before.id }, data: { returningCents: 0, generation: 2, xeroAllocationId: null } });
    const remade = fake.allocateCashCredit(slices.cashSliceIdempotencyKey(before.id, 2_000, 2), overpaymentId, invoiceId, 2_000);

    await worker.returnCashCreditForBooking(await returnPayload());

    expect(liveCashAllocations().map((allocation) => allocation.allocationID)).toEqual([remade.allocationID]);
    expect((await slice()).xeroAllocationId).toBe(remade.allocationID);
  });

  it("records the kept allocation when a hand-back lands beside the return, so that hand-back's return removes it by id and the amount is later a new request", async () => {
    await seed({ bookingStatus: "CONFIRMED" });
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);
    await cancelWithRefund(4_000);
    // While the return re-allocates the 20.00 the club keeps, a give-back hands those cents back too.
    let landed = false;
    install(async () => {
      if (landed) return;
      landed = true;
      await db.memberCreditCashAllocation.update({ where: { id: (await slice()).id }, data: { heldCents: 0, returningCents: 2_000 } });
    });

    await worker.returnCashCreditForBooking(await returnPayload());
    // The kept allocation is in Xero and recorded, so the next run removes it by its id.
    const kept = liveCashAllocations();
    expect(kept.map((allocation) => allocation.amountCents)).toEqual([2_000]);
    expect(await slice()).toMatchObject({ heldCents: 0, returningCents: 2_000, generation: 2, xeroAllocationId: kept[0]!.allocationID });

    await worker.returnCashCreditForBooking(await returnPayload());
    expect(liveCashAllocations()).toEqual([]);
    expect(await slice()).toMatchObject({ heldCents: 0, returningCents: 0, generation: 3, xeroAllocationId: null });

    // 20.00 again on the same slice: a replay of the removed allocation's key would record an allocation Xero no longer holds.
    await db.$transaction((tx) => slices.recordPlannedCashSlices(tx, BOOKING_ID, [{ memberCreditId: LOT_ID, xeroCashCreditId: CASH_ROW_ID, amountCents: 2_000 }]));
    await worker.spendCashSlicesForBooking({ bookingId: BOOKING_ID, paymentId: PAYMENT_ID, invoiceId });
    const again = liveCashAllocations();
    expect(again.map((allocation) => allocation.amountCents)).toEqual([2_000]);
    expect(again[0]!.allocationID).not.toBe(kept[0]!.allocationID);
    expect((await slice()).xeroAllocationId).toBe(again[0]!.allocationID);
  });

  it("fails closed when Xero no longer returns the document: nothing is confirmed returned, and a spend says it was removed", async () => {
    await seed();
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);
    await cancelWithRefund(4_000);
    await db.xeroCashCredit.update({ where: { id: CASH_ROW_ID }, data: { xeroDocumentId: `${P}-removed-in-xero` } });

    await expect(worker.returnCashCreditForBooking(await returnPayload())).rejects.toThrow("the return of this credit cannot be confirmed");
    expect(await slice()).toMatchObject({ heldCents: 2_000, returningCents: 4_000, generation: 1 });

    await db.memberCreditCashAllocation.update({ where: { id: (await slice()).id }, data: { heldCents: APPLIED_CENTS, returningCents: 0, xeroAllocationId: null } });
    const failure = await worker.spendCashSlicesForBooking({ bookingId: BOOKING_ID, paymentId: PAYMENT_ID, invoiceId }).catch((error: unknown) => error);
    expect((failure as { code: string }).code).toBe(refusal.XERO_CASH_CREDIT_REFUSAL_CODES.exhausted);
    expect((failure as Error).message).toContain("it was removed in Xero");
    expect(xero().creditNotes).toEqual([]);
  });

  it("records a spend Xero itself refuses as a named refusal with its reason, and mints no note", async () => {
    await seed();
    fake.lockPeriod();

    const failure = await engine.allocateAppliedCreditForBooking(BOOKING_ID).catch((error: unknown) => error);

    expect(refusal.isXeroCashCreditRefusalError(failure)).toBe(true);
    expect((failure as { code: string }).code).toBe(refusal.XERO_CASH_CREDIT_REFUSAL_CODES.spendRefused);
    expect((failure as Error).message).toContain("Xero refused to apply this credit to the invoice: The allocation date cannot be before the period lock date.");
    expect(liveCashAllocations()).toEqual([]);
    expect(xero().creditNotes).toEqual([]);
    expect((await slice()).xeroAllocationId).toBeNull();
  });

  it("makes a return wait for a card booking's running invoice operation, which allocates the slices itself", async () => {
    await seed();
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);
    await cancelWithRefund(4_000);
    const invoiceOperation = await db.xeroSyncOperation.create({
      data: {
        direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", status: "RUNNING", localModel: "Payment", localId: PAYMENT_ID,
        queueType: "BOOKING_INVOICE", idempotencyKey: `${P}-invoice-operation`, requestPayload: { queueType: "BOOKING_INVOICE", bookingId: BOOKING_ID },
      },
    });

    await expect(worker.returnCashCreditForBooking(await returnPayload())).rejects.toBeInstanceOf(serialization.XeroAppliedCreditOperationBusyError);
    expect(liveCashAllocations().map((allocation) => allocation.amountCents)).toEqual([APPLIED_CENTS]);
    expect(await slice()).toMatchObject({ heldCents: 2_000, returningCents: 4_000, generation: 1 });

    await db.xeroSyncOperation.update({ where: { id: invoiceOperation.id }, data: { status: "SUCCEEDED" } });
    await worker.returnCashCreditForBooking(await returnPayload());
    expect(liveCashAllocations().map((allocation) => allocation.amountCents)).toEqual([2_000]);
  });

  const planSlice = () =>
    db.$transaction((tx) => slices.recordPlannedCashSlices(tx, BOOKING_ID, [{ memberCreditId: LOT_ID, xeroCashCreditId: CASH_ROW_ID, amountCents: APPLIED_CENTS }]));
  const appliedRow = () => db.memberCredit.findFirstOrThrow({ where: { appliedToBookingId: BOOKING_ID, type: "BOOKING_APPLIED" } });

  it("never spends the overpayment again on a captured booking's cancelled invoice once the cancel has returned it", async () => {
    // The allocation planned its slice and stopped before Xero held it; then the member cancelled.
    await seed({ bookingStatus: "CONFIRMED", captured: true });
    await planSlice();
    await cancelWithRefund(APPLIED_CENTS, false);
    expect((await returnPayload()).clearReturnedCents).toBe(true);
    await worker.returnCashCreditForBooking(await returnPayload());
    expect(await slice()).toMatchObject({ heldCents: 0, returningCents: 0, generation: 2 });

    // The retried allocation finds every applied cent answered for by the return and its clearing note.
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);

    expect(liveCashAllocations()).toEqual([]);
    expect(overpayment().remainingCents).toBe(LOT_CENTS);
    expect(await slice()).toMatchObject({ heldCents: 0, returningCents: 0, xeroAllocationId: null });
    expect(await appliedRow()).toMatchObject({ xeroCashCreditId: CASH_ROW_ID, xeroCreditNoteId: null });
    const free = (await lots.loadFreeCreditLots(db as never, [MEMBER_ID])).get(MEMBER_ID)!.lots;
    expect(free.reduce((sum, lot) => sum + lot.remainingCents, 0)).toBe(await balance());
    expect(xero().creditNotes).toEqual([]);
  });

  it("after a captured cancel with a fee kept, plans nothing new: the return keeps the fee allocated, once", async () => {
    await seed({ bookingStatus: "CONFIRMED", captured: true });
    await planSlice();
    await cancelWithRefund(4_000, false);

    // The allocation runs before the return: it neither fails nor allocates cents on their way back.
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);
    expect(liveCashAllocations()).toEqual([]);
    expect(await slice()).toMatchObject({ heldCents: 2_000, returningCents: 4_000, generation: 1 });
    expect(await appliedRow()).toMatchObject({ xeroCashCreditId: CASH_ROW_ID });

    await worker.returnCashCreditForBooking(await returnPayload());
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);

    expect(liveCashAllocations().map((allocation) => allocation.amountCents)).toEqual([2_000]);
    expect(overpayment().remainingCents).toBe(LOT_CENTS - 2_000);
    expect(await slice()).toMatchObject({ heldCents: 2_000, returningCents: 0, generation: 2 });
  });

  it("after a captured cancel, plans what is left only from credit no overpayment backs, and leaves every other booking's plan alone", async () => {
    await seed({ bookingStatus: "CONFIRMED", captured: true });
    const left = () => db.$transaction((tx) => slices.leftToPlanAfterCapturedRestore(tx, BOOKING_ID, APPLIED_CENTS));
    // No slice, then a slice no restore names: the engine plans the whole applied amount from every lot, as before.
    await expect(left()).resolves.toEqual({ appliedCents: APPLIED_CENTS, unbackedOnly: false, answeredFor: null, hasSlices: false });
    await planSlice();
    await expect(left()).resolves.toEqual({ appliedCents: APPLIED_CENTS, unbackedOnly: false, answeredFor: null, hasSlices: true });

    await cancelWithRefund(4_000, false);

    // The overpayment lot is set aside: what it returned is free again, and must not be spent on this invoice.
    const afterCancel = await left();
    expect(afterCancel).toEqual({ appliedCents: 0, unbackedOnly: true, answeredFor: [{ memberCreditId: LOT_ID, xeroCashCreditId: CASH_ROW_ID, amountCents: 2_000 }], hasSlices: true });
  });

  it("after a captured cancel of a mixed booking with a fee kept, plans the 15.00 left from the credit note, never from the returned overpayment", async () => {
    await seed({ bookingStatus: "CONFIRMED", captured: true });
    // The member also holds 15.00 of credit-note credit, newer than the overpayment lot, so a plan
    // over every lot would reach the overpayment first.
    const noteId = fake.createCreditNote(`${P}-note`, contactId, 1_500).creditNoteID;
    const NOTE_LOT_ID = `${P}-note-lot`;
    await db.memberCredit.create({
      data: { id: NOTE_LOT_ID, memberId: MEMBER_ID, amountCents: 1_500, type: "ADMIN_ADJUSTMENT", description: "Credit note credit", xeroCreditNoteId: noteId, createdAt: new Date("2026-07-02T00:00:00.000Z") },
    });
    // The first plan drew 60.00 from the overpayment and stopped before Xero held it; the member then applied 15.00 more.
    await planSlice();
    await db.memberCredit.create({
      data: { memberId: MEMBER_ID, amountCents: -1_500, type: "BOOKING_APPLIED", description: "Applied to booking", appliedToBookingId: BOOKING_ID },
    });
    // A captured cancel restores 40.00 and keeps 20.00 of the overpayment's cents as the fee.
    await cancelWithRefund(4_000, false);
    await db.memberCredit.update({ where: { restoredFromBookingId: BOOKING_ID }, data: { createdAt: new Date("2026-07-03T00:00:00.000Z") } });
    expect(await slice()).toMatchObject({ heldCents: 2_000, returningCents: 4_000 });

    // The engine plans the 15.00 left from the credit note only: the overpayment's free cents are what the cancel returned.
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);
    expect(await db.memberCreditCashAllocation.findMany({ where: { appliedToBookingId: BOOKING_ID }, select: { memberCreditId: true, heldCents: true, returningCents: true } })).toEqual([
      { memberCreditId: LOT_ID, heldCents: 2_000, returningCents: 4_000 },
    ]);
    expect(await db.memberCreditNoteAllocation.findMany({ where: { appliedToBookingId: BOOKING_ID }, select: { memberCreditId: true, xeroCreditNoteId: true, amountCents: true } })).toEqual([
      { memberCreditId: NOTE_LOT_ID, xeroCreditNoteId: noteId, amountCents: 1_500 },
    ]);
    expect(liveCashAllocations()).toEqual([]);

    await worker.returnCashCreditForBooking(await returnPayload());
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);

    // The fee stays allocated from the overpayment, the 15.00 from its own note, and nothing is minted.
    expect(liveCashAllocations().map((allocation) => allocation.amountCents)).toEqual([2_000]);
    expect(overpayment().remainingCents).toBe(LOT_CENTS - 2_000);
    expect(xero().allocations.filter((allocation) => allocation.invoiceID === invoiceId).map((allocation) => [allocation.creditNoteID, allocation.amountCents])).toEqual([[noteId, 1_500]]);
    expect(xero().creditNotes.map((note) => note.creditNoteID)).toEqual([noteId]);
  });

  it("hands back what a captured cancel restored before the first plan, so the overpayment is never left on the cancelled invoice", async () => {
    await seed({ bookingStatus: "CONFIRMED", captured: true });
    // The member cancelled before the allocation ever planned: no slice existed for the restore to hand back.
    await cancelWithRefund(4_000, false);
    expect(await returnOperations()).toEqual([]);
    // The frozen clock dates every row alike; a real cancel's restored credit is newer than the overpayment lot, so it is used last.
    await db.memberCredit.update({ where: { restoredFromBookingId: BOOKING_ID }, data: { createdAt: new Date("2026-07-02T00:00:00.000Z") } });

    await engine.allocateAppliedCreditForBooking(BOOKING_ID);

    // The plan's slice hands the restored 40.00 back in the same transaction, and the spend leaves it to the return.
    expect(await slice()).toMatchObject({ heldCents: 2_000, returningCents: 4_000, xeroAllocationId: null });
    expect(liveCashAllocations()).toEqual([]);
    expect((await returnPayload()).clearReturnedCents).toBe(true);
    expect(await appliedRow()).toMatchObject({ xeroCashCreditId: CASH_ROW_ID, xeroCreditNoteId: null });

    await worker.returnCashCreditForBooking(await returnPayload());

    // Only the fee the club keeps stays allocated; the restored credit is backed by the overpayment again.
    expect(liveCashAllocations().map((allocation) => allocation.amountCents)).toEqual([2_000]);
    expect(overpayment().remainingCents).toBe(LOT_CENTS - 2_000);
    expect(await slice()).toMatchObject({ heldCents: 2_000, returningCents: 0, generation: 2 });
    const free = (await lots.loadFreeCreditLots(db as never, [MEMBER_ID])).get(MEMBER_ID)!.lots;
    expect(free.reduce((sum, lot) => sum + lot.remainingCents, 0)).toBe(await balance());
    expect(xero().creditNotes).toEqual([]);
  });

  it("allocates the same amount again after a full return as a new request, never a replay of the removed one", async () => {
    await seed({ bookingStatus: "CONFIRMED" });
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);
    await db.$transaction((tx) =>
      memberCredit.giveBackAppliedCredit({ memberId: MEMBER_ID, bookingId: BOOKING_ID, giveBackCentsOf: (applied) => applied, description: "Given back", format: CLUB_FORMAT_TEST }, tx),
    );
    expect((await returnPayload()).clearReturnedCents).toBe(false);
    await worker.returnCashCreditForBooking(await returnPayload());
    expect(liveCashAllocations()).toEqual([]);

    await db.$transaction((tx) => slices.recordPlannedCashSlices(tx, BOOKING_ID, [{ memberCreditId: LOT_ID, xeroCashCreditId: CASH_ROW_ID, amountCents: APPLIED_CENTS }]));
    await worker.spendCashSlicesForBooking({ bookingId: BOOKING_ID, paymentId: PAYMENT_ID, invoiceId });

    expect(liveCashAllocations().map((allocation) => allocation.amountCents)).toEqual([APPLIED_CENTS]);
    expect(await slice()).toMatchObject({ heldCents: APPLIED_CENTS, generation: 2 });
    expect(overpayment().remainingCents).toBe(LOT_CENTS - APPLIED_CENTS);
  });

  it("fails a return Xero refuses for a locked period with the owner's words, and holds every clearing note until it succeeds", async () => {
    await seed();
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);
    await cancelWithRefund(4_000);
    const clearingNote = () =>
      notes.createXeroCreditNoteForModification({ bookingId: BOOKING_ID, refundAmountCents: PRICE_CENTS - 2_000, clearsUnpaidInvoice: true, format: CLUB_FORMAT_TEST });

    // Still on its way: the note waits.
    await expect(clearingNote()).rejects.toBeInstanceOf(serialization.XeroAppliedCreditOperationBusyError);

    fake.lockPeriod();
    const failure = await worker.returnCashCreditForBooking(await returnPayload()).catch((error: unknown) => error);
    expect(refusal.isXeroCashCreditRefusalError(failure)).toBe(true);
    expect((failure as Error).message).toBe(PERIOD_LOCKED);
    expect((failure as { code: string }).code).toBe(refusal.XERO_CASH_CREDIT_REFUSAL_CODES.returnPeriodLocked);
    expect(liveCashAllocations().map((allocation) => allocation.amountCents)).toEqual([APPLIED_CENTS]);
    expect(await slice()).toMatchObject({ heldCents: 2_000, returningCents: 4_000, generation: 1 });

    // As the outbox records it: FAILED, with the message finance reads.
    const [operation] = await returnOperations();
    await db.xeroSyncOperation.update({ where: { id: operation!.id }, data: { status: "FAILED", lastErrorMessage: PERIOD_LOCKED, lastErrorCode: refusal.XERO_CASH_CREDIT_REFUSAL_CODES.returnPeriodLocked } });
    for (let attempt = 0; attempt < 2; attempt++) {
      const held = await clearingNote().catch((error: unknown) => error);
      expect((held as Error).message).toContain("Credit note held");
      expect((held as Error).message).toContain(PERIOD_LOCKED);
    }
    expect(xero().creditNotes).toEqual([]);
    // The finance queue flags the document, in the same words, with the operation to retry.
    const flagged = (await cashQueue.listXeroCashCreditQueue(db)).rows.find((row) => row.id === CASH_ROW_ID)!;
    expect(flagged.problems).toEqual([{ kind: "RETURN_FAILED", bookingId: BOOKING_ID, cents: 4_000, message: PERIOD_LOCKED, operationId: operation!.id }]);

    // Finance unlocks the period and retries: the return goes through and the note may proceed.
    fake.lockPeriod(false);
    await worker.returnCashCreditForBooking(await returnPayload());
    await db.xeroSyncOperation.update({ where: { id: operation!.id }, data: { status: "SUCCEEDED" } });
    expect((await cashQueue.listXeroCashCreditQueue(db)).rows.find((row) => row.id === CASH_ROW_ID)!.problems).toEqual([]);
    await expect(serialization.findUnfinishedCashCreditReturn(PAYMENT_ID, db)).resolves.toBeNull();
    expect(liveCashAllocations().map((allocation) => allocation.amountCents)).toEqual([2_000]);
  });

  /**
   * A capacity cancel raises no clearing note, so removing the allocation would
   * leave the cancelled invoice owing the returned cents. The return clears them
   * itself; the note it queues is what closes the invoice again.
   */
  async function returnAndClear(expectedCleared: number) {
    expect(await returnPayload()).toMatchObject({ bookingId: BOOKING_ID, clearReturnedCents: true });
    await worker.returnCashCreditForBooking(await returnPayload());
    expect(liveCashAllocations()).toEqual([]);
    expect(overpayment().remainingCents).toBe(LOT_CENTS);
    expect(invoice().amountDueCents).toBe(expectedCleared);

    const [operation] = await returnOperations();
    await db.xeroSyncOperation.update({ where: { id: operation!.id }, data: { status: "SUCCEEDED" } });
    const [clearing] = await db.xeroSyncOperation.findMany({ where: { localModel: "Booking", localId: BOOKING_ID, queueType: "MODIFICATION_CREDIT_NOTE" } });
    const payload = clearing!.requestPayload as { refundAmountCents: number; clearsUnpaidInvoice: true; reviewTaskId: string };
    expect(payload).toMatchObject({ refundAmountCents: expectedCleared, clearsUnpaidInvoice: true });
    await notes.createXeroCreditNoteForModification({ bookingId: BOOKING_ID, ...payload, format: CLUB_FORMAT_TEST });
    expect(invoice()).toMatchObject({ status: "PAID", amountDueCents: 0 });
  }

  it("returns what a late bank transfer's capacity cancel restores, and clears the invoice the return reopens", async () => {
    await seed({ lodgeId: FULL_LODGE_ID });
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);
    const cashCents = PRICE_CENTS - APPLIED_CENTS;
    fake.payInvoice(`${P}-transfer`, invoiceId, cashCents);
    expect(invoice().status).toBe("PAID");

    const paid = { invoiceID: invoiceId, status: "PAID", amountPaid: cashCents / 100, payments: [{ paymentID: `${P}-xpay`, amount: cashCents / 100 }] } as unknown as Invoice;
    await paidEffects.syncInternetBankingPaymentsForPaidInvoice(paid, [PAYMENT_ID], CLUB_FORMAT_TEST);

    expect((await db.booking.findUniqueOrThrow({ where: { id: BOOKING_ID } })).status).toBe("CANCELLED");
    expect(await slice()).toMatchObject({ heldCents: 0, returningCents: APPLIED_CENTS });
    // The restored credit, and the transfer minted as credit.
    expect(await balance()).toBe(LOT_CENTS + cashCents);
    await returnAndClear(APPLIED_CENTS);
    expect(await balance()).toBe(LOT_CENTS + cashCents);
  });

  // ALP-1131 (ALP-1162): the settle reads what the app allocated beside an invoice Xero has already answered for.
  describe("a return that finishes while the invoice is being read", () => {
    /** 60.00 of credit and a 90.00 transfer, settled by the REAL inbound sync, then cancelled by the REAL cancel with everything given back. */
    async function paidThenCancelledInFull() {
      await seed();
      await engine.allocateAppliedCreditForBooking(BOOKING_ID);
      fake.payInvoice(`${P}-transfer`, invoiceId, PRICE_CENTS - APPLIED_CENTS);
      await sync();
      expect((await db.booking.findUniqueOrThrow({ where: { id: BOOKING_ID } })).status).toBe("PAID");
      const cancellation = await import("@/lib/cancellation");
      const policy = vi.spyOn(cancellation, "loadCancellationPolicy").mockResolvedValue([{ daysBeforeStay: 0, refundPercentage: 100, creditRefundPercentage: 100 }]);
      // The cancel wakes the outbox unawaited; the return it queues runs where the case says instead.
      const wake = vi.spyOn(await import("@/lib/xero-operation-outbox"), "kickQueuedXeroOutboxOperationsIfConnected").mockResolvedValue(undefined as never);
      try {
        const { cancelBooking } = await import("@/lib/booking-cancel");
        expect((await cancelBooking(BOOKING_ID, MEMBER_ID, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "credit")).status).toBe(200);
      } finally {
        policy.mockRestore();
        wake.mockRestore();
      }
      expect(await slice()).toMatchObject({ heldCents: 0, returningCents: APPLIED_CENTS });
    }
    const sync = async () => {
      const { reconcileXeroInvoice } = await import("@/lib/xero-inbound/invoice");
      return reconcileXeroInvoice(invoiceId, CLUB_FORMAT_TEST, { skipSubscriptionRefresh: true });
    };
    const receipts = async () =>
      (await db.paymentTransaction.findMany({ where: { paymentId: PAYMENT_ID }, orderBy: [{ amountCents: "asc" }, { id: "asc" }], select: { amountCents: true, status: true } }));

    it("MUTATION RETURN DURING READ: the credit Xero still listed is not read as a second transfer, so nothing is owed and no receipt is written", async () => {
      await paidThenCancelledInFull();
      const returned = vi.fn(async () => worker.returnCashCreditForBooking(await returnPayload()));
      install(undefined, returned);
      await sync();
      expect(returned).toHaveBeenCalledTimes(1);
      expect(await slice()).toMatchObject({ heldCents: 0, returningCents: 0 });
      expect(await db.manualRefundTask.findMany({ where: { bookingId: BOOKING_ID }, select: { amountCents: true, reason: true } })).toEqual([]);
      expect(await receipts()).toEqual([{ amountCents: PRICE_CENTS - APPLIED_CENTS, status: "REFUNDED" }]);
      expect((await db.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID } })).amountCents).toBe(PRICE_CENTS - APPLIED_CENTS);
      expect(await db.bookingEvent.count({ where: { bookingId: BOOKING_ID, reason: IB_LATE_CASH_UNPROVED_EVENT_REASON } })).toBe(0);
    });
  });

  it("serialises the planner against the receipt stamp, spends the stamped lot, and returns it on cancellation", async () => {
    await seed({ lodgeId: FULL_LODGE_ID, receipt: true });
    const operation = await db.xeroSyncOperation.findFirstOrThrow({ where: { localId: LOT_ID, queueType: "OWN_MONEY_OVERPAYMENT" } });
    const { claimXeroSyncOperationToRunning } = await import("@/lib/xero-operation-claim");
    const { readOwnMoneyOverpaymentPayload } = await import("@/lib/own-money-overpayment-payload");
    const { createOwnMoneyOverpayment } = await import("@/lib/xero-own-money-overpayment");
    const claim = await claimXeroSyncOperationToRunning(operation.id, { direction: "OUTBOUND" });
    let planning: Promise<unknown> | undefined;
    let stamping: Promise<void> | undefined;
    try {
      await db.$transaction(async (tx) => {
        await memberCredit.lockMemberCreditLedger(MEMBER_ID, tx);
        const pid = await backendPid(tx);
        planning = engine.allocateAppliedCreditForBooking(BOOKING_ID).catch((error: unknown) => error);
        await untilBlockedBy(db, [pid]);
        stamping = createOwnMoneyOverpayment({ syncOperation: claim!, payload: readOwnMoneyOverpaymentPayload(operation.requestPayload)! });
        await untilBlockedBy(db, [pid], 2);
      }, { timeout: 30_000 });
    } finally {
      await stamping;
    }
    expect(await planning).toMatchObject({ message: expect.stringContaining("still being recorded") });
    overpaymentId = xero().bankTransactions[0]!.overpaymentID;
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);
    expect(overpayment().remainingCents).toBe(LOT_CENTS - APPLIED_CENTS);
    const cashCents = PRICE_CENTS - APPLIED_CENTS;
    fake.payInvoice(`${P}-transfer`, invoiceId, cashCents);
    const paid = { invoiceID: invoiceId, status: "PAID", amountPaid: cashCents / 100, payments: [{ paymentID: `${P}-xpay`, amount: cashCents / 100 }] } as unknown as Invoice;
    await paidEffects.syncInternetBankingPaymentsForPaidInvoice(paid, [PAYMENT_ID], CLUB_FORMAT_TEST);
    expect((await db.booking.findUniqueOrThrow({ where: { id: BOOKING_ID } })).status).toBe("CANCELLED");
    await worker.returnCashCreditForBooking(await returnPayload());
    expect(overpayment().remainingCents).toBe(LOT_CENTS);
    expect(liveCashAllocations()).toEqual([]);
    expect(xero().cashCredits).toHaveLength(1);
    expect(xero().creditNotes).toEqual([]);
  });

  it("returns what a card settlement's capacity cancel restores, and clears the invoice the return reopens", async () => {
    stripeRaceHooks.refund = async () => { throw new Error("offline provider double; the refund stays queued"); };
    await seed({ lodgeId: FULL_LODGE_ID, card: true });
    await engine.allocateAppliedCreditForBooking(BOOKING_ID);
    const cardCents = PRICE_CENTS - APPLIED_CENTS;
    fake.payInvoice(`${P}-card`, invoiceId, cardCents);

    await reconciliation.markBookingPaymentSucceeded({ bookingId: BOOKING_ID, paymentIntentId: `pi_${P}`, amountCents: cardCents, paymentMethodId: null, format: CLUB_FORMAT_TEST });

    expect((await db.booking.findUniqueOrThrow({ where: { id: BOOKING_ID } })).status).toBe("CANCELLED");
    expect(await slice()).toMatchObject({ heldCents: 0, returningCents: APPLIED_CENTS });
    expect(await balance()).toBe(LOT_CENTS);
    await returnAndClear(APPLIED_CENTS);
  });
});
