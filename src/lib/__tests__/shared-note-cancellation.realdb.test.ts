/**
 * Real-PostgreSQL proof of what two bookings that share a credit note give
 * back when they are cancelled (#5466, `INV-PAY-126`, owner decision of 30 Dec
 * 2026), through the REAL preview and the REAL `cancelBooking`.
 *
 * Booking A paid $400. An edit takes $50 off it, so A costs $350 and Xero
 * holds a $50 credit note for A. The treasurer puts that note towards booking
 * B's $400 invoice, so B's member pays $350: the club has taken $750. The note
 * is A's money, however A paid. So A gives back $350 and B $400, whichever is
 * cancelled first and when only one is.
 *
 * Before the decision a card A could not show the $50 on its own refunded
 * total (Stripe refunded nothing for it), so it was moved to B and B's member
 * got $350.
 *
 * Also proved: each count of A's actual card returns that decides whether the
 * note is still A's to give up (`cardAnchorOverflowCents`), the note moved,
 * removed and voided afterwards, a hand refund of the $50 beside the note, and
 * what the preview, history, emails, messages and queued Xero documents say.
 *
 * Ordinary Vitest runs skip the whole file; CI's `realdb-all` job and
 * Sekreton's `kept-change-realdb` run it against a disposable loopback
 * PostgreSQL. Stripe answers from the shared double and Xero from a fake
 * client: no provider call. It owns and cleans its own `race-alp1352-` rows.
 */
import type { PrismaClient } from "@prisma/client";
import type Stripe from "stripe";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { cleanHistories, createHistoryBooking, historyNames, postHistoryEdit, seedHistoryFixtures, settleHistoryByCard } from "./support/booking-ledger-history";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { syncFakeXeroCreditNote } from "./support/fake-xero-credit-note-sync";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { raceSession } from "./support/race-session-double";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

vi.hoisted(() => {
  if (process.env.RUN_CONCURRENCY_RACE_TESTS === "1" && process.env.CONCURRENCY_RACE_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.CONCURRENCY_RACE_DATABASE_URL;
  }
});

