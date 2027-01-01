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
 * Also proved: the $50 already back on A's card, where B gives back $350 so no
 * pair gives back more than the $750 that came in (`readCardAnchorHeldCents`);
 * A cancelled at a tier that keeps part of its price, paid partly with account
 * credit, or raised again; a dashboard refund reaching B at once; the note
 * moved, removed and voided afterwards; the limits, each with its sums; and what
 * the preview, history, emails, messages and queued Xero documents say.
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
    await prisma.alertCooldown.deleteMany({ where: { key: { contains: `dp_${PREFIX}` } } });
    await prisma.stripeDispute.deleteMany({ where: { stripeDisputeId: { startsWith: `dp_${PREFIX}` } } });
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

  /** What the policy kept of an edit's cut, as every edit door records it in the edit's history row. */
  const recordKept = (editId: string, policyRetainedAmountCents: number) =>
    prisma.bookingModification.update({ where: { id: editId }, data: { newData: { policyRetainedAmountCents } } });

  /** A's edit: $50 off its price unless told, and the credit note Xero holds for what the policy gave back of it, paying nothing yet. */
  async function cutA(kind: Kind, { cutCents, noteCents } = { cutCents: NOTE_CENTS, noteCents: NOTE_CENTS }) {
    await postHistoryEdit(prisma, NAMES, A.booking, A.edit, { reprice: { guestId: `${A.booking}-g2`, stayDate: D2, priceCents: 10_000 - cutCents }, changeFeeCents: 0 });
    await recordKept(A.edit, cutCents - noteCents);
    // The note as a modification note's writer leaves it: the outbound operation, worded as a refund, and its link to the
    // edit. A card cut raised one until #3993; no refund of its money is on record here, as in the owner's example.
    await prisma.xeroSyncOperation.create({
      data: {
        direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", status: "SUCCEEDED", localModel: "BookingModification", localId: A.edit,
        idempotencyKey: `${PREFIX}op-note`, correlationKey: `${PREFIX}op-note`, xeroObjectType: "CREDIT_NOTE", xeroObjectId: NOTE,
        requestPayload: { invoiceId: A.invoice, refundAmountCents: noteCents, refundMethod: kind === "card" ? "card" : "internet-banking" },
      },
    });
    await linkNote("BookingModification", A.edit, NOTE, "MODIFICATION_CREDIT_NOTE", noteCents);
    expect(await prisma.booking.findUniqueOrThrow({ where: { id: A.booking }, select: { finalPriceCents: true } })).toEqual({ finalPriceCents: PAID_CENTS - cutCents });
  }

  /** The treasurer puts A's note towards B's $400 invoice, and B's member pays the rest. */
  async function noteReachesB(kind: Kind, noteCents = NOTE_CENTS) {
    await invoiced(B, kind);
    // A card is charged the booking's whole price before its invoice is raised, so a card B took the full $400.
    if (kind === "card") await paid(B, "card");
    await xeroNote(NOTE, noteCents, [[B.invoice, noteCents]]);
    if (kind === "bank") await paid(B, "bank", PAID_CENTS - noteCents);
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
  async function refundNoteByHand(previous: Array<[string, number]> = [], cents = NOTE_CENTS) {
    const { syncRefundsFromStripeCharge } = await import("@/lib/payment-transactions");
    const refunds: Array<[string, number]> = [...previous, ["by-hand", cents]];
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

  // ---------------------------------------------------------------- the note's $50 already back on A's card

  /** Cancels these in order, the first one's Xero note synced or not before the next, and returns what each gave back. */
  async function cancelInOrder(order: readonly Side[], noteSynced: boolean) {
    const gave: number[] = [];
    for (const [index, entry] of order.entries()) {
      const cents = await cancel(entry);
      gave.push(cents);
      if (noteSynced && index === 0) await syncCancellationNote(entry, cents);
    }
    return gave;
  }

  const refundPercentage = (percent: number) =>
    prisma.cancellationPolicy.updateMany({ where: { lodgeId: NAMES.lodgeId }, data: { refundPercentage: percent } });

  /** The $50's own refund note, as the app raised one for each card refund before #3993 too. */
  async function refundNoteOfTheFifty() {
    await linkNote("Payment", A.payment, `${A.booking}-cn-refund`, "REFUND_CREDIT_NOTE", NOTE_CENTS);
    await xeroNote(`${A.booking}-cn-refund`, NOTE_CENTS, [[A.invoice, NOTE_CENTS]]);
  }

  const ORDERS = [["A then B", [A, B]], ["B then A", [B, A]], ["only A", [A]], ["only B", [B]]] as const;

  // Until #3993 (0.14.0) the app refunded the card for a price cut AND raised the edit's note, so this is the usual shape of an
  // older card booking; a treasurer can also refund the $50 by hand. MUTATION: hold nothing back for A's price (`liveHeldCents`
  // given a price of 0) and B shows $0 while A is live, so B cancelled first gives back $400: $800 of the $750 that came in.
  describe.each([
    { shape: "no refund note of its own", refundNote: false },
    { shape: "its own refund note", refundNote: true },
  ])("the note's 50 dollars already back on A's card, with $shape", ({ refundNote }) => {
    it.each(
      ORDERS.flatMap(([label, order]) =>
        [false, true].flatMap((noteSynced) => (["before", "after"] as const).map((refunded) => ({ label, order, noteSynced, refunded }))),
      ),
    )("$label, refunded $refunded the note reached B, cancellation note synced: $noteSynced: each gives back 350 dollars, so 750 in all", async ({ order, noteSynced, refunded: when }) => {
      await invoiced(A, "card");
      await paid(A, "card");
      await cutA("card");
      if (when === "before") await refundNoteByHand();
      await noteReachesB("bank");
      if (when === "after") await refundNoteByHand();
      if (refundNote) await refundNoteOfTheFifty();
      expect([await refunded(A), await refunded(B)]).toEqual([NOTE_CENTS, NOTE_CENTS]);
      expect(await cancelInOrder(order, noteSynced)).toEqual(order.map(() => A_FINAL_CENTS));
    });
  });

  it("removing the note from B's invoice is no remedy: B then shows nothing refunded, and gives back $50 more than its member paid", async () => {
    await sharedNote({ a: "card", b: "bank" });
    await refundNoteByHand();
    expect(await refunded(B)).toBe(NOTE_CENTS);
    await xeroNote(NOTE, NOTE_CENTS, []);
    expect(await refunded(B)).toBe(0);
    expect(await cancel(B)).toBe(PAID_CENTS);
  });

  // ---------------------------------------------------------------- A cancelled at a tier that keeps part of its price

  describe("A cancelled at 50%, keeping $175 of its $350", () => {
    const HALF = A_FINAL_CENTS / 2;

    async function cancelAAtHalf() {
      await refundPercentage(50);
      expect(await cancel(A)).toBe(HALF);
      await syncCancellationNote(A, HALF);
      await refundPercentage(100);
    }

    it("the $50 not gone back: the club still holds it for the note, so B gives back $400", async () => {
      await sharedNote({ a: "card", b: "bank" });
      await cancelAAtHalf();
      expect(await cancel(B)).toBe(PAID_CENTS);
    });

    it("MUTATION: the $50 already back on the card: the $175 kept is the cancellation's, so B gives back $350", async () => {
      // MUTATION: ignore the CANCELLED event (`if (!snapshot)` made always true) and B gives back $400.
      await sharedNote({ a: "card", b: "bank" });
      await refundNoteByHand();
      await cancelAAtHalf();
      expect(await refunded(B)).toBe(NOTE_CENTS);
      expect(await cancel(B)).toBe(PAID_CENTS - NOTE_CENTS);
    });

    it("the same, on a cancellation recorded before the ledger's kept figures (#3611): read from its paid figure", async () => {
      await sharedNote({ a: "card", b: "bank" });
      await refundNoteByHand();
      await refundPercentage(50);
      expect(await cancel(A)).toBe(HALF);
      const event = await prisma.bookingEvent.findFirstOrThrow({ where: { bookingId: A.booking, type: "CANCELLED" } });
      const { ledger: _ledger, ...older } = event.snapshot as Record<string, unknown>;
      await prisma.bookingEvent.update({ where: { id: event.id }, data: { snapshot: older as never } });
      await syncCancellationNote(A, HALF);
      await refundPercentage(100);
      expect(await cancel(B)).toBe(PAID_CENTS - NOTE_CENTS);
    });

    it("THE LIMIT, a cancellation with no record: the $175 kept reads as held for the note, so B gives back $400 and its $50 is not found", async () => {
      await sharedNote({ a: "card", b: "bank" });
      await refundNoteByHand();
      await refundPercentage(50);
      expect(await cancel(A)).toBe(HALF);
      await prisma.bookingEvent.deleteMany({ where: { bookingId: A.booking, type: "CANCELLED" } });
      await syncCancellationNote(A, HALF);
      await refundPercentage(100);
      // Out: $50 + $175 + $400 = $625 of the $750 that came in; the member is $50 ahead of the policy.
      expect(await cancel(B)).toBe(PAID_CENTS);
    });
  });

  // ---------------------------------------------------------------- a card refund on A reaches B at once

  // MUTATION: drop `recountAfterCardReturn` from `recordStripeRefundsAgainstTransaction` and B stays at $0.
  describe("a refund made on A's card in Stripe's dashboard reaches B without a Xero sync", () => {
    const dashboard = async (cents: number) => {
      const { syncRefundsFromStripeCharge } = await import("@/lib/payment-transactions");
      await syncRefundsFromStripeCharge({
        paymentIntentId: A.intent, stripeChargeId: A.charge, refundedAmountCents: cents,
        refunds: [{ id: `re_${PREFIX}dashboard`, object: "refund", amount: cents, currency: "nzd", status: "succeeded", reason: "requested_by_customer", created: Math.floor(Date.now() / 1000), charge: A.charge, payment_intent: A.intent, metadata: {} }] as unknown as Stripe.Refund[] as never,
      });
    };

    it("all $400: B gives back $350, $750 in all, and the refund replayed moves nothing", async () => {
      await sharedNote({ a: "card", b: "bank" });
      for (let replay = 0; replay < 2; replay += 1) {
        await dashboard(PAID_CENTS);
        expect([await refunded(A), await refunded(B)]).toEqual([PAID_CENTS, NOTE_CENTS]);
      }
      expect(await cancel(B)).toBe(PAID_CENTS - NOTE_CENTS);
    });

    it("a $20 goodwill refund, then B, then A: $20 + $380 + $350 = $750", async () => {
      await sharedNote({ a: "card", b: "bank" });
      await dashboard(2_000);
      expect(await refunded(B)).toBe(2_000);
      expect([await cancel(B), await cancel(A)]).toEqual([38_000, A_FINAL_CENTS]);
    });

    it("raises no alert that Xero shows less than Stripe refunded on A: A itself is not decided again", async () => {
      const { notifyXeroSyncError } = await import("@/lib/xero-error-alert");
      await sharedNote({ a: "card", b: "bank" });
      vi.mocked(notifyXeroSyncError).mockClear();
      await dashboard(PAID_CENTS);
      expect(await refunded(B)).toBe(NOTE_CENTS);
      expect(notifyXeroSyncError).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------- money A owes already

  it("MUTATION: a card refund A still owes is not held for the note: a second cut's $50, owed and not yet made, leaves B at $350", async () => {
    await sharedNote({ a: "card", b: "bank" });
    await refundNoteByHand();
    await postHistoryEdit(prisma, NAMES, A.booking, `${A.edit}-second`, { reprice: { guestId: `${A.booking}-g1`, stayDate: D2, priceCents: 10_000 - NOTE_CENTS }, changeFeeCents: 0 });
    const [charge] = await prisma.paymentTransaction.findMany({ where: { paymentId: A.payment } });
    const key = `booking_modification_refund_${A.edit}-second`;
    await prisma.paymentRecoveryOperation.create({
      data: {
        type: "REFUND_BOOKING_MODIFICATION", status: "PENDING", bookingId: A.booking, paymentId: A.payment, paymentIntentId: A.intent, amountCents: NOTE_CENTS,
        idempotencyKey: key, stripeKeyPrefix: key, allocationPlan: [{ paymentTransactionId: charge!.id, amountCents: NOTE_CENTS }],
      },
    });
    const { recountAfterCardReturn } = await import("@/lib/xero-inbound/shared-note-recount");
    await recountAfterCardReturn(A.payment, "test");
    // MUTATION: leave `cancelNotOwnedCents` out of `liveHeldCents` and B reads $0, then gives back $400: $800 in all.
    expect(await refunded(B)).toBe(NOTE_CENTS);
    expect(await cancel(B)).toBe(PAID_CENTS - NOTE_CENTS);
  });

  it("two bookings sharing notes both ways: a refund on A never decides A again, so no false alert that Xero shows less than Stripe", async () => {
    await sharedNote({ a: "card", b: "bank" });
    const { notifyXeroSyncError } = await import("@/lib/xero-error-alert");
    const back = `${PREFIX}cn-b-edit`;
    await prisma.bookingModification.create({ data: { id: B.edit, bookingId: B.booking, memberId: NAMES.memberId, modificationType: "GUEST_REMOVE", previousData: {}, newData: {}, priceDiffCents: -1_000 } });
    await linkNote("BookingModification", B.edit, back, "MODIFICATION_CREDIT_NOTE", 1_000);
    await xeroNote(back, 1_000, [[A.invoice, 1_000]]);
    vi.mocked(notifyXeroSyncError).mockClear();
    await refundNoteByHand([["more", 10_000]]);
    // MUTATION: drop `followSpills: false` from `recountAfterCardReturn` and A is decided, and alerted.
    expect(vi.mocked(notifyXeroSyncError).mock.calls.filter(([alert]) => alert.errorMessage.includes(A.payment))).toEqual([]);
  });

  /** An edit's refund the treasurer sends by hand (a dispute holds the card), open. */
  const promiseByHand = async (editId: string, cents = NOTE_CENTS) => {
    const { editRefundHandBackOccurrenceKey } = await import("@/lib/manual-refund-task-settlement-rules");
    return prisma.manualRefundTask.create({
      data: {
        bookingId: A.booking, paymentId: A.payment, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: editRefundHandBackOccurrenceKey(editId),
        amountCents: cents, raisedAmountCents: cents, status: "OPEN", reason: "test",
      },
    });
  };
  const closeTask = async (taskId: string, resolution: "completed" | "dismissed") => {
    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    const shared = { taskId, actingMemberId: NAMES.officerId, note: "test", recordedNightPrices: null };
    await resolveManualRefundTask(
      resolution === "dismissed" ? { ...shared, resolution, dismissReason: "raised-in-error" } : { ...shared, resolution, confirmedAmountCents: null, direction: "REFUND_TO_MEMBER" },
      CLUB_FORMAT_TEST,
    );
  };
  const recountB = async () => (await import("@/lib/xero-inbound/shared-note-recount")).recountAfterCardReturn(A.payment, "test");

  // MUTATION, both: drop the recount after the closure's commit (`manual-refund-task-resolution.ts`) and B does not move.
  it("a second cut's $50 promised by hand is not held; dismissed, it is A's again and B gives back $400, $750 in all", async () => {
    await sharedNote({ a: "card", b: "bank" });
    await refundNoteByHand();
    const second = `${A.edit}-second`;
    await postHistoryEdit(prisma, NAMES, A.booking, second, { reprice: { guestId: `${A.booking}-g1`, stayDate: D2, priceCents: 10_000 - NOTE_CENTS }, changeFeeCents: 0 });
    const task = await promiseByHand(second);
    await recountB();
    expect(await refunded(B)).toBe(NOTE_CENTS);
    await closeTask(task.id, "dismissed");
    expect(await refunded(B)).toBe(0);
    // THE LIMIT: the second cut's own $50 reads as held for the note. $50 + $400 + $300 is still the $750 that came in.
    expect([await cancel(B), await cancel(A)]).toEqual([PAID_CENTS, 30_000]);
  });

  it("the note's own $50 promised by hand and then paid: B counts it at once", async () => {
    await sharedNote({ a: "card", b: "bank" });
    const task = await promiseByHand(A.edit);
    await recountB();
    // THE LIMIT: while the note's own cut is still to be paid by hand, the note is no refund yet (#4315), so B counts nothing.
    expect(await refunded(B)).toBe(0);
    await closeTask(task.id, "completed");
    expect(await refunded(B)).toBe(NOTE_CENTS);
    expect([await cancel(B), await cancel(A)]).toEqual([A_FINAL_CENTS, A_FINAL_CENTS]);
  });

  it("MUTATION: an approved refund request on a cancelled A is owed from then, before Stripe has made it, so B gives back $350", async () => {
    await sharedNote({ a: "card", b: "bank" });
    expect(await cancel(A)).toBe(A_FINAL_CENTS);
    const [charge] = await prisma.paymentTransaction.findMany({ where: { paymentId: A.payment } });
    await prisma.paymentRecoveryOperation.create({
      data: {
        type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", bookingId: A.booking, paymentId: A.payment, paymentIntentId: A.intent, amountCents: NOTE_CENTS,
        idempotencyKey: `refund_request_refund_recovery_${PREFIX}request`, stripeKeyPrefix: `refund_request_${PREFIX}request`,
        allocationPlan: [{ paymentTransactionId: charge!.id, amountCents: NOTE_CENTS }],
      },
    });
    await recountB();
    // MUTATION: leave `notOwnedCents` out of `cancelledHeldCents` and B reads $0: $400 + $350 + the $50 still to go is $800.
    expect(await refunded(B)).toBe(NOTE_CENTS);
    expect(await cancel(B)).toBe(A_FINAL_CENTS);
  });

  it("THE LIMIT, B finished first: $50 refunded on A's card after B gave back $400 cannot be taken back from B, so $800 goes out", async () => {
    await sharedNote({ a: "card", b: "bank" });
    expect(await cancel(B)).toBe(PAID_CENTS);
    await refundNoteByHand();
    expect(await cancel(A)).toBe(A_FINAL_CENTS);
  });

  // ---------------------------------------------------------------- A paid partly with account credit; A raised again

  describe("A cost $400, $300 by card and $100 from account credit, and was cut to $350", () => {
    const CARD = 30_000;
    const CREDIT = 10_000;

    /** `capped`: cut through #3809's settlement, whose history row makes a cancellation cap the credit at the new price. */
    async function creditA(capped: boolean) {
      await invoiced(A, "card");
      await prisma.memberCredit.createMany({
        data: [
          { memberId: NAMES.memberId, amountCents: CREDIT, type: "ADMIN_ADJUSTMENT", description: "opening credit" },
          { memberId: NAMES.memberId, amountCents: -CREDIT, type: "BOOKING_APPLIED", description: "applied", appliedToBookingId: A.booking },
        ],
      });
      await prisma.payment.update({ where: { id: A.payment }, data: { amountCents: CARD, creditAppliedCents: CREDIT } });
      await settleHistoryByCard(A.booking, CARD);
      await cutA("card");
      if (capped) await prisma.bookingModification.update({ where: { id: A.edit }, data: { newData: { appliedCreditGiveBack: { basisCents: 0, givenBackCents: 0 } } } });
      await noteReachesB("bank");
    }

    /** What A gives back in all: its card refund and its credit restored. */
    async function cancelWithCredit() {
      const { cancelBooking } = await import("@/lib/booking-cancel");
      expect((await cancelBooking(A.booking, NAMES.memberId, "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card")).status).toBe(200);
      const { card, credit } = await givenBack(A);
      return card + credit;
    }

    it.each([
      { label: "before #3809, its credit uncapped", capped: false, a: 40_000, b: 35_000 },
      { label: "through #3809", capped: true, a: 35_000, b: 40_000 },
    ])("cut $label: A gives back $a cents and B $b, whichever goes first", async ({ capped, a, b }) => {
      await creditA(capped);
      expect(await cancel(B)).toBe(b);
      expect(await cancelWithCredit()).toBe(a);
      expect(a + b).toBe(75_000);
    });

    it.each([{ capped: false, a: 40_000, b: 35_000 }, { capped: true, a: 35_000, b: 40_000 }])("A first, capped $capped: the same", async ({ capped, a, b }) => {
      await creditA(capped);
      expect(await cancelWithCredit()).toBe(a);
      await linkNote("Payment", A.payment, A.cancelNote, "REFUND_CREDIT_NOTE", CARD);
      await xeroNote(A.cancelNote, CARD, [[A.invoice, CARD]]);
      expect(await cancel(B)).toBe(b);
    });

    describe.each([
      { label: "before #3809, its credit uncapped", capped: false, aCredit: CREDIT, owed: CARD, b: 35_000 },
      { label: "through #3809", capped: true, aCredit: 5_000, owed: CARD, b: PAID_CENTS },
    ])("cut $label, and the bank takes back all 300 dollars of its card", ({ capped, aCredit, owed, b }) => {
      it.each([["B then A", false], ["A then B", true]] as const)("%s: 750 dollars in all", async (_order, aFirst) => {
        await creditA(capped);
        await recordDispute(CARD, "lost");
        const cancelA = async () => {
          expect(await cancelAndSettleA(CARD, owed)).toBe(0);
          expect(await givenBack(A)).toEqual({ card: 0, credit: aCredit });
        };
        if (aFirst) await cancelA();
        expect(await cancel(B)).toBe(b);
        if (!aFirst) await cancelA();
        expect(CARD + aCredit + b).toBe(75_000);
      });
    });

    it("MUTATION: a second $50 cut paid back by hand before all $300 is lost: the bank took that $50 again, so B gives back $350, $750 in all", async () => {
      // MUTATION: keep `cardLeftCents` from going below 0 in `readCardAnchorHeldCents` and B gives back $400: $800.
      await creditA(true);
      const second = `${A.edit}-second`;
      await postHistoryEdit(prisma, NAMES, A.booking, second, { reprice: { guestId: `${A.booking}-g1`, stayDate: D2, priceCents: 10_000 - NOTE_CENTS }, changeFeeCents: 0 });
      await closeTask((await promiseByHand(second)).id, "completed");
      await recordDispute(CARD, "lost");
      expect(await cancel(B)).toBe(A_FINAL_CENTS);
      expect(await cancelAndSettleA(CARD, CARD - NOTE_CENTS)).toBe(0);
      expect(await givenBack(A)).toEqual({ card: 0, credit: NOTE_CENTS });
      expect(NOTE_CENTS + CARD + A_FINAL_CENTS + NOTE_CENTS).toBe(75_000);
    });

    it.each([
      { order: "loss, A, B", b: 37_500, out: 75_000 },
      { order: "loss, B, A", b: A_FINAL_CENTS, out: 72_500 },
      { order: "loss, A, A's refund by hand closed, B", b: 37_500, out: 75_000 },
      { order: "A, loss, B", b: 37_500, out: 75_000 },
    ])("THE LIMIT, the same with A cancelled at 50%, $order: B gives back $b cents, $out in all", async ({ order, b, out }) => {
      // A's cancellation keeps $25 of its credit, which then covers $25 of the loss. B learns of it at its next recount,
      // which its own cancellation runs first (ALP-1230), so only B cancelled before A misses it. It can only leave B's member
      // short, never pay out more than came in.
      await creditA(true);
      const second = `${A.edit}-second`;
      await postHistoryEdit(prisma, NAMES, A.booking, second, { reprice: { guestId: `${A.booking}-g1`, stayDate: D2, priceCents: 10_000 - NOTE_CENTS }, changeFeeCents: 0 });
      await closeTask((await promiseByHand(second)).id, "completed");
      let taskId = "";
      let gaveB = 0;
      const steps: Record<string, () => Promise<unknown>> = {
        loss: () => recordDispute(CARD, "lost"),
        A: async () => {
          if (order.startsWith("A")) await recordDispute(CARD, "needs_response");
          await refundPercentage(50);
          taskId = (await cancelDisputedA(12_500)).id;
          await refundPercentage(100);
        },
        "A's refund by hand closed": () => dismissAsLost(taskId),
        B: async () => { gaveB = await cancel(B); },
      };
      for (const step of order.split(", ")) await steps[step]!();
      expect(gaveB).toBe(b);
      const restored = (await givenBack(A)).credit;
      expect(restored).toBe(2_500);
      expect(NOTE_CENTS + CARD + restored + gaveB).toBe(out);
    });
  });

  describe("A cut to $350, then raised to $400 again with the extra $50 unpaid", () => {
    const raiseA = () =>
      postHistoryEdit(prisma, NAMES, A.booking, `${A.edit}-raise`, { reprice: { guestId: `${A.booking}-g2`, stayDate: D2, priceCents: 10_000 }, changeFeeCents: 0 });

    it("raised before the note reaches B: B gives back $350 and A $400, $750 in all", async () => {
      await invoiced(A, "card");
      await paid(A, "card");
      await cutA("card");
      await raiseA();
      await noteReachesB("bank");
      expect(await cancel(B)).toBe(PAID_CENTS - NOTE_CENTS);
      expect(await cancel(A)).toBe(PAID_CENTS);
    });

    it("MUTATION: raised after it, with no Xero note sync since: B's cancel reads what a recount would count (ALP-1230), so the same $750", async () => {
      await sharedNote({ a: "card", b: "bank" });
      await raiseA();
      // MUTATION: leave `readUncountedNoteRefunds` out of `readHeldBankRefund` and B gives back $400: $800 in all.
      expect(await cancel(B)).toBe(PAID_CENTS - NOTE_CENTS);
      expect(await cancel(A)).toBe(PAID_CENTS);
    });
  });

  // ---------------------------------------------------------------- a cut whose own policy kept part of it

  // The commonest late cut from before #3993: A paid $400 and the policy gave $25 back of the cut, on the card and as a $25
  // note; the note paid B, so B's member paid $375 and $775 came in. What the policy kept is the club's, not held for the note.
  // MUTATION: drop `bookingEditPolicyKeptCents` from `readCardAnchorHeldCents` and each case with the $25 back gives B $400.
  describe.each([
    { cut: "a 50 dollar cut at 50%, 25 kept", cutCents: 5_000 },
    { cut: "a 100 dollar cut at 25%, 75 kept", cutCents: 10_000 },
  ])("$cut", ({ cutCents }) => {
    const BACK = 2_500;
    // B first reads a live A, A first a cancelled one.
    it.each(
      ORDERS.slice(0, 2).flatMap(([label, order]) =>
        [false, true].flatMap((noteSynced) => [
          { label, order, noteSynced, back: true, b: PAID_CENTS - BACK, state: "already back on the card" },
          { label, order, noteSynced, back: false, b: PAID_CENTS, state: "never gone back" },
        ]),
      ),
    )("$label, the note's money $state, cancellation note synced: $noteSynced: B gives back $b cents and the club keeps its share", async ({ order, noteSynced, back, b }) => {
      await invoiced(A, "card");
      await paid(A, "card");
      await cutA("card", { cutCents, noteCents: BACK });
      if (back) await refundNoteByHand([], BACK);
      await noteReachesB("bank", BACK);
      const gave = await cancelInOrder(order, noteSynced);
      expect(gave).toEqual(order.map((entry) => (entry === A ? PAID_CENTS - cutCents : b)));
      // $775 came in: all but what the policy kept has gone back.
      expect((back ? BACK : 0) + gave[0]! + gave[1]!).toBe(PAID_CENTS + PAID_CENTS - BACK - (cutCents - BACK));
    });
  });

  it("the $25 already back, then A raised to $400 again and the extra $50 unpaid: the kept $25 now pays for A, and nothing is taken off twice", async () => {
    await invoiced(A, "card");
    await paid(A, "card");
    await cutA("card", { cutCents: 5_000, noteCents: 2_500 });
    await refundNoteByHand([], 2_500);
    await postHistoryEdit(prisma, NAMES, A.booking, `${A.edit}-raise`, { reprice: { guestId: `${A.booking}-g2`, stayDate: D2, priceCents: 10_000 }, changeFeeCents: 0 });
    await noteReachesB("bank", 2_500);
    // Out: $25 + $375 + $375 = $775, all that came in.
    expect([await cancel(B), await cancel(A)]).toEqual([37_500, 37_500]);
  });

  describe("the note's $50 back on A's card, then a second cut of $100 at 50%: $50 back, $50 kept", () => {
    async function secondCut(recorded: boolean) {
      await invoiced(A, "card");
      await paid(A, "card");
      await cutA("card");
      const second = `${A.edit}-second`;
      await postHistoryEdit(prisma, NAMES, A.booking, second, { reprice: { guestId: `${A.booking}-g1`, stayDate: D2, priceCents: 0 }, changeFeeCents: 0 });
      if (recorded) await recordKept(second, NOTE_CENTS);
      await refundNoteByHand([["second-cut", NOTE_CENTS]]);
      await noteReachesB("bank");
    }

    it("the kept $50 is the club's: B gives back $350 and A $250, $700 of the $750 that came in", async () => {
      await secondCut(true);
      expect([await cancel(B), await cancel(A)]).toEqual([PAID_CENTS - NOTE_CENTS, 25_000]);
    });

    it("THE LIMIT, money kept that no edit recorded: it reads as held for the note, so B gives back $400", async () => {
      await secondCut(false);
      expect([await cancel(B), await cancel(A)]).toEqual([PAID_CENTS, 25_000]);
    });
  });

  // ---------------------------------------------------------------- a lost card dispute on A

  /** Stripe's dispute on A's card for `cents`, as its webhook records it. Every event here is newer than the one before. */
  async function recordDispute(cents: number, status: "needs_response" | "lost" | "won", intent = A.intent) {
    const { recordStripeDispute } = await import("@/lib/stripe-dispute");
    vi.spyOn(await import("@/lib/email"), "sendAdminStripeDisputeAlert").mockResolvedValue("sent");
    const created = 1_780_000_000;
    const dispute = {
      id: `dp_${PREFIX}card`, object: "dispute", amount: cents, currency: "nzd", reason: "fraudulent", status,
      charge: `ch_${intent}`, payment_intent: intent, created, balance_transactions: [],
    } as unknown as Stripe.Dispute;
    const event = {
      id: `evt_${PREFIX}${status}`, type: status === "needs_response" ? "charge.dispute.created" : "charge.dispute.closed",
      livemode: false, created: created + { needs_response: 0, lost: 1, won: 2 }[status],
    } as Stripe.Event;
    await recordStripeDispute(dispute, event, CLUB_FORMAT_TEST);
  }

  /** A cancelled while its card is disputed: nothing goes back on the card, and its $350 (unless told) waits for the treasurer. */
  async function cancelDisputedA(owedCents = A_FINAL_CENTS) {
    const { cancelBooking } = await import("@/lib/booking-cancel");
    expect(await cancelBooking(A.booking, NAMES.memberId, "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card"))
      .toMatchObject({ status: 200, data: { refundMethod: "manual", refundDisputed: true } });
    const task = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId: A.booking, status: "OPEN" } });
    expect(task.amountCents).toBe(owedCents);
    return task;
  }

  /** The officer dismisses a hand-back the lost dispute covers. */
  async function dismissAsLost(taskId: string) {
    const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
    await resolveManualRefundTask({ taskId, resolution: "dismissed", note: "Dispute lost", actingMemberId: NAMES.officerId, recordedNightPrices: null }, CLUB_FORMAT_TEST);
  }

  /** The officer takes `lostCents` off A's hand-back. The door recounts nothing: owed falls by what gone back rises, so a recount finds the same. */
  async function reduceHandBack(taskId: string, lostCents: number, owedCents = A_FINAL_CENTS) {
    const { reduceDisputedHandBack } = await import("@/lib/manual-refund-task-dispute-reduction");
    expect(await reduceDisputedHandBack({ taskId, actingMemberId: NAMES.officerId, expectedAmountCents: owedCents, expectedReducedByCents: lostCents }))
      .toMatchObject({ stillOwedCents: owedCents - lostCents });
    const before = await refunded(B);
    await recountB();
    expect(await refunded(B)).toBe(before);
  }

  it("MUTATION: the bank takes back all $400 of A: B gives back $350 and A nothing more, $750 in all", async () => {
    // MUTATION: count only what hand-backs took off (`lossAppliedOnPayment`), or drop the recount in `recordStripeDispute`, and B gives back $400: $800.
    await sharedNote({ a: "card", b: "bank" });
    await recordDispute(PAID_CENTS, "lost");
    expect(await cancel(B)).toBe(A_FINAL_CENTS);
    // A cancelled after it: the $350 may not be paid, only dismissed.
    const task = await cancelDisputedA();
    await expect(closeTask(task.id, "completed")).rejects.toThrow(/dispute/i);
    await dismissAsLost(task.id);
    expect(await givenBack(A)).toEqual({ card: 0, credit: 0 });
  });

  it("the same with A cancelled first: dismissing its hand-back leaves B at $350", async () => {
    await sharedNote({ a: "card", b: "bank" });
    await recordDispute(PAID_CENTS, "needs_response");
    const task = await cancelDisputedA();
    expect(await refunded(B)).toBe(0);
    await recordDispute(PAID_CENTS, "lost");
    expect(await refunded(B)).toBe(NOTE_CENTS);
    await dismissAsLost(task.id);
    expect(await cancel(B)).toBe(A_FINAL_CENTS);
  });

  it("a dispute open, or won without ever being lost, moves nothing: B gives back $400", async () => {
    await sharedNote({ a: "card", b: "bank" });
    await recordDispute(PAID_CENTS, "needs_response");
    expect(await refunded(B)).toBe(0);
    await recordDispute(PAID_CENTS, "won");
    expect(await cancel(B)).toBe(PAID_CENTS);
  });

  it("a late win gives the note back to A, on a replay too: B gives back $400", async () => {
    await sharedNote({ a: "card", b: "bank" });
    await recordDispute(PAID_CENTS, "lost");
    expect(await refunded(B)).toBe(NOTE_CENTS);
    await recordDispute(PAID_CENTS, "won");
    expect(await refunded(B)).toBe(0);
    await recordDispute(PAID_CENTS, "won");
    expect(await cancel(B)).toBe(PAID_CENTS);
  });

  it("a late win after A's hand-back was dismissed: it is owed again, and the note is A's again: $350 and $400", async () => {
    await sharedNote({ a: "card", b: "bank" });
    await recordDispute(PAID_CENTS, "needs_response");
    const task = await cancelDisputedA();
    await recordDispute(PAID_CENTS, "lost");
    await dismissAsLost(task.id);
    expect(await refunded(B)).toBe(NOTE_CENTS);
    await recordDispute(PAID_CENTS, "won");
    expect(await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ status: "OPEN", amountCents: A_FINAL_CENTS });
    expect(await cancel(B)).toBe(PAID_CENTS);
  });

  it("a $370 loss covers A's open $350 hand-back and $20 of the note: B gives back $380, $750 in all", async () => {
    await sharedNote({ a: "card", b: "bank" });
    await recordDispute(37_000, "needs_response");
    await cancelDisputedA();
    await recordDispute(37_000, "lost");
    expect(await cancel(B)).toBe(38_000);
  });

  /** A cancelled while disputed, and its refund by hand then settled as the officer may: less the loss and paid, or all of it lost. Returns what went back by hand. */
  async function cancelAndSettleA(lostCents: number, owedCents = A_FINAL_CENTS) {
    const task = await cancelDisputedA(owedCents);
    if (lostCents >= owedCents) {
      await dismissAsLost(task.id);
      return 0;
    }
    if (lostCents > 0) await reduceHandBack(task.id, lostCents, owedCents);
    await closeTask(task.id, "completed");
    return owedCents - lostCents;
  }

  // A loss comes off A's own price first, live or cancelled, so B gives back the same whichever goes first. No recount runs at
  // A's cancellation: what A holds does not change there. MUTATION: take the loss off the note first (the unapplied part counted
  // in `returnedCents`) and the first four rows pay $730 or $700.
  describe.each([
    { lostCents: 2_000, b: PAID_CENTS },
    { lostCents: 5_000, b: PAID_CENTS },
    { lostCents: 10_000, b: PAID_CENTS },
    { lostCents: 35_000, b: PAID_CENTS },
    { lostCents: 37_000, b: 38_000 },
    { lostCents: PAID_CENTS, b: A_FINAL_CENTS },
  ])("$lostCents cents of A's card lost", ({ lostCents, b }) => {
    it.each([["B then A", false], ["A then B", true]] as const)("%s: B gives back what it should, 750 dollars in all", async (_label, aFirst) => {
      await sharedNote({ a: "card", b: "bank" });
      await recordDispute(lostCents, "lost");
      expect(await refunded(B)).toBe(PAID_CENTS - b);
      let byHand = aFirst ? await cancelAndSettleA(lostCents) : 0;
      expect(await cancel(B)).toBe(b);
      if (!aFirst) byHand = await cancelAndSettleA(lostCents);
      expect(await givenBack(A)).toEqual({ card: 0, credit: 0 });
      expect(lostCents + b + byHand).toBe(75_000);
    });
  });

  it.each([["B then A", false], ["A then B", true]] as const)("MUTATION: a 50 dollar cut half kept by the policy, 370 lost, %s: the loss takes the club's 25 before the note's, so B gives back 400", async (_label, aFirst) => {
    // MUTATION: take the policy's share off after the loss and B gives back $380, $20 short.
    await invoiced(A, "card");
    await paid(A, "card");
    await cutA("card", { cutCents: NOTE_CENTS, noteCents: 2_500 });
    await noteReachesB("bank", 2_500);
    await recordDispute(37_000, "lost");
    if (aFirst) await cancelAndSettleA(37_000);
    expect(await cancel(B)).toBe(PAID_CENTS);
    if (!aFirst) expect(await cancelAndSettleA(37_000)).toBe(0);
    // $370 + $400 of the $775 that came in: the club keeps $5 of its $25.
  });

  it.each([
    { lostCents: 2_000, backCents: NOTE_CENTS, b: PAID_CENTS },
    { lostCents: 37_000, backCents: NOTE_CENTS, b: 38_000 },
    { lostCents: 37_000, backCents: 2_500, b: 38_000 },
  ])("MUTATION: $lostCents cents lost, then a second 50 dollar cut with $backCents owed by hand: B stays at the same figure, and a recount finds it", async ({ lostCents, backCents, b }) => {
    await sharedNote({ a: "card", b: "bank" });
    await recordDispute(lostCents, "lost");
    const second = `${A.edit}-second`;
    await postHistoryEdit(prisma, NAMES, A.booking, second, { reprice: { guestId: `${A.booking}-g1`, stayDate: D2, priceCents: 10_000 - NOTE_CENTS }, changeFeeCents: 0 });
    await recordKept(second, NOTE_CENTS - backCents);
    const task = await promiseByHand(second, backCents);
    const same = async () => {
      const before = await refunded(B);
      await recountB();
      expect([before, await refunded(B)]).toEqual([PAID_CENTS - b, PAID_CENTS - b]);
    };
    await same();
    const byHand = Math.max(0, backCents - lostCents);
    if (byHand === 0) await dismissAsLost(task.id);
    else {
      await reduceHandBack(task.id, lostCents, backCents);
      await closeTask(task.id, "completed");
    }
    await same();
    expect(await cancel(B)).toBe(b);
    expect(lostCents + byHand + b + (await cancelAndSettleA(Math.max(0, lostCents - backCents), 30_000))).toBe(75_000);
  });

  // ---- a card refund A is owed that has not gone through when the dispute is lost

  const cardHolding = async () => (await prisma.paymentTransaction.findFirstOrThrow({ where: { paymentId: A.payment, stripePaymentIntentId: A.intent } })).id;
  /** A card refund owed on A and not yet made, as its door leaves the row; `charge` is the one it will come out of. */
  async function oweOnCard(editId: string, charge: { id: string; intent: string }, cents = NOTE_CENTS) {
    const key = `booking_modification_refund_${editId}`;
    await prisma.paymentRecoveryOperation.create({
      data: {
        type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", bookingId: A.booking, paymentId: A.payment, paymentIntentId: charge.intent, amountCents: cents,
        idempotencyKey: key, stripeKeyPrefix: key, allocationPlan: [{ paymentTransactionId: charge.id, amountCents: cents }],
      },
    });
  }
  /** A second $50 off A, $300 now; a third makes it $250. */
  async function cutAgain(name: "second" | "third" = "second") {
    const id = `${A.edit}-${name}`;
    await postHistoryEdit(prisma, NAMES, A.booking, id, { reprice: { guestId: `${A.booking}-g1`, stayDate: D2, priceCents: name === "second" ? NOTE_CENTS : 0 }, changeFeeCents: 0 });
    return id;
  }

  // MUTATION: leave `withinOwedCardCents` out of `unappliedLossCents` and every row but the $400 one leaves B short.
  it.each([
    { lostCents: 2_000, b: PAID_CENTS },
    { lostCents: 10_000, b: PAID_CENTS },
    { lostCents: 35_000, b: PAID_CENTS },
    { lostCents: 37_000, b: 38_000 },
    { lostCents: PAID_CENTS, b: A_FINAL_CENTS },
  ])("MUTATION: A cancelled and Stripe refused its 350 dollar card refund, then $lostCents cents lost: the refund still owed gives the loss up, so B gives back $b, 750 dollars in all", async ({ lostCents, b }) => {
    await sharedNote({ a: "card", b: "bank" });
    stripeRaceHooks.refund = async () => { throw new Error("Stripe refused the refund"); };
    const { cancelBooking } = await import("@/lib/booking-cancel");
    expect((await cancelBooking(A.booking, NAMES.memberId, "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card")).status).toBe(200);
    expect(await prisma.paymentRecoveryOperation.findMany({ where: { paymentId: A.payment, status: { not: "SUCCEEDED" } }, select: { amountCents: true } })).toEqual([{ amountCents: A_FINAL_CENTS }]);
    expect([await refunded(A), await prisma.manualRefundTask.count({ where: { bookingId: A.booking } })]).toEqual([0, 0]);
    await recordDispute(lostCents, "lost");
    expect(await refunded(B)).toBe(PAID_CENTS - b);
    expect(await cancel(B)).toBe(b);
    expect(lostCents + Math.max(0, A_FINAL_CENTS - lostCents) + b).toBe(75_000);
  });

  it("MUTATION: A live with a second $50 cut's card refund owed, then $350 lost: B gives back $400, $750 in all", async () => {
    await sharedNote({ a: "card", b: "bank" });
    await oweOnCard(await cutAgain(), { id: await cardHolding(), intent: A.intent });
    await recordDispute(A_FINAL_CENTS, "lost");
    expect(await cancel(B)).toBe(PAID_CENTS);
    expect(A_FINAL_CENTS + PAID_CENTS).toBe(75_000);
  });

  it.each([{ lostCents: 5_000, b: PAID_CENTS }, { lostCents: 35_000, b: PAID_CENTS }, { lostCents: 37_000, b: 38_000 }, { lostCents: PAID_CENTS, b: A_FINAL_CENTS }])(
    "$lostCents cents lost with 50 dollars owed by hand and 50 owed on the card: each lost cent comes off one of them, so B gives back $b",
    async ({ lostCents, b }) => {
      await sharedNote({ a: "card", b: "bank" });
      await promiseByHand(await cutAgain());
      await oweOnCard(await cutAgain("third"), { id: await cardHolding(), intent: A.intent });
      await recordDispute(lostCents, "lost");
      expect(await cancel(B)).toBe(b);
    },
  );

  /** A second card charge on A: `cents` more taken, in the payment's total. */
  async function secondCharge(cents: number) {
    const intent = `${A.intent}-2`;
    const { id } = await prisma.paymentTransaction.create({
      data: { paymentId: A.payment, kind: "ADDITIONAL", source: "STRIPE", status: "SUCCEEDED", amountCents: cents, refundedAmountCents: 0, stripePaymentIntentId: intent, reason: "test" },
    });
    return { id, intent };
  }

  it("MUTATION: a refund owed on A's other charge still goes out in full, so it gives none of the loss up: B gives back $350, $750 in all", async () => {
    // $350 on the first card charge and $50 on a second, which owes the second cut's $50. The bank takes the first charge's $350.
    // MUTATION: set the loss against what all of A's charges owe together and B gives back $400: $800.
    await sharedNote({ a: "card", b: "bank" });
    await prisma.paymentTransaction.update({ where: { id: await cardHolding() }, data: { amountCents: A_FINAL_CENTS } });
    await oweOnCard(await cutAgain(), await secondCharge(NOTE_CENTS));
    await recordDispute(A_FINAL_CENTS, "lost");
    expect(await cancel(B)).toBe(A_FINAL_CENTS);
    expect(A_FINAL_CENTS + NOTE_CENTS + A_FINAL_CENTS).toBe(75_000);
  });

  it.each([{ on: "duplicate", b: PAID_CENTS }, { on: "booking's own", b: A_FINAL_CENTS }] as const)(
    "MUTATION: A's card charged twice, the duplicate's 400 dollar refund owed, and the $on charge lost: B gives back $b cents",
    async ({ on, b }) => {
      // The duplicate lost is the duplicate given back. The booking's own charge lost leaves the duplicate's refund to go out as well.
      await sharedNote({ a: "card", b: "bank" });
      const duplicate = await secondCharge(PAID_CENTS);
      await prisma.payment.update({ where: { id: A.payment }, data: { amountCents: PAID_CENTS * 2 } });
      await prisma.paymentRecoveryOperation.create({
        data: {
          type: "REFUND_SUPERSEDED_PAYMENT", status: "FAILED", bookingId: A.booking, paymentId: A.payment, paymentTransactionId: duplicate.id, paymentIntentId: duplicate.intent,
          amountCents: PAID_CENTS, idempotencyKey: `${PREFIX}superseded`,
        },
      });
      await recordDispute(PAID_CENTS, "lost", on === "duplicate" ? duplicate.intent : A.intent);
      expect(await cancel(B)).toBe(b);
    },
  );

  it("A never cancelled: after a $20 loss B still gives back $400, so the $20 is between the club and A's member", async () => {
    await sharedNote({ a: "card", b: "bank" });
    await recordDispute(2_000, "lost");
    expect(await cancel(B)).toBe(PAID_CENTS);
    expect(await refunded(A)).toBe(0);
    expect(await prisma.manualRefundTask.count({ where: { bookingId: A.booking } })).toBe(0);
  });

  it.each([
    { lostCents: A_FINAL_CENTS, out: 75_000 },
    { lostCents: 37_000, out: 77_000 },
    { lostCents: PAID_CENTS, out: 80_000 },
  ])("THE LIMIT, $lostCents cents lost after B was cancelled: B's 400 dollars cannot be taken back, so $out cents go out", async ({ lostCents, out }) => {
    await sharedNote({ a: "card", b: "bank" });
    expect(await cancel(B)).toBe(PAID_CENTS);
    await recordDispute(lostCents, "lost");
    expect(lostCents + PAID_CENTS + (await cancelAndSettleA(lostCents))).toBe(out);
  });

  it("THE LIMIT, $50 paid back by hand and then all $400 lost: A alone has cost the club $450, so $800 goes out even with B at $350", async () => {
    await sharedNote({ a: "card", b: "bank" });
    await closeTask((await promiseByHand(await cutAgain())).id, "completed");
    await recordDispute(PAID_CENTS, "lost");
    expect(await cancel(B)).toBe(A_FINAL_CENTS);
    expect(await cancelAndSettleA(PAID_CENTS, 30_000)).toBe(0);
    expect(await givenBack(A)).toEqual({ card: 0, credit: 0 });
    expect(NOTE_CENTS + PAID_CENTS + A_FINAL_CENTS).toBe(80_000);
  });

  it("MUTATION: a $100 loss within A's $350 hand-back counts once, before and after it is taken off: B gives back $400", async () => {
    // MUTATION: take nothing off for the open hand-back in `lostToDisputesCents` and B reads $50 refunded before the reduction.
    await sharedNote({ a: "card", b: "bank" });
    await recordDispute(10_000, "needs_response");
    const task = await cancelDisputedA();
    await recordDispute(10_000, "lost");
    expect(await refunded(B)).toBe(0);
    await reduceHandBack(task.id, 10_000);
    expect(await cancel(B)).toBe(PAID_CENTS);
  });

  it("a lost dispute's $100 taken off A's refund by hand, the $50 already back on its card: nothing is held for the note, $750 in all", async () => {
    await sharedNote({ a: "card", b: "bank" });
    await recordDispute(10_000, "needs_response");
    const task = await cancelDisputedA();
    await refundNoteByHand();
    expect(await refunded(B)).toBe(NOTE_CENTS);
    await recordDispute(10_000, "lost");
    await reduceHandBack(task.id, 10_000);
    await closeTask(task.id, "completed");
    expect(await refunded(B)).toBe(NOTE_CENTS);
    // $50 on the card, $100 through the bank, $250 by hand and B's $350.
    expect(await cancel(B)).toBe(A_FINAL_CENTS);
  });

  it("THE LIMIT: the note's own $50, promised by hand and dismissed because the lost dispute already gave it, is no refund by its note (#4315): B gives back $400, $800 in all", async () => {
    await sharedNote({ a: "card", b: "bank" });
    const task = await promiseByHand(A.edit);
    await recordDispute(NOTE_CENTS, "lost");
    await dismissAsLost(task.id);
    expect(await cancel(B)).toBe(PAID_CENTS);
    expect((await cancelDisputedA()).amountCents).toBe(A_FINAL_CENTS);
  });

  it("the report names a note from before 0.14.0 still open in Xero, before anyone spends it", async () => {
    const { findSharedNoteOwnerChanges } = await import("@/lib/xero-shared-note-owner-report");
    const open = async () => (await findSharedNoteOwnerChanges()).openNotes.filter(({ creditNoteId }) => creditNoteId === NOTE);
    await invoiced(A, "card");
    await paid(A, "card");
    await cutA("card");
    await xeroNote(NOTE, NOTE_CENTS, []);
    expect(await open()).toEqual([]);
    await refundNoteByHand();
    expect(await open()).toEqual([{ creditNoteId: NOTE, anchorPaymentId: A.payment, anchorBookingId: A.booking, anchorGivenBackCents: NOTE_CENTS, openCents: NOTE_CENTS }]);
    await noteReachesB("bank");
    expect(await open()).toEqual([]);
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
