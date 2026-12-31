/**
 * Real-PostgreSQL proof of `INV-INT-058` over EVERY held kind (ALP-1198): a
 * create that got no clear answer, whichever way it ended (`UNCLEAR_ENDINGS`,
 * ALP-1270), followed to its end for both answers an officer can give. Each row of the table proves, whichever it was:
 *
 * - nothing the app queues by itself sends the document again while it is held;
 * - the words on the failed row name an exit the app then allows;
 * - that exit leaves one document of the right cents, in Xero and on the app's
 *   own record;
 * - queueing it once more afterwards sends nothing, and nothing is left waiting;
 * - what comes next is an ordinary document's: the member pays, credit is
 *   applied or spent, the price changes, wherever that can happen to the kind.
 *
 * Contacts are left out on purpose. They are made inline, never queued, so none
 * is held: Xero refuses a second live contact of the same name, and the app
 * then takes the one that is there.
 *
 * REAL: the enqueues, both workers, the officer's Retry and the Resolve route.
 * FAKED: Xero itself (`XeroFake`), whose answer to one write is lost, and which
 * then forgets its idempotency keys.
 *
 * Ordinary Vitest runs skip the whole file. It owns its `race-1198k-` rows.
 */
import { describe, expect, it, vi } from "vitest";
import type { XeroSyncOperation } from "@prisma/client";
import { ENVIRONMENT_ROLE_ENV_VAR } from "@/lib/environment-role-declaration";
import { explainXeroFailure } from "@/lib/xero-failure-explanation";
import { UNCLEAR_ENDINGS, type LostAnswer } from "./support/unanswered-xero-session";
import { unansweredCreatesHarness } from "./support/unanswered-creates-harness";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("@/lib/schedule-after-response", async () => (await import("./support/after-response-double")).afterResponseDouble());
// Stripe is not in the proof: the charge's day is known.
vi.mock("@/lib/stripe-capture-date", async (actual) => ({ ...((await actual()) as typeof import("@/lib/stripe-capture-date")), readStripeCaptureDocumentDate: async () => "2026-06-20" }));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const P = "race-1198k";
let h: ReturnType<typeof unansweredCreatesHarness>;

/** One held kind: how the app comes to make it, and how an officer settles it. */
interface HeldKind {
  name: string;
  /** What must be there before it is queued. */
  seed(): Promise<void>;
  /** The app's own way to queue it, pressed again and again. */
  queue(): Promise<unknown>;
  /** The write whose answer is lost. */
  lost: Parameters<ReturnType<typeof unansweredCreatesHarness>["xero"]["loseNext"]>[0];
  /** Every document of this kind Xero holds, in cents, and what there must be of it at the end. */
  documents(): number[];
  cents: number;
  /** The words the officer reads on the failed row. */
  says: RegExp;
  /** How they settle it when it IS in Xero; when it is not, Retry, unless `missing` says otherwise. "retry": the app looks first, so the way out is the same for both answers. */
  found: "resolve" | "resolve with its number" | "void, then retry" | "retry";
  /** What the words ask them to do in Xero first, when it is there. */
  inXero?(): void;
  /** Its Retry is refused, so when it is not there they raise it in Xero by hand, then resolve with its number. */
  missing?(): void;
  /** What differs where the worker died instead: its row can be left saying more, or less, than one that failed. */
  workerDied?: Partial<Pick<HeldKind, "says" | "found">>;
  /** Resolve would strand it, so it is refused and leaves no mark. */
  resolveRefused?: RegExp;
  /** The app's own record once it is settled. */
  recorded?(answer: LostAnswer): Promise<void>;
  /** What happens to it later, the same whichever answer settled it: paid, credit applied or spent, the price changed. */
  after?(answer: LostAnswer): Promise<void>;
}

const DAY = new Date("2026-06-01T00:00:00.000Z");
const YEAR_END = new Date("2027-03-31T00:00:00.000Z");

/** The member's contact in Xero, linked, as it is once any invoice of theirs is raised. */
async function linkedContact(): Promise<string> {
  const contact = h.fake.createContact("contact", "Una Swered").contactID;
  await h.prisma.member.update({ where: { id: h.MEMBER }, data: { xeroContactId: contact } });
  return contact;
}

/** An issued subscription invoice the member owes. */
async function subscriptionInvoice(cents: number): Promise<{ subscriptionId: string; invoiceId: string }> {
  const invoiceId = h.fake.createInvoice("subscription", await linkedContact(), cents).invoiceID;
  const subscriptionId = `${P}-subscription`;
  await h.prisma.memberSubscription.create({ data: { id: subscriptionId, memberId: h.MEMBER, seasonYear: 2026, status: "UNPAID", xeroInvoiceId: invoiceId, xeroInvoiceNumber: `INV-${P}` } });
  return { subscriptionId, invoiceId };
}

/** A paid booking whose 200 dollar invoice is in Xero. */
async function invoicedBooking(source: "STRIPE" | "INTERNET_BANKING" = "INTERNET_BANKING") {
  const invoiceId = h.fake.createInvoice("booking", await linkedContact(), 20_000).invoiceID;
  await h.bookingOfTwoNights(h.BOOKING, 20_000, { status: "PAID" });
  await h.prisma.payment.create({ data: { id: h.PAYMENT, bookingId: h.BOOKING, amountCents: 20_000, source, status: "SUCCEEDED", xeroInvoiceId: invoiceId } });
  return invoiceId;
}

/** An edit that took `cents` off the booking. */
async function edit(cents: number) {
  await h.prisma.bookingModification.create({ data: { id: `${P}-edit`, bookingId: h.BOOKING, memberId: h.MEMBER, modificationType: "GUEST_REMOVE", previousData: {}, newData: {}, priceDiffCents: -cents } });
}