/** The shared doubles: the LAST file to register a factory wins, so every realdb file registers these same ones. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "race-alp1352-";
const NAMES = historyNames(PREFIX);
const D2 = new Date("2027-08-02T00:00:00.000Z");

const PAID_CENTS = 40_000;
const NOTE_CENTS = 5_000;
const A_FINAL_CENTS = PAID_CENTS - NOTE_CENTS;

const side = (key: string) => {
  const booking = `${PREFIX}${key}`;
  return { booking, payment: `${booking}-payment`, invoice: `${booking}-invoice`, intent: `pi_${booking}`, charge: `ch_pi_${booking}`, edit: `${booking}-edit`, cancelNote: `${booking}-cn-cancel` };
};
const A = side("a");
const B = side("b");
const C = side("c");
type Side = typeof A;
type Kind = "card" | "bank";
const NOTE = `${PREFIX}cn-shared`;

let prisma: PrismaClient;

(RUN ? describe : describe.skip)("two bookings that share a credit note, cancelled: each gives back its own money - real PostgreSQL (#5466)", { timeout: 60_000 }, () => {
  let xeroClock = 0;
  let stripeRefunds: Array<{ intent: string; cents: number }> = [];
  /** Each cancellation email's booking, amount and where it says the money went. */
  let cancelledEmails: Array<{ bookingId: string; cents: number; method: string | undefined }> = [];

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "#5466 shared credit note cancellations");
    ({ prisma } = await import("@/lib/prisma"));
    await removeAll();
  });

  /** Every row under the prefix, the Xero links and the suite's own shared rows included. */
  async function removeAll() {
    await prisma.xeroObjectLink.deleteMany({ where: { OR: [{ localId: { startsWith: PREFIX } }, { xeroObjectId: { startsWith: PREFIX } }] } });
    await prisma.xeroSyncOperation.deleteMany({ where: { OR: [{ localId: { startsWith: PREFIX } }, { xeroObjectId: { startsWith: PREFIX } }] } });
    await cleanHistories(prisma, PREFIX);
  }

  // Bookings, credits, the policy and the ledger start fresh for every case.
  beforeEach(async () => {
    vi.restoreAllMocks();
    xeroClock = 0;
    stripeRefunds = [];
    cancelledEmails = [];
    await seedHistoryFixtures(prisma, PREFIX);
    await prisma.cancellationPolicy.updateMany({ where: { lodgeId: NAMES.lodgeId }, data: { refundPercentage: 100 } });
    await prisma.member.update({ where: { id: NAMES.memberId }, data: { canLogin: true } });
    vi.spyOn(await import("@/lib/xero-error-alert"), "notifyXeroSyncError").mockResolvedValue(undefined as never);
    // The preview's limit per member is not what these cases prove, and one member asks many times.
    vi.spyOn(await import("@/lib/rate-limit"), "checkRateLimit").mockResolvedValue({ success: true } as never);
    const email = await import("@/lib/email");
    vi.spyOn(email, "sendBookingConfirmedEmail").mockResolvedValue(undefined as never);
    vi.spyOn(email, "sendBookingCancelledEmail").mockImplementation(async (booking, _to, _name, _checkIn, _checkOut, cents, _format, method) => {
      cancelledEmails.push({ bookingId: booking.bookingId, cents, method });
    });
    const madeByKey = new Map<string, unknown>();
    stripeRaceHooks.refund = async (args) => {
      const key = args.idempotencyKey ?? "";
      if (!madeByKey.has(key)) {
        stripeRefunds.push({ intent: args.paymentIntentId, cents: args.amountCents! });
        madeByKey.set(key, {
          id: `re_${key}`.slice(0, 200), object: "refund", amount: args.amountCents, currency: "nzd", status: "succeeded",
          created: Math.floor(Date.now() / 1000), payment_intent: args.paymentIntentId, charge: `ch_${args.paymentIntentId}`, metadata: args.metadata ?? {},
        });
      }
      return madeByKey.get(key);
    };
  });

  afterEach(async () => {
    raceSession.current = null;
    resetStripeRaceHooks();
    await removeAll();
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  // ---------------------------------------------------------------- fixtures

  /** A $400 booking (four $100 nights), invoiced in Xero, unpaid. */
  async function invoiced(entry: Side, kind: Kind) {
    const night = { priceCents: 10_000, priceSource: "SOLD" as const };
    await createHistoryBooking(prisma, NAMES, entry.booking, {
      payment: { amountCents: PAID_CENTS, source: kind === "card" ? "STRIPE" : "INTERNET_BANKING", intent: kind === "card" ? entry.intent : undefined, xeroInvoiceId: entry.invoice },
      guests: [[night, night], [night, night]],
    });
    await prisma.xeroObjectLink.create({
      data: { localModel: "Payment", localId: entry.payment, xeroObjectType: "INVOICE", xeroObjectId: entry.invoice, role: "PRIMARY_INVOICE", active: true, metadata: {} },
    });
  }

  /** Paid: by card in full, or by bank for `bankCents` through the real paid-invoice settle, the rest met by a note. */
  async function paid(entry: Side, kind: Kind, bankCents = PAID_CENTS) {
    if (kind === "card") return settleHistoryByCard(entry.booking, PAID_CENTS);
    const { syncInternetBankingPaymentsForPaidInvoice } = await import("@/lib/xero-inbound/invoice-paid-effects");
    await syncInternetBankingPaymentsForPaidInvoice(
      {
        invoiceID: entry.invoice, invoiceNumber: `INV-${entry.booking}`, status: "PAID", total: PAID_CENTS / 100, amountPaid: bankCents / 100,
        payments: [{ paymentID: `${entry.booking}-xpay`, amount: bankCents / 100, status: "AUTHORISED" }],
        creditNotes: bankCents === PAID_CENTS ? [] : [{ creditNoteID: NOTE, appliedAmount: (PAID_CENTS - bankCents) / 100 }],
      } as never,
      [entry.payment],
      CLUB_FORMAT_TEST,
    );
  }

  /** The real inbound sync of a credit note as Xero lists it now. */
  async function xeroNote(noteId: string, cents: number, allocations: Array<[string, number]>, status: "AUTHORISED" | "VOIDED" = "AUTHORISED") {
    xeroClock += 1;
    const applied = allocations.reduce((sum, [, amount]) => sum + amount, 0);
    await syncFakeXeroCreditNote({
      creditNoteID: noteId, creditNoteNumber: `CN-${noteId}`, status, total: cents / 100, appliedAmount: applied / 100, remainingCredit: (cents - applied) / 100,
      updatedDateUTC: new Date(Date.UTC(2026, 5, 1, 0, xeroClock)), payments: [],
      allocations: allocations.map(([invoiceID, amount]) => ({ invoice: { invoiceID }, amount: amount / 100 })),
    });
  }

  /** A credit note linked as its writer links it: an edit's on the edit, a refund's or a credit's on the payment. */
  const linkNote = (localModel: "BookingModification" | "Payment", localId: string, noteId: string, role: string, cents: number) =>
    prisma.xeroObjectLink.create({
      data: {
        localModel, localId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, xeroObjectNumber: `CN-${noteId}`, role, active: true,
        metadata: { amountCents: cents, status: "AUTHORISED", total: cents / 100 },
      },
    });

  /** A's edit: $50 off its price, and the $50 credit note Xero holds for it, paying nothing yet. */
  async function cutA(kind: Kind) {
    await postHistoryEdit(prisma, NAMES, A.booking, A.edit, { reprice: { guestId: `${A.booking}-g2`, stayDate: D2, priceCents: 10_000 - NOTE_CENTS }, changeFeeCents: 0 });
    // The note as a modification note's writer leaves it: the outbound operation, worded as a refund, and its link to the
    // edit. A card cut raised one until #3993; no refund of its money is on record here, as in the owner's example.
    await prisma.xeroSyncOperation.create({
      data: {
        direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", status: "SUCCEEDED", localModel: "BookingModification", localId: A.edit,
        idempotencyKey: `${PREFIX}op-note`, correlationKey: `${PREFIX}op-note`, xeroObjectType: "CREDIT_NOTE", xeroObjectId: NOTE,
        requestPayload: { invoiceId: A.invoice, refundAmountCents: NOTE_CENTS, refundMethod: kind === "card" ? "card" : "internet-banking" },
      },
    });
    await linkNote("BookingModification", A.edit, NOTE, "MODIFICATION_CREDIT_NOTE", NOTE_CENTS);
    expect(await prisma.booking.findUniqueOrThrow({ where: { id: A.booking }, select: { finalPriceCents: true } })).toEqual({ finalPriceCents: A_FINAL_CENTS });
  }

  /** The treasurer puts A's note towards B's $400 invoice, and B's member pays the rest. */
  async function noteReachesB(kind: Kind) {
    await invoiced(B, kind);
    // A card is charged the booking's whole price before its invoice is raised, so a card B took the full $400.
    if (kind === "card") await paid(B, "card");
    await xeroNote(NOTE, NOTE_CENTS, [[B.invoice, NOTE_CENTS]]);
    if (kind === "bank") await paid(B, "bank", PAID_CENTS - NOTE_CENTS);
    expect(await prisma.payment.findUniqueOrThrow({ where: { id: B.payment }, select: { amountCents: true } })).toEqual({ amountCents: PAID_CENTS });
  }

  /** The example, up to the cancellations. */
  async function sharedNote(kinds: { a: Kind; b: Kind }) {
    await invoiced(A, kinds.a);
    await paid(A, kinds.a);
    await cutA(kinds.a);
    await noteReachesB(kinds.b);
  }

  /** What the member is shown before confirming, from the real route. */
  async function preview(entry: Side) {
    raceSession.current = { user: { id: NAMES.memberId, role: "MEMBER", accessRoles: [], canLogin: true } };
    try {
      const { GET } = await import("@/app/api/bookings/[id]/cancel-preview/route");
      const response = await GET(new NextRequest(`http://localhost/api/bookings/${entry.booking}/cancel-preview`), { params: Promise.resolve({ id: entry.booking }) });
      expect(response.status).toBe(200);
      return (await response.json()) as { refundAmountCents: number; creditRefundAmountCents: number; refundMethodForced: string | null };
    } finally {
      raceSession.current = null;
    }
  }

  /** What this booking has given back since it was made: its card refunds as Stripe was asked, and its account credit. */
  async function givenBack(entry: Side) {
    const card = stripeRefunds.filter(({ intent }) => intent === entry.intent).reduce((sum, { cents }) => sum + cents, 0);
    const credit = await prisma.memberCredit.aggregate({ where: { sourceBookingId: entry.booking, type: "CANCELLATION_REFUND" }, _sum: { amountCents: true } });
    return { card, credit: credit._sum.amountCents ?? 0 };
  }

  /** The real cancellation, its preview read first; the two must say the same. Returns what went back. */
  async function cancel(entry: Side): Promise<number> {
    const before = await givenBack(entry);
    const quoted = await preview(entry);
    const { cancelBooking } = await import("@/lib/booking-cancel");
    const result = await cancelBooking(entry.booking, NAMES.memberId, "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");
    expect(result.status, JSON.stringify(result)).toBe(200);
    const after = await givenBack(entry);
    const cents = after.card - before.card + after.credit - before.credit;
    expect(quoted.refundMethodForced === "credit" ? quoted.creditRefundAmountCents : quoted.refundAmountCents).toBe(cents);
    expect(result).toMatchObject({ data: { refundAmountCents: cents } });
    return cents;
  }

  /** Xero's own copy of the cancellation's note comes back: linked to the payment, on its invoice. */
  async function syncCancellationNote(entry: Side, cents: number) {
    if ((await givenBack(entry)).card > 0) {
      await linkNote("Payment", entry.payment, entry.cancelNote, "REFUND_CREDIT_NOTE", cents);
      return xeroNote(entry.cancelNote, cents, [[entry.invoice, cents]]);
    }
    // Account credit: the note funds the member's credit and stays unspent.
    await prisma.memberCredit.updateMany({ where: { sourceBookingId: entry.booking, type: "CANCELLATION_REFUND" }, data: { xeroCreditNoteId: entry.cancelNote } });
    await linkNote("Payment", entry.payment, entry.cancelNote, "ACCOUNT_CREDIT_NOTE", cents);
    await xeroNote(entry.cancelNote, cents, []);
  }

  const refunded = async (entry: Side) => (await prisma.payment.findUniqueOrThrow({ where: { id: entry.payment }, select: { refundedAmountCents: true } })).refundedAmountCents;

  // ---------------------------------------------------------------- the owner's example, every way it can go

  describe.each([
    { a: "card", b: "bank" },
    { a: "bank", b: "bank" },
    { a: "bank", b: "card" },
    { a: "card", b: "card" },
  ] as const)("A by $a, B by $b", (kinds) => {
    const ORDERS = [["A then B", [A, B]], ["B then A", [B, A]], ["only A", [A]], ["only B", [B]]] as const;
    it.each(ORDERS.flatMap(([label, order]) => ([["before", false], ["after", true]] as const).map(([when, noteSynced]) => ({ label, order, when, noteSynced }))))(
      "$label, $when the first cancellation's Xero note syncs: A gives back its 350 dollars and B its 400",
      async ({ order, noteSynced }) => {
        await sharedNote(kinds);
        for (const [index, entry] of order.entries()) {
          const cents = await cancel(entry);
          expect({ booking: entry.booking, cents }).toEqual({ booking: entry.booking, cents: entry === A ? A_FINAL_CENTS : PAID_CENTS });
          if (noteSynced && index === 0) await syncCancellationNote(entry, cents);
        }
      },
    );
  });

  // ---------------------------------------------------------------- A has already given back all it was paid

  /** The treasurer refunds the note's $50 on A's card by hand, in Stripe; the webhook records it. */
  async function refundNoteByHand(previous: Array<[string, number]> = []) {
    const { syncRefundsFromStripeCharge } = await import("@/lib/payment-transactions");
    const refunds: Array<[string, number]> = [...previous, ["by-hand", NOTE_CENTS]];
    await syncRefundsFromStripeCharge({
      paymentIntentId: A.intent, stripeChargeId: A.charge, refundedAmountCents: refunds.reduce((sum, [, cents]) => sum + cents, 0),
      refunds: refunds.map(([id, amount]) => ({
        id: `re_${PREFIX}${id}`, object: "refund", amount, currency: "nzd", status: "succeeded", reason: "requested_by_customer", created: Math.floor(Date.now() / 1000),
        charge: A.charge, payment_intent: A.intent, metadata: {},
      })) as unknown as Stripe.Refund[] as never,
    });
  }

  it("card A already gave back all $400 before its note reaches bank B: B gives back the $350 its member paid, $750 in all", async () => {
    await invoiced(A, "card");
    await paid(A, "card");
    await cutA("card");
    await refundNoteByHand();
    expect(await cancel(A)).toBe(A_FINAL_CENTS);
    expect(await refunded(A)).toBe(PAID_CENTS);
    await noteReachesB("bank");
    expect(await refunded(B)).toBe(NOTE_CENTS);
    expect(await cancel(B)).toBe(PAID_CENTS - NOTE_CENTS);
  });

  it("bank A already gave back all $400 before its note reaches bank B: the same", async () => {
    await invoiced(A, "bank");
    await paid(A, "bank");
    await cutA("bank");
    const cents = await cancel(A);
    expect(cents).toBe(A_FINAL_CENTS);
    await syncCancellationNote(A, cents);
    // The other $50 handed back by the treasurer under a refund note of its own.
    await linkNote("Payment", A.payment, `${A.booking}-cn-by-hand`, "REFUND_CREDIT_NOTE", NOTE_CENTS);
    await xeroNote(`${A.booking}-cn-by-hand`, NOTE_CENTS, [[A.invoice, NOTE_CENTS]]);
    await noteReachesB("bank");
    expect([await refunded(A), await refunded(B)]).toEqual([PAID_CENTS, NOTE_CENTS]);
    expect(await cancel(B)).toBe(PAID_CENTS - NOTE_CENTS);
  });

  // ---------------------------------------------------------------- the stated limit: the $50 refunded on the card as well

  // By the treasurer; or by the app itself, which until #3993 refunded the card for a price cut, raised the edit's note and
  // then a refund note for the same $50. The rule reads both as $50 of A's own given back; the report lists each to check.
  describe.each([
    ["by hand", false],
    ["by the app before #3993, with its own refund note", true],
  ] as const)("the note's 50 dollars also refunded on A's card %s, while the edit's note still pays B", (_by, refundNoteLinked) => {
    beforeEach(async () => {
      await sharedNote({ a: "card", b: "bank" });
      await refundNoteByHand();
      if (refundNoteLinked) {
        await linkNote("Payment", A.payment, `${A.booking}-cn-refund`, "REFUND_CREDIT_NOTE", NOTE_CENTS);
        await xeroNote(`${A.booking}-cn-refund`, NOTE_CENTS, [[A.invoice, NOTE_CENTS]]);
      }
      expect([await refunded(A), await refunded(B)]).toEqual([NOTE_CENTS, 0]);
    });

    it("A cancelled and its note synced first: B gives back $350, so $750 goes back in all", async () => {
      expect(await cancel(A)).toBe(A_FINAL_CENTS);
      await syncCancellationNote(A, A_FINAL_CENTS);
      expect(await cancel(B)).toBe(PAID_CENTS - NOTE_CENTS);
    });

    it("B cancelled first: B gives back $400 and A another $350, $800 in all, $50 more than came in", async () => {
      expect(await cancel(B)).toBe(PAID_CENTS);
      expect(await cancel(A)).toBe(A_FINAL_CENTS);
    });

    it("removing the note from B's invoice is no remedy alone: B is still held at $400, so B gives back $50 more than its member paid", async () => {
      expect(await cancel(A)).toBe(A_FINAL_CENTS);
      await syncCancellationNote(A, A_FINAL_CENTS);
      expect(await refunded(B)).toBe(NOTE_CENTS);
      await xeroNote(NOTE, NOTE_CENTS, []);
      expect(await refunded(B)).toBe(0);
      expect(await cancel(B)).toBe(PAID_CENTS);
    });

    it("A cancelled, B cancelled before A's recount: the same $50 over", async () => {
      expect(await cancel(A)).toBe(A_FINAL_CENTS);
      expect(await cancel(B)).toBe(PAID_CENTS);
    });
  });

  // ---------------------------------------------------------------- the note moved, removed or voided afterwards

  it("the note moved, removed or voided in Xero: only the booking it pays now takes what overflows, and a finished cancellation is not rewritten", async () => {
    await sharedNote({ a: "card", b: "bank" });
    await refundNoteByHand();
    await cancel(A);
    await syncCancellationNote(A, A_FINAL_CENTS);
    await invoiced(C, "bank");
    const counted = async () => [await refunded(A), await refunded(B), await refunded(C)];
    expect(await counted()).toEqual([PAID_CENTS, NOTE_CENTS, 0]);

    await xeroNote(NOTE, NOTE_CENTS, [[C.invoice, NOTE_CENTS]]);
    expect(await counted()).toEqual([PAID_CENTS, 0, NOTE_CENTS]);
    await xeroNote(NOTE, NOTE_CENTS, []);
    expect(await counted()).toEqual([PAID_CENTS, 0, 0]);
    await xeroNote(NOTE, NOTE_CENTS, [[B.invoice, NOTE_CENTS]]);
    expect(await counted()).toEqual([PAID_CENTS, NOTE_CENTS, 0]);

    // B cancelled while it counts the $50, then the note voided: what B gave back stays as it was.
    expect(await cancel(B)).toBe(PAID_CENTS - NOTE_CENTS);
    const after = await givenBack(B);
    await xeroNote(NOTE, NOTE_CENTS, [], "VOIDED");
    expect(await givenBack(B)).toEqual(after);
    expect(await refunded(A)).toBe(PAID_CENTS);
    expect(stripeRefunds).toEqual([{ intent: A.intent, cents: A_FINAL_CENTS }]);
  });

  // ---------------------------------------------------------------- what the records and messages say

  it("the history, emails, confirmation and queued Xero documents name what each booking gave back, and where it went", async () => {
    await sharedNote({ a: "card", b: "bank" });
    expect(await preview(A)).toMatchObject({ refundAmountCents: A_FINAL_CENTS, refundMethodForced: null });
    expect(await preview(B)).toMatchObject({ creditRefundAmountCents: PAID_CENTS, refundMethodForced: "credit" });
    const { cancelBooking } = await import("@/lib/booking-cancel");
    const confirm = async (entry: Side) => (await cancelBooking(entry.booking, NAMES.memberId, "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card")) as { data: { message: string } };
    expect((await confirm(A)).data).toMatchObject({ refundMethod: "card", refundAmountCents: A_FINAL_CENTS, message: "Booking cancelled. 100% refund of $350.00 processed." });
    expect((await confirm(B)).data).toMatchObject({ refundMethod: "credit", refundAmountCents: PAID_CENTS, message: "Booking cancelled. 100% credit of $400.00 added to your account." });
    expect(await givenBack(A)).toEqual({ card: A_FINAL_CENTS, credit: 0 });
    expect(await givenBack(B)).toEqual({ card: 0, credit: PAID_CENTS });
    expect(cancelledEmails).toEqual([
      { bookingId: A.booking, cents: A_FINAL_CENTS, method: "card" },
      { bookingId: B.booking, cents: PAID_CENTS, method: "credit" },
    ]);

    const history = async (entry: Side) =>
      (await prisma.bookingEvent.findMany({ where: { bookingId: entry.booking, type: { in: ["REFUNDED", "CREDITED"] } }, select: { type: true, amountCents: true } }));
    expect(await history(A)).toEqual([{ type: "REFUNDED", amountCents: A_FINAL_CENTS }]);
    expect(await history(B)).toEqual([{ type: "CREDITED", amountCents: PAID_CENTS }]);

    // The card refund on record is the one Stripe made: the note's $50 is claimed nowhere as a Stripe refund.
    expect(await prisma.paymentRefund.findMany({ where: { paymentId: A.payment }, select: { amountCents: true } })).toEqual([{ amountCents: A_FINAL_CENTS }]);
    const columns = (entry: Side) => prisma.payment.findUniqueOrThrow({ where: { id: entry.payment }, select: { amountCents: true, refundedAmountCents: true, status: true } });
    expect(await columns(A)).toEqual({ amountCents: PAID_CENTS, refundedAmountCents: A_FINAL_CENTS, status: "PARTIALLY_REFUNDED" });
    expect(await columns(B)).toEqual({ amountCents: PAID_CENTS, refundedAmountCents: PAID_CENTS, status: "REFUNDED" });

    // Xero: the edit's own $50 note stands, and each cancellation queues one note for what it gave back.
    const notes = await prisma.xeroSyncOperation.findMany({
      where: { localId: { startsWith: PREFIX }, entityType: "CREDIT_NOTE" }, select: { localId: true, queueType: true, requestPayload: true }, orderBy: { localId: "asc" },
    });
    expect(notes.map(({ localId, queueType, requestPayload }) => [localId, queueType, (requestPayload as { refundAmountCents: number }).refundAmountCents])).toEqual([
      [A.edit, null, NOTE_CENTS],
      [A.payment, "REFUND_CREDIT_NOTE", A_FINAL_CENTS],
      [B.payment, "ACCOUNT_CREDIT_NOTE", PAID_CENTS],
    ]);
  });
});