const credit = (cents: number, data: { type: "CANCELLATION_REFUND" | "BOOKING_MODIFICATION_REFUND" | "ADMIN_ADJUSTMENT"; sourceBookingId?: string; sourceBookingModificationId?: string }) =>
  h.prisma.memberCredit.create({ data: { id: `${P}-credit`, memberId: h.MEMBER, amountCents: cents, description: "Held note", ...data } });
const creditIsBackedByItsNote = async () =>
  expect((await h.prisma.memberCredit.findUniqueOrThrow({ where: { id: `${P}-credit` } })).xeroCreditNoteId).toBe(h.fake.snapshot().creditNotes.at(-1)!.creditNoteID);

async function ageUpCredit() {
  const { subscriptionId, invoiceId } = await subscriptionInvoice(12_000);
  const type = await h.prisma.membershipType.findFirstOrThrow({ where: { key: "FULL" } });
  await h.prisma.membershipSubscriptionCharge.create({
    data: {
      id: `${P}-charge`, idempotencyKey: `${P}-charge`, seasonYear: 2026, source: "ANNUAL_BATCH", status: "EMAILED", membershipTypeId: type.id, membershipTypeKey: type.key, membershipTypeName: type.name, billingBasis: "PER_MEMBER", prorationRule: "NONE",
      annualAmountCents: 12_000, chargedAmountCents: 12_000, coveredMonths: 12, decisionDate: DAY, coverageStart: DAY, coverageEnd: YEAR_END,
      recipientMemberId: h.MEMBER, recipientName: "Una Swered", recipientEmail: `${h.MEMBER}@example.invalid`, dueDays: 30, invoiceReference: `${P}-charge`, xeroInvoiceId: invoiceId,
    },
  });
  await h.prisma.memberSubscriptionAgeUpAdjustment.create({
    data: {
      id: `${P}-adjustment`, memberSubscriptionId: subscriptionId, memberId: h.MEMBER, seasonYear: 2026, ageUpDate: DAY, kind: "CREDIT", fromAgeTier: "YOUTH", toAgeTier: "ADULT",
      coveredMonths: 10, fromAnnualCents: 9_000, toAnnualCents: 6_000, amountCents: 2_500, description: "Moved to a cheaper age group", seasonChargeId: `${P}-charge`,
    },
  });
}
const adjustmentId = `${P}-adjustment`;
/** As the billing confirm queues it. */
async function queueAgeUpCredit() {
  const { startXeroSyncOperation } = await import("@/lib/xero-sync");
  const { buildAgeUpCreditPayload } = await import("@/lib/age-up-credit-payload");
  const { ageUpCreditIdempotencyKey } = await import("@/lib/subscription-age-up-billing");
  const key = ageUpCreditIdempotencyKey(adjustmentId);
  return startXeroSyncOperation({
    direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "MemberSubscriptionAgeUpAdjustment", localId: adjustmentId, status: "PENDING",
    idempotencyKey: key, correlationKey: key, requestPayload: buildAgeUpCreditPayload(adjustmentId),
  });
}
/** The season invoice is reduced once, and the credit is finished. */
const ageUpCreditOnInvoice = async () => {
  expect([h.noteCents(), h.allocationCents()]).toEqual([[2_500], [2_500]]);
  expect(await h.prisma.memberSubscriptionAgeUpAdjustment.findUniqueOrThrow({ where: { id: adjustmentId } })).toMatchObject({ status: "CREDITED_ON_INVOICE", xeroCreditNoteId: h.fake.snapshot().creditNotes[0]!.creditNoteID });
};

async function cancellationRequest() {
  await h.prisma.membershipCancellationRequest.create({ data: { id: `${P}-request`, requestedByMemberId: h.MEMBER, participants: { create: { id: `${P}-participant`, memberId: h.MEMBER } } } });
}
/** The season's 120 dollar charge, confirmed and not invoiced yet. */
async function confirmedCharge() {
  await linkedContact();
  const subscriptionId = `${P}-subscription`;
  await h.prisma.memberSubscription.create({ data: { id: subscriptionId, memberId: h.MEMBER, seasonYear: 2026, status: "NOT_INVOICED" } });
  const type = await h.prisma.membershipType.findFirstOrThrow({ where: { key: "FULL" } });
  await h.prisma.membershipSubscriptionCharge.create({
    data: {
      id: `${P}-charge`, idempotencyKey: `${P}-charge`, seasonYear: 2026, source: "ANNUAL_BATCH", status: "QUEUED", membershipTypeId: type.id, membershipTypeKey: type.key, membershipTypeName: type.name, billingBasis: "PER_MEMBER", prorationRule: "NONE",
      annualAmountCents: 12_000, chargedAmountCents: 12_000, coveredMonths: 12, decisionDate: DAY, coverageStart: DAY, coverageEnd: YEAR_END, recipientMemberId: h.MEMBER, recipientName: "Una Swered", recipientEmail: `${h.MEMBER}@example.invalid`, dueDays: 30,
      invoiceReference: `${P}-charge`, xeroAccountCode: "203", coverage: { create: { subscriptionId, memberId: h.MEMBER, memberName: "Una Swered" } },
    },
  });
}
const queueSubscriptionInvoice = async () => (await import("@/lib/xero-subscription-invoices")).enqueueMembershipSubscriptionChargeOperation(`${P}-charge`);

const queueMembershipCancellation = () =>
  h.outbox.enqueueXeroMembershipCancellationCreditNoteOperation({ subscriptionId: `${P}-subscription`, requestId: `${P}-request`, participantId: `${P}-participant` });

/** What they owe back on a paid 200 dollar booking, handed back by bank transfer. */
async function refundedByBank(cents: number) {
  await invoicedBooking();
  await h.prisma.payment.update({ where: { id: h.PAYMENT }, data: { refundedAmountCents: cents, status: "PARTIALLY_REFUNDED" } });
}
const queueRefundRequestNote = async () => {
  const { enqueueXeroRefundRequestCreditNoteOperation } = await import("@/lib/xero-refund-request-credit-note-outbox");
  return enqueueXeroRefundRequestCreditNoteOperation({ paymentId: h.PAYMENT, refundRequestId: `${P}-refund-request`, amountCents: 4_500 });
};
const refundNoteOnRecord = async () =>
  expect(await h.prisma.xeroObjectLink.findMany({ where: { localModel: "Payment", localId: h.PAYMENT, xeroObjectType: "CREDIT_NOTE", active: true }, select: { xeroObjectId: true } })).toEqual([{ xeroObjectId: h.fake.snapshot().creditNotes[0]!.creditNoteID }]);

/** The combined invoice of a group that has not changed since it was asked for. */
let settlement: Awaited<ReturnType<typeof h.groupSettlement>>;

/** A card payment of 80 dollars that landed on a cancelled booking, and that the club kept. */
const KEPT = { manualRefundTaskId: `${P}-kept`, paymentIntentId: `${P}-late-intent`, capturedCents: 8_000 };
async function keptLateCapture() {
  const contact = await linkedContact();
  await h.bookingOfTwoNights(h.BOOKING, 20_000, { status: "CANCELLED" });
  await h.prisma.payment.create({ data: { id: h.PAYMENT, bookingId: h.BOOKING, amountCents: 20_000, source: "STRIPE", status: "FAILED" } });
  await h.prisma.paymentTransaction.create({ data: { id: `${P}-capture`, paymentId: h.PAYMENT, kind: "ADDITIONAL", source: "STRIPE", status: "SUCCEEDED", amountCents: 8_000, stripePaymentIntentId: KEPT.paymentIntentId } });
  await h.prisma.manualRefundTask.create({
    data: { id: KEPT.manualRefundTaskId, bookingId: h.BOOKING, paymentId: h.PAYMENT, kind: "DELETED_BOOKING_LATE_CAPTURE", status: "DISMISSED", lateCaptureApprovalIntentId: KEPT.paymentIntentId, amountCents: 8_000, reason: "Paid after it was cancelled", completedAt: DAY, note: "kept" },
  });
  return contact;
}
const queueKeptLateCapture = async () => {
  const { enqueueXeroKeptLateCaptureInvoiceOperation } = await import("@/lib/xero-kept-late-capture-invoice");
  return h.prisma.$transaction((store) => enqueueXeroKeptLateCaptureInvoiceOperation({ ...KEPT, bookingId: h.BOOKING, capturedOn: "2026-06-20", store }));
};

/** A 50 dollar card refund that failed after its credit note was raised, so an invoice puts the money back. */
async function failedCardRefund() {
  await invoicedBooking("STRIPE");
  h.fake.payInvoice("card", h.fake.snapshot().invoices[0]!.invoiceID, 20_000);
}
const queueReversal = async () => {
  const { enqueueCardRefundReversalInvoiceOperation } = await import("@/lib/xero-card-refund-reversal-invoice");
  return h.prisma.$transaction((store) => enqueueCardRefundReversalInvoiceOperation({ paymentId: h.PAYMENT, bookingId: h.BOOKING, closeTaskId: `${P}-close`, amountCents: 5_000, closedOn: "2026-06-20", store }));
};
/** The Stripe payment is on the invoice once, whoever recorded it. */
const paidByCard = (payments: number[]) => async () => expect(h.paymentCents()).toEqual(payments);
const cardPaymentByHand = (cents: number) => () => { h.fake.payInvoice("by-hand", h.fake.snapshot().invoices.at(-1)!.invoiceID, cents); };

/** An extra of 100 dollars the group's organiser was invoiced for, and what a change to the booking takes off it. */
async function organiserExtra() {
  await invoicedBooking();
  h.fake.createInvoice("extra", h.contact(), 10_000);
}
const extraInvoiceId = () => h.fake.snapshot().invoices[1]!.invoiceID;
/** As the change reserves it: one row for the key, never a second. */
const queueOrganiserExtra = (purpose: "waive" | "refund", amountCents: number) => async () => {
  const { startXeroSyncOperation } = await import("@/lib/xero-sync");
  const key = `organiser-extra:${h.BOOKING}:change:${purpose}:${extraInvoiceId()}`;
  if (await h.prisma.xeroSyncOperation.findFirst({ where: { correlationKey: key } })) return null;
  return startXeroSyncOperation({
    direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Booking", localId: h.BOOKING, status: "PENDING", idempotencyKey: key, correlationKey: key,
    requestPayload: { queueType: "ORGANISER_EXTRA_ADJUSTMENT", bookingId: h.BOOKING, scopeId: "change", modificationId: null, invoiceId: extraInvoiceId(), amountCents, purpose, cashAtPlanCents: 0, refundPercentage: 100, ...(purpose === "refund" ? { handBackTaskId: `${P}-hand-back` } : {}) },
  });
};
async function organiserPaidBack() {
  await organiserExtra();
  h.fake.payInvoice("extra-paid", extraInvoiceId(), 10_000);
  await h.prisma.manualRefundTask.create({ data: { id: `${P}-hand-back`, bookingId: h.BOOKING, paymentId: h.PAYMENT, kind: "CANCELLED_BOOKING_HAND_BACK", status: "COMPLETED", amountCents: 3_000, reason: "Return to the organiser", completedAt: DAY, note: "Paid back" } });
}

const onItsInvoice = (cents: number, invoice = 0) => () => {
  const { invoices, creditNotes } = h.fake.snapshot();
  h.fake.allocate("by-hand", creditNotes[0]!.creditNoteID, invoices[invoice]!.invoiceID, cents);
};

/** The booking's payment, as the page and the hold check read it. */
const bookingPayment = () => h.prisma.payment.findUniqueOrThrow({ where: { id: h.PAYMENT }, include: { booking: true } });
const lastInvoiceId = () => h.fake.snapshot().invoices.at(-1)!.invoiceID;
/** The app's payment names the booking's one invoice, so every later step meets an ordinary linked invoice. */
const bookingInvoiceOnRecord = async () => {
  expect((await bookingPayment()).xeroInvoiceId).toBe(h.fake.snapshot().invoices[0]!.invoiceID);
  expect(await h.prisma.xeroObjectLink.findMany({ where: { localModel: "Payment", localId: h.PAYMENT, role: "PRIMARY_INVOICE", active: true }, select: { xeroObjectId: true } })).toEqual([{ xeroObjectId: h.fake.snapshot().invoices[0]!.invoiceID }]);
};
const bookingIsPaid = async () => expect(await bookingPayment()).toMatchObject({ status: "SUCCEEDED", booking: { status: "PAID" } });
/** Forty dollars of credit goes on the booking's invoice once, and the allocation is finished. */
async function creditApplied() {
  const before = h.allocationCents();
  const note = await h.creditIsApplied(4_000);
  expect(h.allocationCents()).toEqual([...before, 4_000]);
  expect(h.fake.snapshot().allocations.at(-1)).toMatchObject({ creditNoteID: note, invoiceID: h.fake.snapshot().invoices[0]!.invoiceID });
}
/** The booking's price rises by 100 dollars, and exactly that is billed, on one more invoice. */
async function priceRises() {
  const before = h.invoiceCents();
  await h.priceChanges((await bookingPayment()).booking.finalPriceCents + 10_000);
  expect(h.invoiceCents()).toEqual([...before, 10_000]);
}
/** The member spends the credit on their next stay, from the one note that backs it. */
const creditSpent = (cents: number) => async () => {
  const id = `${P}-next`;
  const invoiceId = h.fake.createInvoice("next", h.contact(), 20_000).invoiceID;
  await h.bookingOfTwoNights(id, 20_000);
  await h.prisma.payment.create({ data: { id: `${id}-payment`, bookingId: id, amountCents: 20_000, source: "INTERNET_BANKING", status: "PENDING", xeroInvoiceId: invoiceId } });
  await h.prisma.memberCredit.create({ data: { memberId: h.MEMBER, amountCents: -cents, type: "BOOKING_APPLIED", description: "Applied", appliedToBookingId: id } });
  await h.outbox.enqueueXeroAppliedCreditAllocationOperation(id);
  await h.runWorkers();
  expect(h.fake.snapshot().allocations).toEqual([expect.objectContaining({ creditNoteID: h.fake.snapshot().creditNotes[0]!.creditNoteID, invoiceID: invoiceId, amountCents: cents })]);
};

const extraInvoiceLinks = () => h.prisma.xeroObjectLink.findMany({ where: { localModel: "BookingModification", localId: `${P}-edit`, active: true }, select: { xeroObjectType: true, xeroObjectId: true }, orderBy: { xeroObjectType: "asc" } });
const entranceFeeOnRecord = async () =>
  expect(await h.prisma.xeroObjectLink.findMany({ where: { localModel: "Member", localId: h.MEMBER, xeroObjectType: "INVOICE", active: true }, select: { xeroObjectId: true } })).toEqual([{ xeroObjectId: lastInvoiceId() }]);
const subscriptionIsPaid = async () =>
  expect(await h.prisma.memberSubscription.findFirstOrThrow({ where: { memberId: h.MEMBER, seasonYear: 2026 } })).toMatchObject({ status: "PAID", xeroInvoiceId: lastInvoiceId() });

const applied = (cents: number[]) => async () => expect(h.allocationCents()).toEqual(cents);

const BOOKING_INVOICE_STEPS = /^Check Xero for the invoice first\. If it is there, use “Resolve \(fixed in Xero\)” and give its number: the app then links it to the booking, and picks up any payment on it\. If it is not there, press Retry/;
const INVOICE_STEPS = /^Check Xero for the invoice first\. If it is there, use “Resolve \(fixed in Xero\)”, with its number where that is asked\. .*first record on it in Xero any money already taken.*If it is not there, press Retry/;
const EXTRA_INVOICE_STEPS = /^Retry is refused where this invoice may already be in Xero.* press Mark non-replayable .*raise by hand only what is missing.*“Resolve \(fixed in Xero\)” asks for the invoice's number/;
const CHECK_THEN_RESOLVE = /Check Xero for the credit note first\. If it is there, .*Resolve \(fixed in Xero\)/;
const CHECK_THEN_NUMBER = /Check Xero for the credit note first\. If it is there, .*Resolve \(fixed in Xero\).* give its number/;
const JUST_RETRY = /^Press Retry in background\. The app looks/;

const HELD: HeldKind[] = [
  {
    name: "a booking's invoice",
    seed: () => h.internetBankingBooking(20_000),
    queue: () => h.outbox.enqueueXeroBookingInvoiceOperation(h.BOOKING, { invoiceEmailDelivery: null }),
    lost: "createInvoices", documents: () => h.invoiceCents(), cents: 20_000, says: BOOKING_INVOICE_STEPS, found: "resolve with its number", recorded: bookingInvoiceOnRecord,
    after: async () => { await creditApplied(); await h.memberPays(lastInvoiceId(), 16_000); await bookingIsPaid(); await priceRises(); },
  },
  {
    name: "a booking's invoice the member paid before anyone settled it",
    seed: () => h.internetBankingBooking(20_000),
    queue: () => h.outbox.enqueueXeroBookingInvoiceOperation(h.BOOKING, { invoiceEmailDelivery: null }),
    lost: "createInvoices", documents: () => h.invoiceCents(), cents: 20_000, says: BOOKING_INVOICE_STEPS, found: "resolve with its number",
    inXero: () => { h.fake.payInvoice("member", lastInvoiceId(), 20_000); }, recorded: bookingInvoiceOnRecord,
    after: async (answer) => { if (answer === "never-arrived") await h.memberPays(lastInvoiceId(), 20_000); await bookingIsPaid(); await priceRises(); },
  },
  {
    name: "the card payment on a booking's invoice",
    seed: async () => {
      await linkedContact();
      await h.bookingOfTwoNights(h.BOOKING, 20_000, { status: "PAID" });
      await h.prisma.payment.create({ data: { id: h.PAYMENT, bookingId: h.BOOKING, amountCents: 20_000, source: "STRIPE", status: "SUCCEEDED" } });
    },
    queue: () => h.outbox.enqueueXeroBookingInvoiceOperation(h.BOOKING, { invoiceEmailDelivery: null }),
    lost: "createPayment", documents: () => h.paymentCents(), cents: 20_000, says: /already in Xero.*Check the invoice.*Resolve.*Retry/, found: "resolve",
    // The invoice's id was already on the row: whatever run comes next links it, and looks on it for the payment.
    workerDied: { says: /^The app already has the number of this booking's invoice.*Press Retry in background/, found: "retry" },
    recorded: async () => { expect(h.invoiceCents()).toEqual([20_000]); await bookingInvoiceOnRecord(); }, after: priceRises,
  },
  {
    name: "a booking change's extra invoice",
    seed: async () => { await invoicedBooking(); await h.reprice(30_000); await h.prisma.bookingModification.create({ data: { id: `${P}-edit`, bookingId: h.BOOKING, memberId: h.MEMBER, modificationType: "BATCH_MODIFY", previousData: {}, newData: {}, priceDiffCents: 10_000 } }); },
    queue: async () => {
      const { enqueueXeroSupplementaryInvoiceOperation } = await import("@/lib/xero-supplementary-invoice-enqueue");
      return enqueueXeroSupplementaryInvoiceOperation({ bookingId: h.BOOKING, priceDiffCents: 10_000, changeFeeCents: 0, bookingModificationId: `${P}-edit` }, { recordPayment: false });
    },
    lost: "createInvoices", documents: () => h.invoiceCents().slice(1), cents: 10_000, says: EXTRA_INVOICE_STEPS, found: "resolve with its number",
    missing: () => { h.fake.createInvoice("raised by hand", h.contact(), 10_000); },
    recorded: async () => expect(await extraInvoiceLinks()).toEqual([{ xeroObjectType: "INVOICE", xeroObjectId: extraInvoiceId() }]),
    after: async () => {
      await h.memberPays(extraInvoiceId(), 10_000);
      expect(await extraInvoiceLinks()).toEqual([{ xeroObjectType: "INVOICE", xeroObjectId: extraInvoiceId() }, { xeroObjectType: "PAYMENT", xeroObjectId: h.fake.snapshot().payments[0]!.paymentID }]);
      await creditApplied();
      await priceRises();
    },
  },
  {
    name: "a group's combined invoice",
    seed: async () => { settlement = await h.groupSettlement(24_000); },
    queue: () => settlement.queue({ newAttempt: false }),
    lost: "createInvoices", documents: () => h.invoiceCents(), cents: 24_000, says: /void it.*Do not use “Resolve/, found: "void, then retry",
    inXero: () => { h.fake.voidInvoice(h.fake.snapshot().invoices[0]!.invoiceID); },
    resolveRefused: /cannot be marked resolved/,
    recorded: async () => expect(await settlement.invoiceId()).toBe(h.fake.snapshot().invoices.at(-1)!.invoiceID),
    after: async () => {
      await h.memberPays(lastInvoiceId(), 24_000);
      expect(await h.prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: `${P}-settlement` } })).toMatchObject({ status: "SUCCEEDED" });
    },
  },
  {
    name: "a refund's credit note",
    seed: () => refundedByBank(5_000),
    queue: () => h.outbox.enqueueXeroRefundCreditNoteOperation(h.PAYMENT, 5_000, { refundMethod: "internet-banking" }),
    lost: "createCreditNotes", documents: () => h.noteCents(), cents: 5_000, says: CHECK_THEN_NUMBER, found: "resolve with its number", recorded: refundNoteOnRecord,
    after: priceRises,
  },
  {
    name: "a refund request's credit note",
    seed: () => refundedByBank(4_500), queue: queueRefundRequestNote,
    lost: "createCreditNotes", documents: () => h.noteCents(), cents: 4_500, says: CHECK_THEN_RESOLVE, found: "resolve", after: priceRises,
  },
  {
    name: "a repair's allocation of a credit note",
    seed: async () => { await invoicedBooking(); h.fake.createCreditNote("note", h.contact(), 10_000); },
    queue: () => {
      const { invoices, creditNotes } = h.fake.snapshot();
      return h.outbox.enqueueXeroCreditNoteAllocationOperation({ localModel: "Payment", localId: h.PAYMENT, creditNoteId: creditNotes[0]!.creditNoteID, invoiceId: invoices[0]!.invoiceID, amountCents: 4_000 });
    },
    lost: "createCreditNoteAllocation", documents: () => h.allocationCents(), cents: 4_000, says: /The app looks in Xero first/, found: "retry", after: priceRises,
  },
  {
    name: "an entrance fee invoice",
    seed: async () => { await linkedContact(); },
    queue: () => h.outbox.enqueueXeroEntranceFeeInvoiceOperation(h.MEMBER, { amountCents: 5_000, description: "Joining fee" }),
    lost: "createInvoices", documents: () => h.invoiceCents(), cents: 5_000, says: JUST_RETRY, found: "retry", resolveRefused: /could not match their payment to it\. Press Retry in background instead/, recorded: entranceFeeOnRecord,
    after: async () => { await h.memberPays(lastInvoiceId(), 5_000); await entranceFeeOnRecord(); },
  },
  {
    name: "an entrance fee invoice the member paid before anyone settled it",
    seed: async () => { await linkedContact(); },
    queue: () => h.outbox.enqueueXeroEntranceFeeInvoiceOperation(h.MEMBER, { amountCents: 5_000, description: "Joining fee" }),
    lost: "createInvoices", documents: () => h.invoiceCents(), cents: 5_000, says: JUST_RETRY, found: "retry", resolveRefused: /Press Retry in background instead/,
    inXero: () => { h.fake.payInvoice("member", lastInvoiceId(), 5_000); }, recorded: entranceFeeOnRecord,
  },
  {
    name: "a subscription invoice",
    seed: confirmedCharge, queue: queueSubscriptionInvoice,
    lost: "createInvoices", documents: () => h.invoiceCents(), cents: 12_000, says: JUST_RETRY, found: "retry", resolveRefused: /could not match their payment to it\. Press Retry in background instead/,
    after: async () => { await h.memberPays(lastInvoiceId(), 12_000); await subscriptionIsPaid(); },
  },
  {
    name: "a subscription invoice the member paid before anyone settled it",
    seed: confirmedCharge, queue: queueSubscriptionInvoice,
    lost: "createInvoices", documents: () => h.invoiceCents(), cents: 12_000, says: JUST_RETRY, found: "retry", resolveRefused: /Press Retry in background instead/,
    inXero: () => { h.fake.payInvoice("member", lastInvoiceId(), 12_000); },
    after: async (answer) => { if (answer === "never-arrived") await h.memberPays(lastInvoiceId(), 12_000); await subscriptionIsPaid(); },
  },
  {
    name: "a kept late payment's invoice",
    seed: async () => { await keptLateCapture(); }, queue: queueKeptLateCapture,
    lost: "createInvoices", documents: () => h.invoiceCents(), cents: 8_000, says: INVOICE_STEPS, found: "resolve", inXero: cardPaymentByHand(8_000), recorded: paidByCard([8_000]),
  },
  {
    name: "the invoice that puts back a failed card refund",
    seed: failedCardRefund, queue: queueReversal,
    lost: "createInvoices", documents: () => h.invoiceCents().slice(1), cents: 5_000, says: INVOICE_STEPS, found: "resolve with its number", inXero: cardPaymentByHand(5_000), recorded: paidByCard([20_000, 5_000]), after: priceRises,
  },
  {
    name: "a credit note for an organiser's unpaid extra",
    seed: organiserExtra, queue: queueOrganiserExtra("waive", 4_000), inXero: onItsInvoice(4_000, 1), recorded: applied([4_000]),
    lost: "createCreditNotes", documents: () => h.noteCents(), cents: 4_000, says: CHECK_THEN_RESOLVE, found: "resolve",
  },
  {
    name: "the allocation of a credit note for an organiser's unpaid extra",
    seed: organiserExtra, queue: queueOrganiserExtra("waive", 4_000),
    lost: "createCreditNoteAllocation", documents: () => h.allocationCents(), cents: 4_000, says: CHECK_THEN_RESOLVE, found: "resolve",
  },
  {
    name: "a credit note for an extra paid back to the organiser",
    seed: organiserPaidBack, queue: queueOrganiserExtra("refund", 3_000),
    lost: "createCreditNotes", documents: () => h.noteCents(), cents: 3_000, says: CHECK_THEN_RESOLVE, found: "resolve",
    inXero: () => { h.fake.payCreditNote("by-hand", h.fake.snapshot().creditNotes[0]!.creditNoteID, 3_000); },
  },
  {
    name: "a cancelled booking's account credit note",
    seed: async () => { await invoicedBooking(); await credit(5_000, { type: "CANCELLATION_REFUND", sourceBookingId: h.BOOKING }); },
    queue: () => h.outbox.enqueueXeroAccountCreditNoteOperation(h.PAYMENT, 5_000, { memberCreditId: `${P}-credit` }),
    lost: "createCreditNotes", documents: () => h.noteCents(), cents: 5_000, says: CHECK_THEN_NUMBER, found: "resolve with its number", recorded: creditIsBackedByItsNote, after: creditSpent(5_000),
  },
  {
    name: "an edit's account credit note",
    seed: async () => { await invoicedBooking(); await edit(3_000); await credit(3_000, { type: "BOOKING_MODIFICATION_REFUND", sourceBookingId: h.BOOKING, sourceBookingModificationId: `${P}-edit` }); },
    queue: () => h.outbox.enqueueXeroModificationAccountCreditNoteOperation({ bookingId: h.BOOKING, refundAmountCents: 3_000, bookingModificationId: `${P}-edit` }),
    lost: "createCreditNotes", documents: () => h.noteCents(), cents: 3_000, says: CHECK_THEN_NUMBER, found: "resolve with its number", recorded: creditIsBackedByItsNote, after: creditSpent(3_000),
  },
  {
    name: "an approved grant's credit note",
    seed: async () => { await linkedContact(); await credit(2_000, { type: "ADMIN_ADJUSTMENT" }); },
    queue: async () => {
      const { enqueueAdminGrantCreditNote } = await import("@/lib/admin-grant-credit-note");
      return h.prisma.$transaction((tx) => enqueueAdminGrantCreditNote(tx, { id: `${P}-credit`, amountCents: 2_000, mappingKey: "hutFeeRefunds" } as never));
    },
    lost: "createCreditNotes", documents: () => h.noteCents(), cents: 2_000, says: CHECK_THEN_NUMBER, found: "resolve with its number", recorded: creditIsBackedByItsNote, after: creditSpent(2_000),
  },
  {
    name: "an edit's credit note on the booking's invoice", inXero: onItsInvoice(3_000),
    seed: async () => { await invoicedBooking(); await edit(3_000); },
    queue: () => h.outbox.enqueueXeroModificationCreditNoteOperation({ bookingId: h.BOOKING, refundAmountCents: 3_000, bookingModificationId: `${P}-edit` }),
    lost: "createCreditNotes", documents: () => h.noteCents(), cents: 3_000, says: CHECK_THEN_RESOLVE, found: "resolve", after: priceRises,
  },
  {
    name: "a cancelled membership's credit note", inXero: onItsInvoice(12_000),
    seed: async () => { await subscriptionInvoice(12_000); await cancellationRequest(); },
    queue: queueMembershipCancellation,
    lost: "createCreditNotes", documents: () => h.noteCents(), cents: 12_000, says: CHECK_THEN_RESOLVE, found: "resolve",
  },
  {
    name: "the allocation of a cancelled membership's credit note",
    seed: async () => { await subscriptionInvoice(12_000); await cancellationRequest(); },
    queue: queueMembershipCancellation,
    lost: "createCreditNoteAllocation", documents: () => h.allocationCents(), cents: 12_000, says: /The app looks in Xero first/, found: "retry",
    // The job's own row failed with it, and speaks of the credit note, which is there either way.
    workerDied: { says: CHECK_THEN_RESOLVE, found: "resolve" },
  },
  {
    name: "an age-group change's credit note",
    seed: ageUpCredit, queue: queueAgeUpCredit,
    lost: "createCreditNotes", documents: () => h.noteCents(), cents: 2_500, says: JUST_RETRY, found: "retry", resolveRefused: /Press Retry in background instead/, recorded: ageUpCreditOnInvoice,
  },
  {
    name: "the allocation of an age-group change's credit note",
    seed: ageUpCredit, queue: queueAgeUpCredit,
    lost: "createCreditNoteAllocation", documents: () => h.allocationCents(), cents: 2_500, says: JUST_RETRY, found: "retry", resolveRefused: /Press Retry in background instead/, recorded: ageUpCreditOnInvoice,
  },
];

/** What the Xero screen tells the officer to do about this row. */
async function nextStep(row: XeroSyncOperation): Promise<string> {
  const { getXeroOperationRetryMeta } = await import("@/lib/xero-operation-retry");
  const { resolveCreditNotePrompt } = await import("@/lib/xero-resolve-refund-note");
  const { resolveInvoicePrompt } = await import("@/lib/xero-resolve-invoice");
  const { extraInvoiceFailureOf } = await import("@/lib/xero-supplementary-invoice-attempts");
  const { supported } = getXeroOperationRetryMeta(row);
  return explainXeroFailure({
    message: row.lastErrorMessage, code: row.lastErrorCode, entityType: row.entityType,
    documentInXero: row.status === "PARTIAL",
    unansweredRow: { ...row, supported, ...resolveCreditNotePrompt(row, false), ...resolveInvoicePrompt(row) },
    ...extraInvoiceFailureOf(row),
  }).nextStep;
}

(RUN ? describe : describe.skip)("every held document, settled for both answers - real PostgreSQL (ALP-1198)", { timeout: 90_000 }, () => {
  h = unansweredCreatesHarness(P, RACE_DB_URL);

  const cases = HELD.flatMap((kind) => UNCLEAR_ENDINGS.flatMap((ending) => (["made", "never-arrived"] as const).map((answer) => ({ kind, name: kind.name, ending, answer }))));
  it.each(cases)("$name, $ending, $answer: one document, the right amount, nothing waiting", async ({ kind: anyEnding, ending, answer }) => {
    const kind = ending === "dead worker" ? { ...anyEnding, ...anyEnding.workerDied } : anyEnding;
    await kind.seed();
    h.xero.loseNext(kind.lost, answer, 0, ending);
    await kind.queue();
    await h.runInto(ending);
    const held = answer === "made" ? [kind.cents] : [];
    expect(kind.documents()).toEqual(held);
    const row = await h.unansweredRow();
    // Nobody is told of a dead worker's: the officer who reset it is looking at it.
    expect(await h.toldOf(), "the officers are told once, the first time").toHaveLength(ending === "dead worker" ? 0 : 1);

    // A kind that looks in Xero first is found by any copy of it, so what the member did there comes before that.
    if (answer === "made" && kind.found === "retry") kind.inXero?.();

    // Held: queued again, it is not sent again.
    await kind.queue();
    await h.runWorkers();
    if (kind.found !== "retry") expect(kind.documents()).toEqual(held);

    expect(await nextStep(row)).toMatch(kind.says);
    if (kind.resolveRefused) {
      expect(await h.resolve(row.id)).toEqual({ status: 409, said: expect.stringMatching(kind.resolveRefused) });
    }
    if (answer === "made" && kind.found !== "retry") kind.inXero?.();
    else if (answer === "never-arrived" && kind.missing) {
      await expect(h.queueRetry(row.id)).rejects.toThrow(/may already be in Xero/);
      await h.markNonReplayable(row.id);
      kind.missing();
    }
    if ((answer === "made" || kind.missing) && kind.found.startsWith("resolve")) {
      const number = kind.found === "resolve" ? undefined : await (row.entityType === "INVOICE" ? h.invoiceNumber() : h.noteNumber());
      expect(await h.resolve(row.id, number)).toMatchObject({ status: 200 });
      await h.runWorkers();
    } else if (["FAILED", "PARTIAL"].includes((await h.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: row.id } })).status)) {
      await h.retry(row.id);
    }
    const { firstUnsettledUnansweredCreate } = await import("@/lib/xero-unanswered-write");
    // A dead worker leaves the job's row and its step's failed both, so the officer retries the step too: it looks in Xero first.
    const step = ending === "dead worker" ? await firstUnsettledUnansweredCreate(h.ours(), h.prisma) : null;
    if (step) await h.retry(step.id);
    expect(kind.documents()).toEqual([kind.cents]);
    await kind.recorded?.(answer);

    // Settled: queued once more, nothing goes and nothing is left waiting.
    h.xero.forget();
    await kind.queue();
    await h.runWorkers();
    expect(h.xero.sent).toEqual([]);
    expect(kind.documents()).toEqual([kind.cents]);
    await kind.recorded?.(answer);
    await h.nothingWaiting();
    expect(await firstUnsettledUnansweredCreate(h.ours(), h.prisma)).toBeNull();

    await kind.after?.(answer);
    await h.nothingWaiting();
  });

  it("point 6: a refund's credit note that goes unanswered twice is told to the officers once", async () => {
    await refundedByBank(5_000);
    h.xero.loseNext("createCreditNotes", "never-arrived");
    await h.outbox.enqueueXeroRefundCreditNoteOperation(h.PAYMENT, 5_000, { refundMethod: "internet-banking" });
    await h.runWorkers();
    const first = await h.unansweredRow();
    h.xero.loseNext("createCreditNotes", "never-arrived");
    await h.retry(first.id);
    expect(h.xero.allLost()).toBe(true);
    const unanswered = await h.prisma.xeroSyncOperation.findMany({ where: { ...h.ours(), entityType: "CREDIT_NOTE", operationType: "CREATE", lastErrorCode: "XERO_WRITE_UNANSWERED" } });
    expect(unanswered, "Retry sends a refund note on a row of its own").toHaveLength(2);
    expect(await h.toldOf()).toEqual([first.correlationKey]);
  });

  // The note was made, so no copy of it is held back, but its unanswered allocation was sent under another key than the repair's.
  it.each(["made", "never-arrived"] as const)("the allocation of an edit's credit note, %s: the officer's Retry leaves one of 30 dollars", async (answer) => {
    await invoicedBooking();
    await edit(3_000);
    h.xero.loseNext("createCreditNoteAllocation", answer);
    await h.outbox.enqueueXeroModificationCreditNoteOperation({ bookingId: h.BOOKING, refundAmountCents: 3_000, bookingModificationId: `${P}-edit` });
    await h.runWorkers();
    expect(h.xero.allLost()).toBe(true);
    const row = await h.prisma.xeroSyncOperation.findFirstOrThrow({ where: { ...h.ours(), entityType: "CREDIT_NOTE" } });
    expect(row).toMatchObject({ status: "PARTIAL", lastErrorCode: "XERO_WRITE_UNANSWERED" });
    expect(await h.toldOf()).toEqual([`${row.correlationKey}:after`]);
    expect([h.noteCents(), h.allocationCents()]).toEqual([[3_000], answer === "made" ? [3_000] : []]);
    await h.retry(row.id);
    expect([h.noteCents(), h.allocationCents()]).toEqual([[3_000], [3_000]]);
    expect((await h.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("SUCCEEDED");
    await h.nothingWaiting();
  });

  it("a repair's queued allocation records the one an unanswered step already made, and sends none", async () => {
    const invoiceId = await invoicedBooking();
    const { creditNoteID } = h.fake.createCreditNote("note", h.contact(), 10_000);
    h.fake.allocate("an unanswered step", creditNoteID, invoiceId, 4_000);
    await h.outbox.enqueueXeroCreditNoteAllocationOperation({ localModel: "Payment", localId: h.PAYMENT, creditNoteId: creditNoteID, invoiceId, amountCents: 4_000 });
    await h.runWorkers();
    expect(h.allocationCents()).toEqual([4_000]);
    expect(h.xero.sent).toEqual([]);
    expect(await h.statuses("ALLOCATION", "ALLOCATE")).toEqual(["SUCCEEDED"]);
  });
});

// The role declared above is put back, so no later suite inherits it.
(RUN ? describe : describe.skip)("ALP-1198: the held-documents suite puts the environment role back", () => {
  it("leaves APP_ENVIRONMENT_ROLE as it found it", () => {
    expect(h.role, "the suite declared its environment role").toBeDefined();
    expect(process.env[ENVIRONMENT_ROLE_ENV_VAR]).toBe(h.role!.before);
  });
});
