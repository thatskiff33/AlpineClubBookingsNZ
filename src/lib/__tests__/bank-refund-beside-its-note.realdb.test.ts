/**
 * Real-PostgreSQL proofs that a bank transfer gives back no more than was paid
 * where one refund is known only from its Xero credit note and another only from
 * the app (ALP-1230, `INV-PAY-196`), through the REAL edits, the REAL close of a
 * refund task, the REAL note worker and credit-note sync, the REAL cancel and
 * the REAL refund request route.
 *
 * The case: $400 is paid and $360 refunded, which only its note records. An edit
 * hands back the last $40, whose own note is still queued. The cancel used to
 * see $40 left and give it again: $440 on $400.
 *
 * The other half (owner decision, 31 Dec 2026): a note typed into Xero after a
 * refund may be that refund's paperwork or a second refund. The money is held as
 * one request until an officer says which.
 *
 * Amounts are cents. No provider is called. Ordinary Vitest runs skip the file;
 * it cleans its own `race-alp1230-` rows.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanHistories, seedHistoryFixtures } from "./support/booking-ledger-history";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { heldBankRefundBookings } from "./support/held-bank-refund";
import { HAND_BACK_CLUB_KEEPS_NOT_OFFERED, memberDeclinedWords } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { raceSession } from "./support/race-session-double";

vi.mock("@/lib/stripe", async (importOriginal) => (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()));
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "race-alp1230-";

let prisma: PrismaClient;
let priorModules: { xeroIntegration: boolean } | null = null;
const { names, paidBooking, journalledBooking } = heldBankRefundBookings(PREFIX, () => prisma);
type Doors = Awaited<ReturnType<typeof paidBooking>>;

const HELD = (cents: number, status = "PENDING", nth = 1) => ({ id: `held_B_${nth}`, status, cents });

describe.skipIf(!RUN)("a bank transfer refunded beside its credit note (ALP-1230)", { timeout: 120_000 }, () => {
  let b: Doors;

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "ALP-1230");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    await clean();
    await seedHistoryFixtures(prisma, PREFIX);
    await prisma.member.update({ where: { id: names.officerId }, data: { canLogin: true, accessRoles: { create: { role: "ADMIN" } } } });
    await prisma.lodgeSettings.create({ data: { id: names.lodgeId, lodgeId: names.lodgeId, capacity: 200 } });
    await prisma.cancellationPolicy.updateMany({ where: { lodgeId: names.lodgeId }, data: { refundPercentage: 100, creditRefundPercentage: 100 } });
    priorModules = await prisma.clubModuleSettings.findUnique({ where: { id: "default" }, select: { xeroIntegration: true } });
    await prisma.clubModuleSettings.upsert({ where: { id: "default" }, create: { id: "default", xeroIntegration: true }, update: { xeroIntegration: true }, select: { id: true } });
  });
  beforeEach(async () => { b = await paidBooking(); });
  afterEach(async () => {
    vi.restoreAllMocks();
    raceSession.current = null;
    await prisma.xeroSyncOperation.deleteMany({ where: { status: "PENDING", ...(await localIds()) } });
  });
  afterAll(async () => {
    if (!prisma) return;
    try {
      await clean();
    } finally {
      // Left on, a later suite on this database queues Xero work it does not expect. Put back even where the clean-up throws.
      if (priorModules) await prisma.clubModuleSettings.update({ where: { id: "default" }, data: priorModules, select: { id: true } });
      else await prisma.clubModuleSettings.deleteMany({ where: { id: "default" } });
      await prisma.$disconnect();
    }
  });

  /** What Xero work and links of this file's own bookings, payments and edits are filed under. */
  async function localIds() {
    const edits = await prisma.bookingModification.findMany({ where: { bookingId: { startsWith: PREFIX } }, select: { id: true } });
    return { OR: [{ localId: { startsWith: PREFIX } }, { localId: { in: edits.map((edit) => edit.id) } }] };
  }

  /** Only this file's rows: every booking, payment and edit it makes carries its prefix, or belongs to one that does. */
  async function clean() {
    const ours = { startsWith: PREFIX };
    const localId = await localIds();
    await prisma.memberCreditNoteAllocation.deleteMany({ where: { memberCredit: { memberId: ours } } });
    await prisma.xeroObjectLink.deleteMany({ where: { OR: [localId, { xeroObjectId: ours }] } });
    await prisma.xeroSyncOperation.deleteMany({ where: localId });
    await prisma.refundRequest.deleteMany({ where: { bookingId: ours } });
    await prisma.cardRefundDashboardAnswer.deleteMany({ where: { payment: { bookingId: ours } } });
    await prisma.lodgeSettings.deleteMany({ where: { id: ours } });
    await cleanHistories(prisma, PREFIX);
    await prisma.organisation.deleteMany({ where: { id: ours } });
  }

  describe("the brief's case: $360 only its note records, then an edit's last $40", () => {
    it("MUTATION: counts both, so the cancel gives nothing more", async () => {
      await b.typedNote(36_000, { when: "before" });
      await b.cutNight();
      await b.payOpenTask();
      expect(await b.shown()).toEqual({ refunded: 40_000, status: "REFUNDED", onRows: 4_000, leftForAnEdit: 0 });
      expect((await b.cancel()).status).toBe(200);
      expect(await b.given()).toEqual({ paid: [4_000], toPay: [], credit: [] });
      // The $40's own note, raised after the cancel, counts it once.
      expect(await b.raiseQueuedNotes()).toEqual([4_000]);
      expect(await b.shown()).toMatchObject({ refunded: 40_000, status: "REFUNDED", onRows: 40_000 });
      expect(await b.requests()).toEqual([]);
    });

    it("with the edit's note made first, still gives nothing more", async () => {
      await b.typedNote(36_000, { when: "before" });
      await b.cutNight();
      await b.payOpenTask();
      expect(await b.raiseQueuedNotes()).toEqual([4_000]);
      expect(await b.shown()).toMatchObject({ refunded: 40_000, leftForAnEdit: 0 });
      await b.cancel();
      expect(await b.given()).toEqual({ paid: [4_000], toPay: [], credit: [] });
    });

    it("counts a note applied to no invoice, which used to let $600 out", async () => {
      await b.typedNote(36_000, { when: "before", applied: false });
      await b.cutNight();
      await b.payOpenTask();
      expect(await b.shown()).toMatchObject({ refunded: 40_000, leftForAnEdit: 0 });
      await b.cancel();
      expect(await b.given()).toEqual({ paid: [4_000], toPay: [], credit: [] });
    });

    it("counts the $40 given as account credit too", async () => {
      await b.typedNote(36_000, { when: "before" });
      await b.cutNight("credit");
      expect(await b.shown()).toMatchObject({ refunded: 40_000 });
      await b.cancel();
      expect(await b.given()).toEqual({ paid: [], toPay: [], credit: [4_000] });
    });
  });

  describe("what the club's books say of a refund on hold (its charge and receipt journalled)", () => {
    /** $200 back by an edit and paid, a $200 note typed since, then the cancel, which holds what the policy owes of the other $200. */
    async function cancelledWithNote(percent: number) {
      b = await journalledBooking();
      await b.cutNight();
      await b.payOpenTask();
      await b.typedNote(20_000);
      await b.cancel(percent);
    }

    it("MUTATION: at 100% no fee and no GST is posted for it, held, approved and paid, and approving it is no goodwill", async () => {
      await cancelledWithNote(100);
      expect(await b.requests()).toEqual([HELD(20_000)]);
      expect(await b.books()).toEqual({ member: -20_000, toPay: 0, earned: 0, goodwill: 0 });
      expect(await b.census()).toEqual({ named: ["REFUND_MIRROR_HAND_BACK:REFUNDED 20000", "IN_FLIGHT_HAND_BACK:PRICE 20000"], unexplained: [] });
      expect(await b.answer({ status: "APPROVED", approvedAmountCents: 20_000 })).toMatchObject({ http: 200 });
      expect(await b.books()).toEqual({ member: 0, toPay: 20_000, earned: 0, goodwill: 0 });
      expect(await b.census()).toEqual({ named: ["REFUND_MIRROR_HAND_BACK:REFUNDED 20000", "IN_FLIGHT_HAND_BACK:PRICE 20000"], unexplained: [] });
      await b.payOpenTask();
      expect(await b.books()).toEqual({ member: 0, toPay: 0, earned: 0, goodwill: 0 });
      expect(await b.census()).toEqual({ named: ["REFUND_MIRROR_HAND_BACK:REFUNDED 40000"], unexplained: [] });
    });

    it("MUTATION: at 50% the club earns the $100 fee and no more, whichever way it is answered", async () => {
      await cancelledWithNote(50);
      expect(await b.requests()).toEqual([HELD(10_000)]);
      expect(await b.books()).toEqual({ member: -10_000, toPay: 0, earned: 10_000, goodwill: 0 });
      expect(await b.answer({ status: "REJECTED" })).toMatchObject({ http: 200 });
      // The bank's second $200 is a refund only its note records, so no line of ours pays it, as with any such note.
      expect(await b.books()).toEqual({ member: -10_000, toPay: 0, earned: 10_000, goodwill: 0 });
    });

    it("MUTATION: approved, then declined by the member, the club has kept it: it is booking income, and its page says so", async () => {
      await cancelledWithNote(100);
      await b.answer({ status: "APPROVED", approvedAmountCents: 20_000 });
      expect(await b.dismissOpenTask("club-keeps")).toBe(memberDeclinedWords(false).message);
      expect(await b.books()).toEqual({ member: 0, toPay: 0, earned: 20_000, goodwill: 0 });
      expect((await b.census()).unexplained).toEqual([]);
      expect(await b.story()).toBe("declined");
    });

    it("MUTATION: held at an edit of a live booking, it is still the member's, approved as no goodwill, and is not the club's to keep", async () => {
      b = await journalledBooking();
      await b.cutNight();
      await b.payOpenTask();
      await b.typedNote(20_000);
      await b.removeGuestByBatch("card");
      expect(await b.requests()).toEqual([HELD(10_000)]);
      expect(await b.books()).toEqual({ member: -10_000, toPay: 0, earned: 10_000, goodwill: 0 });
      await b.answer({ status: "APPROVED", approvedAmountCents: 10_000 });
      expect(await b.books()).toEqual({ member: 0, toPay: 10_000, earned: 10_000, goodwill: 0 });
      await expect(b.dismissOpenTask("club-keeps")).rejects.toThrow(HAND_BACK_CLUB_KEEPS_NOT_OFFERED.edit);
    });
  });

  describe("clear refunds are paid at once, never held", () => {
    it.each([
      ["no note at all", async () => {}, 40_000],
      ["a note and no edit", async () => b.typedNote(20_000), 20_000],
      ["the edit's own note still queued", async () => { await b.cutNight(); await b.payOpenTask(); }, 20_000],
      ["the edit's own note made", async () => { await b.cutNight(); await b.payOpenTask(); await b.raiseQueuedNotes(); }, 20_000],
    ])("%s", async (_name, before, creditCents) => {
      await before();
      await b.cancel();
      expect((await b.given()).credit).toEqual([creditCents]);
      expect(await b.requests()).toEqual([]);
      expect(await b.markers()).toEqual([]);
    });
  });

  it.each(["APPROVED", "REJECTED"] as const)("MUTATION: a total an edit left too high is recounted by the cancel and its preview: 50 dollars back by card, a note for 130, 200 on the list, so 20 is paid and 130 held (%s)", async (status) => {
    const { paymentId } = b;
    await prisma.paymentTransaction.update({ where: { id: `${b.id}-txn` }, data: { amountCents: 20_000 } });
    const card = await prisma.paymentTransaction.create({ data: { paymentId, kind: "ADDITIONAL", source: "STRIPE", status: "PARTIALLY_REFUNDED", stripePaymentIntentId: `pi_${b.id}`, amountCents: 20_000, refundedAmountCents: 5_000 } });
    await prisma.paymentRefund.create({ data: { paymentId, paymentTransactionId: card.id, stripeRefundId: `re_${b.id}`, amountCents: 5_000, currency: "nzd" } });
    await prisma.payment.update({ where: { id: paymentId }, data: { status: "PARTIALLY_REFUNDED", refundedAmountCents: 5_000 } });
    await b.typedNote(13_000);
    await b.cutNight();
    expect(await b.given()).toMatchObject({ toPay: [20_000] });
    expect(await b.cancelPreview()).toMatchObject({ refundAmountCents: 2_000, heldForCheckCents: 13_000 });
    expect((await b.cancel()).status).toBe(200);
    expect(await b.requests()).toEqual([HELD(13_000)]);
    expect(await b.given()).toMatchObject({ credit: [2_000] });
    expect((await b.answer(status === "APPROVED" ? { status, approvedAmountCents: 13_000 } : { status })).http).toBe(200);
    expect(await b.given()).toEqual({ credit: [2_000], paid: [], toPay: status === "APPROVED" ? [20_000, 13_000] : [20_000] });
    expect((await b.shown()).refunded).toBe(status === "APPROVED" ? 7_000 : 20_000);
    await b.payOpenTask("edit");
    if (status === "APPROVED") await b.payOpenTask("cancel");
    expect((await b.shown()).refunded).toBe(40_000);
  });

  it("MUTATION: $90 paid none of a failed $180 card refund, so a second $130 note and $70 credit leave $110 owed on $400", async () => {
    const { paymentId } = b;
    const stripeRefundId = `re_${b.id}`;
    const madeAt = new Date("2026-06-21T00:00:00.000Z");
    await prisma.paymentTransaction.update({ where: { id: `${b.id}-txn` }, data: { amountCents: 20_000 } });
    const card = await prisma.paymentTransaction.create({ data: { paymentId, kind: "ADDITIONAL", source: "STRIPE", status: "PARTIALLY_REFUNDED", stripePaymentIntentId: `pi_${b.id}`, amountCents: 20_000, refundedAmountCents: 9_000 } });
    await prisma.paymentRecoveryOperation.create({ data: { type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", bookingId: b.id, paymentId, paymentIntentId: `pi_${b.id}`, amountCents: 18_000, allocationPlan: [{ paymentTransactionId: card.id, amountCents: 18_000 }], idempotencyKey: `booking_modification_refund_${b.id}`, attempts: 5, createdAt: new Date("2026-06-20T00:00:00.000Z") } });
    const refund = { paymentId, paymentTransactionId: card.id, stripeRefundId, amountCents: 9_000 };
    await prisma.paymentRefund.create({ data: { ...refund, currency: "nzd", status: "succeeded", createdAt: madeAt, stripeCreatedAt: madeAt } });
    await prisma.payment.update({ where: { id: paymentId }, data: { status: "PARTIALLY_REFUNDED", refundedAmountCents: 9_000 } });
    const question = await prisma.cardRefundDashboardAnswer.create({ data: { ...refund, answered: false, source: "automatic" } });
    await b.typedNote(13_000);
    expect((await b.cancel()).status).toBe(200);
    expect(await b.given()).toMatchObject({ credit: [7_000] });
    expect(await b.requests()).toEqual([HELD(9_000)]);
    await prisma.cardRefundDashboardAnswer.update({ where: { id: question.id }, data: { answered: true, source: "officer", answeredByMemberId: names.officerId } });
    expect((await b.answer({ status: "REJECTED" })).http).toBe(200);
    const { readOpenCardRefundDebt } = await import("@/lib/card-plan-held-back");
    expect((await b.shown()).refunded).toBe(29_000);
    expect((await readOpenCardRefundDebt(prisma, paymentId)).cardRefundOwedCents).toBe(11_000);
  });

  it.each([2_000, 0])("MUTATION: 5,000 cents owed by card again leave %i cents payable by bank", async (left) => {
    const { paymentId } = b;
    await prisma.paymentTransaction.update({ where: { id: `${b.id}-txn` }, data: { amountCents: 20_000 } });
    const card = await prisma.paymentTransaction.create({ data: { paymentId, kind: "ADDITIONAL", source: "STRIPE", status: "PARTIALLY_REFUNDED", stripePaymentIntentId: `pi_${b.id}`, amountCents: 20_000, refundedAmountCents: 7_000 } });
    const [failing] = await Promise.all([5_000, 2_000].map((amountCents, nth) => prisma.paymentRefund.create({ data: { paymentId, paymentTransactionId: card.id, stripeRefundId: `re_${b.id}_${nth}`, amountCents, currency: "nzd", status: "succeeded", createdAt: new Date("2026-06-20T00:00:00.000Z") } })));
    await prisma.payment.update({ where: { id: paymentId }, data: { status: "PARTIALLY_REFUNDED", refundedAmountCents: 7_000 } });
    // The $50's own note, as the app raised it.
    await prisma.xeroSyncOperation.create({ data: { direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", status: "SUCCEEDED", localModel: "Payment", localId: paymentId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: `${b.id}-card-note`, correlationKey: `payment-credit-note:${paymentId}:5000:cardrefund:${failing!.stripeRefundId}`, requestPayload: { queueType: "REFUND_CREDIT_NOTE", paymentId, refundAmountCents: 5_000, watermarkCents: 0, cardRefundId: failing!.stripeRefundId } } });
    await prisma.xeroObjectLink.create({ data: { localModel: "Payment", localId: paymentId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: `${b.id}-card-note`, role: "REFUND_CREDIT_NOTE", active: true, metadata: { amountCents: 5_000, status: "AUTHORISED", total: 50, perDelta: true } } });
    // $330 by the typed note leaves $70, which it may also be the paperwork for: all an edit could pay is held.
    await b.typedNote(35_000 - left);
    await b.cutNight();
    expect(await b.given()).toMatchObject({ toPay: [] });
    expect(await b.requests()).toEqual([HELD(5_000 + left)]);

    // Stripe fails the $50: it comes off its charge, and a card refund owes it again.
    await prisma.paymentRefund.update({ where: { id: failing!.id }, data: { status: "failed" } });
    await prisma.paymentTransaction.update({ where: { id: card.id }, data: { refundedAmountCents: 2_000 } });
    await prisma.paymentRecoveryOperation.create({ data: { type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", bookingId: b.id, paymentId, paymentIntentId: `pi_${b.id}`, amountCents: 5_000, allocationPlan: [{ paymentTransactionId: card.id, amountCents: 5_000 }], idempotencyKey: `card_refund_failed_later_${failing!.stripeRefundId}`, attempts: 1 } });
    const { reconcilePaymentAggregates } = await import("@/lib/payment-transactions");
    await reconcilePaymentAggregates({ paymentId });

    expect(await b.heldOnThePage()).toEqual({ heldCents: 5_000 + left, payableCents: left, stripeRefundToAnswer: false });
    const whole = await b.answer({ status: "APPROVED", approvedAmountCents: 5_000 + left });
    expect(whole).toMatchObject({ http: 409, error: expect.stringContaining("The amount on hold is now") });
    expect(await b.answer({ status: "APPROVED", approvedAmountCents: left })).toEqual({ http: 200, error: undefined });
    expect(await b.given()).toEqual({ paid: [], toPay: left ? [left] : [], credit: [] });
    expect(await b.story()).toBe(left ? "still_owed" : "nothing_left");
    expect((await b.shown()).refunded).toBe(35_000 - left);
    const { readOpenCardRefundDebt } = await import("@/lib/card-plan-held-back");
    expect(35_000 - left + (await readOpenCardRefundDebt(prisma, paymentId)).cardRefundOwedCents + left).toBe(40_000);
  });

  describe("a $200 note typed in after a $200 refund", () => {
    /** The edit's $200 paid; its own note made, still queued, or never to be made; then the typed note. */
    const unclear = async (ownNote: "made" | "queued" | "failed" = "failed") => {
      await b.cutNight();
      await b.payOpenTask();
      if (ownNote === "made") await b.raiseQueuedNotes();
      if (ownNote === "failed") await b.failQueuedNotes();
      await b.typedNote(20_000);
    };

    it.each(["made", "queued", "failed"] as const)("MUTATION: the cancel holds $200 as one request, the edit's own note %s", async (ownNote) => {
      await unclear(ownNote);
      expect(await b.shown()).toEqual({ refunded: 20_000, status: "PARTIALLY_REFUNDED", onRows: 20_000, leftForAnEdit: 0 });
      await b.cancel();
      expect(await b.given()).toEqual({ paid: [20_000], toPay: [], credit: [] });
      expect(await b.requests()).toEqual([HELD(20_000)]);
      expect(await b.markers()).toMatchObject([{ refundRequestId: `held_${b.id}_1`, manualRefundTaskId: null, notes: [{ creditNoteId: b.noteIdOf(1), cents: 20_000 }] }]);
      // Another reading of the note changes nothing while it waits.
      await b.syncNote(b.noteIdOf(1), 20_000);
      expect(await b.shown()).toMatchObject({ refunded: 20_000, onRows: 20_000 });
    });

    it("the same refund: approved for exactly what is held, once, and paid through the refund list", async () => {
      await unclear("made");
      await b.cancel();
      expect(await b.answer({ status: "APPROVED", approvedAmountCents: 15_000 })).toMatchObject({ http: 409, error: expect.stringContaining("$200.00") });
      const answers = await Promise.all([b.answer({ status: "APPROVED", approvedAmountCents: 20_000 }), b.answer({ status: "APPROVED", approvedAmountCents: 20_000 })]);
      expect(answers.map(({ http }) => http).sort()).toEqual([200, 409]);
      expect(await b.given()).toEqual({ paid: [20_000], toPay: [20_000], credit: [] });
      await b.payOpenTask();
      expect(await b.raiseQueuedNotes()).toEqual([20_000]);
      await b.syncNote(b.noteIdOf(1), 20_000);
      expect(await b.shown()).toMatchObject({ refunded: 40_000, status: "REFUNDED", onRows: 40_000, leftForAnEdit: 0 });
      expect(await b.given()).toEqual({ paid: [20_000, 20_000], toPay: [], credit: [] });
    });

    // These bookings are older than the member money journal, so nothing says how the club paid (`refunds-on-record.test.ts` has the rest).
    describe("the refunds the officer compares with the bank", () => {
      it("MUTATION: two edits' bank refunds and a note for the second one: both are listed, the bank shows no other, and the member ends with the $400 paid", async () => {
        await b.cutNight();
        await b.payOpenTask();
        await b.removeGuestByBatch("card");
        await b.payOpenTask();
        await b.failQueuedNotes();
        await b.typedNote(10_000);
        await b.cancel();
        expect(await b.requests()).toEqual([HELD(10_000)]);
        // At the bank: $200 and $100. Both are here, so it is the same refund.
        expect(await b.onRecord()).toEqual([["by-hand", 20_000], ["by-hand", 10_000]]);
        await b.answer({ status: "APPROVED", approvedAmountCents: 10_000 });
        await b.payOpenTask();
        expect(await b.given()).toEqual({ paid: [20_000, 10_000, 10_000], toPay: [], credit: [] });
        expect(await b.shown()).toMatchObject({ refunded: 40_000, onRows: 40_000 });
      });

      it("MUTATION: an edit's account credit and one bank refund typed into Xero: the credit is listed as credit, the bank's $200 is not in the list, and the member ends with $400", async () => {
        await b.cutNight("credit");
        await b.failQueuedNotes();
        await b.typedNote(20_000);
        await b.cancel();
        expect(await b.requests()).toEqual([HELD(20_000)]);
        expect(await b.onRecord()).toEqual([["credit", 20_000]]);
        await b.answer({ status: "REJECTED" });
        // $200 credit, and the $200 the bank shows.
        expect(await b.given()).toEqual({ paid: [], toPay: [], credit: [20_000] });
        expect(await b.shown()).toMatchObject({ refunded: 40_000, onRows: 40_000, leftForAnEdit: 0 });
      });

      it("MUTATION: one the bank shows but the app has not marked paid is listed as not yet paid; marked paid first, it is counted and paid once", async () => {
        await b.cutNight();
        await b.failQueuedNotes();
        await b.typedNote(20_000);
        await b.cancel();
        expect(await b.requests()).toEqual([HELD(20_000)]);
        expect(await b.onRecord()).toEqual([["to-pay", 20_000]]);
        await b.payOpenTask("edit");
        expect(await b.onRecord()).toEqual([["by-hand", 20_000]]);
        // The bank's one $200 is in the list now, so the $200 on hold is still owed: $400 in all.
        await b.answer({ status: "APPROVED", approvedAmountCents: 20_000 });
        await b.payOpenTask();
        expect(await b.given()).toEqual({ paid: [20_000, 20_000], toPay: [], credit: [] });
        expect(await b.shown()).toMatchObject({ refunded: 40_000, onRows: 40_000 });
      });

      it("MUTATION: a refund known only from an older note is listed by it, never the note asked about", async () => {
        await b.typedNote(5_000, { when: "before" });
        await b.cutNight();
        await b.payOpenTask();
        await b.failQueuedNotes();
        // The sync keeps one typed note on the payment, so the later one is linked without a reading.
        await b.typedNote(10_000, { nth: 2, read: false });
        await b.cancel();
        expect(await b.requests()).toEqual([HELD(10_000)]);
        expect(await b.onRecord()).toEqual(expect.arrayContaining([["note", 5_000], ["by-hand", 20_000]]));
        expect(await b.onRecord()).not.toContainEqual(["note", 10_000]);
      });

      it("MUTATION: one paid in cash, on a booking with no member money journal, is never listed as a bank transfer for certain", async () => {
        await b.cutNight();
        await b.paidAnotherWay(true);
        await b.failQueuedNotes();
        await b.typedNote(20_000);
        await b.cancel();
        expect(await b.onRecord()).toEqual([["by-hand", 20_000]]);
      });

      it("MUTATION: a note typed after the question, which nobody has asked about, is not listed as a refund of its own", async () => {
        await unclear();
        await b.cancel();
        await b.typedNote(20_000, { nth: 2, read: false });
        expect(await b.onRecord()).toEqual([["by-hand", 20_000]]);
      });

      it("MUTATION: a refund task that carries the check shows the same list, without itself", async () => {
        await unclear();
        await b.ownedByOrganisation();
        await b.cancel();
        expect((await b.given()).toPay).toEqual([20_000]);
        expect(await b.onRecord("task")).toEqual([["by-hand", 20_000]]);
      });
    });

    it("MUTATION: the booking's story follows the refund after the answer: waiting, owed, then paid; or declined; or already refunded", async () => {
      await unclear();
      expect(await b.story()).toBeUndefined();
      await b.cancel();
      expect(await b.story()).toBe("waiting");
      await b.answer({ status: "APPROVED", approvedAmountCents: 20_000 });
      expect(await b.story()).toBe("still_owed");
      await b.dismissOpenTask("club-keeps");
      expect(await b.story()).toBe("declined");
      await b.reopenDismissedTask();
      expect(await b.story()).toBe("still_owed");
      await b.payOpenTask();
      expect(await b.story()).toBe("paid");
    });

    it("MUTATION: a second refund: declined, its cents go onto the payment and cannot be asked for again", async () => {
      await unclear("made");
      await b.cancel();
      expect((await b.answer({ status: "REJECTED" })).http).toBe(200);
      expect(await b.shown()).toEqual({ refunded: 40_000, status: "REFUNDED", onRows: 40_000, leftForAnEdit: 0 });
      await b.syncNote(b.noteIdOf(1), 20_000);
      expect(await b.shown()).toMatchObject({ refunded: 40_000, onRows: 40_000 });
      expect((await b.answer({ status: "APPROVED", approvedAmountCents: 20_000 })).http).toBe(400);
      expect(await b.given()).toEqual({ paid: [20_000], toPay: [], credit: [] });
    });

    it("holds exactly what a 50% policy would have paid, and a decline still counts the whole note", async () => {
      await unclear();
      await b.cancel(50);
      expect(await b.requests()).toEqual([HELD(10_000)]);
      expect((await b.given()).credit).toEqual([]);
      await b.answer({ status: "REJECTED" });
      expect(await b.shown()).toMatchObject({ refunded: 40_000 });
    });

    it.each([["the member", () => names.memberId, "to you. The club will let you know."], ["an officer", () => names.officerId, "to the member. The club will let the member know."]] as const)("MUTATION: says whose refund is on hold to %s who cancels", async (_name, by, says) => {
      await unclear();
      expect(JSON.stringify(await b.cancel(100, 0, by()))).toContain(says);
    });

    it("holds only the note's part of what is left", async () => {
      await b.cutNight();
      await b.payOpenTask();
      await b.failQueuedNotes();
      await b.typedNote(10_000);
      await b.cancel();
      expect((await b.given()).credit).toEqual([10_000]);
      expect(await b.requests()).toEqual([HELD(10_000)]);
    });

    it("two typed notes: the sync keeps one on the payment, and all that is left is held", async () => {
      await unclear();
      await b.typedNote(20_000, { nth: 2 });
      expect(await b.shown()).toMatchObject({ refunded: 20_000, leftForAnEdit: 0 });
      await b.cancel();
      expect(await b.given()).toEqual({ paid: [20_000], toPay: [], credit: [] });
      expect(await b.requests()).toEqual([HELD(20_000)]);
    });

    it("a note voided while the request waits gave nothing back, so a decline counts nothing", async () => {
      await unclear();
      await b.cancel();
      await b.syncNote(b.noteIdOf(1), 20_000, { voided: true });
      await b.answer({ status: "REJECTED" });
      expect(await b.shown()).toMatchObject({ refunded: 20_000 });
    });

    it("holds the refund after its fixed fee, which is charged once", async () => {
      await unclear();
      await b.cancel(100, 3_000);
      expect(await b.requests()).toEqual([HELD(17_000)]);
      expect((await b.given()).credit).toEqual([]);
    });

    it("tells the officers once, after the commit, and the cron sends one that reached nobody", async () => {
      const email = await import("@/lib/email");
      const send = vi.spyOn(email, "sendAdminBankRefundHeldAlert").mockResolvedValueOnce("undelivered").mockResolvedValue("sent");
      try {
        await unclear();
        await b.cancel();
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0]![0]).toMatchObject({ held: true, cents: 20_000, notes: [{ creditNoteNumber: `CN-${b.noteIdOf(1)}`, cents: 20_000 }] });
        expect(await b.markers()).toMatchObject([{ alertSentAt: null }]);
        const { sendOwedBankRefundHeldAlerts } = await import("@/lib/xero-inbound/unproved-note-refund");
        const { CASH_SETTLEMENT_ALERT_IN_FLIGHT_MS } = await import("@/lib/xero-inbound/settle-from-cash-notice");
        const { CLUB_FORMAT_TEST } = await import("./support/club-format-fixture");
        const later = { writtenBefore: new Date(new Date().getTime() + 1) };
        // Its first claim still stands, so nothing is sent until that ages out.
        expect(await sendOwedBankRefundHeldAlerts(later, CLUB_FORMAT_TEST)).toBe(0);
        const [marker] = await prisma.bookingEvent.findMany({ where: { bookingId: b.id, snapshot: { path: ["kind"], equals: "bank_refund_held" } } });
        await prisma.bookingEvent.update({ where: { id: marker!.id }, data: { snapshot: { ...(marker!.snapshot as object), alertClaimedAt: new Date(new Date().getTime() - 2 * CASH_SETTLEMENT_ALERT_IN_FLIGHT_MS).toISOString() } } });
        const runs = await Promise.all([sendOwedBankRefundHeldAlerts(later, CLUB_FORMAT_TEST), sendOwedBankRefundHeldAlerts(later, CLUB_FORMAT_TEST)]);
        expect(runs[0]! + runs[1]!).toBe(1);
        expect(send).toHaveBeenCalledTimes(2);
        expect(await b.markers()).toMatchObject([{ alertSentAt: expect.any(String) }]);
      } finally {
        send.mockRestore();
      }
    });

    it("MUTATION: answered while its email was still owed, it is not emailed at all", async () => {
      const email = await import("@/lib/email");
      const send = vi.spyOn(email, "sendAdminBankRefundHeldAlert").mockResolvedValue("undelivered");
      try {
        await unclear();
        await b.cancel();
        expect(send).toHaveBeenCalledTimes(1);
        await b.answer({ status: "REJECTED" });
        const { sendOwedBankRefundHeldAlerts } = await import("@/lib/xero-inbound/unproved-note-refund");
        const { CASH_SETTLEMENT_ALERT_IN_FLIGHT_MS } = await import("@/lib/xero-inbound/settle-from-cash-notice");
        const [marker] = await prisma.bookingEvent.findMany({ where: { bookingId: b.id, snapshot: { path: ["kind"], equals: "bank_refund_held" } } });
        await prisma.bookingEvent.update({ where: { id: marker!.id }, data: { snapshot: { ...(marker!.snapshot as object), alertClaimedAt: new Date(new Date().getTime() - 2 * CASH_SETTLEMENT_ALERT_IN_FLIGHT_MS).toISOString() } } });
        await sendOwedBankRefundHeldAlerts({ paymentId: b.paymentId }, CLUB_FORMAT_TEST);
        expect(send).toHaveBeenCalledTimes(1);
        expect(await b.markers()).toMatchObject([{ alertSentAt: expect.any(String) }]);
      } finally {
        send.mockRestore();
      }
    });

    it("MUTATION: after a cancel that held nothing, an appeal cannot be paid the note's cents", async () => {
      await unclear("made");
      await b.cancel(0);
      expect(await b.requests()).toEqual([]);
      const { refundAppealApprovalCeiling } = await import("@/lib/edit-refund-hand-back");
      expect(await refundAppealApprovalCeiling(prisma, { id: b.paymentId, bookingId: b.id })).toMatchObject({ ceilingCents: 0 });
    });

    it("MUTATION: a note linked but not yet counted is on the total once the cancel is done, so no appeal can be paid it", async () => {
      await b.typedNote(30_000, { read: false });
      expect(await b.shown()).toMatchObject({ refunded: 0, onRows: 0 });
      await b.cancel();
      expect((await b.given()).credit).toEqual([10_000]);
      // $300 by its note and the $100 credited: all of it, though Xero has not been read since.
      expect(await b.shown()).toMatchObject({ refunded: 40_000, status: "REFUNDED", onRows: 40_000 });
      const { refundAppealApprovalCeiling } = await import("@/lib/edit-refund-hand-back");
      expect(await refundAppealApprovalCeiling(prisma, { id: b.paymentId, bookingId: b.id })).toMatchObject({ ceilingCents: 0 });
      await b.syncNote(b.noteIdOf(1), 30_000);
      expect(await b.shown()).toMatchObject({ refunded: 40_000, onRows: 40_000 });
    });

    it("MUTATION: one that shows everything already gone back leaves nothing to pay and the total whole", async () => {
      await b.typedNote(40_000, { read: false });
      expect((await b.cancel()).status).toBe(200);
      expect(await b.given()).toEqual({ paid: [], toPay: [], credit: [] });
      expect(await b.requests()).toEqual([]);
      expect(await b.shown()).toMatchObject({ refunded: 40_000, status: "REFUNDED", onRows: 40_000 });
    });

    describe("two at once, in both orders", () => {
      const HELD_WHOLE = async () => {
        expect(await b.requests()).toEqual([HELD(20_000)]);
        expect(await b.given()).toEqual({ paid: [20_000], toPay: [], credit: [] });
        expect(await b.shown()).toMatchObject({ refunded: 20_000, onRows: 20_000 });
      };
      it("the cancel, then the note's sync behind it", async () => {
        await unclear("made");
        await b.overlapping(() => b.cancel(), () => b.syncNote(b.noteIdOf(1), 20_000));
        await HELD_WHOLE();
      });
      it("the note's sync, then the cancel behind it", async () => {
        await unclear("made");
        await b.overlapping(() => b.syncNote(b.noteIdOf(1), 20_000), () => b.cancel());
        await HELD_WHOLE();
      });
      it("an officer pays the edit's refund, then the cancel behind it", async () => {
        await b.typedNote(36_000, { when: "before" });
        await b.cutNight();
        await b.overlapping(() => b.payOpenTask(), () => b.cancel());
        expect(await b.given()).toEqual({ paid: [4_000], toPay: [], credit: [] });
        expect(await b.shown()).toMatchObject({ refunded: 40_000 });
      });
      it("the cancel, then an officer paying the edit's refund behind it", async () => {
        await b.typedNote(36_000, { when: "before" });
        await b.cutNight();
        await b.overlapping(() => b.cancel(), () => b.payOpenTask());
        expect(await b.given()).toEqual({ paid: [4_000], toPay: [], credit: [] });
        expect(await b.shown()).toMatchObject({ refunded: 40_000 });
      });
      it("a decline, then the cancel behind it: nothing is left", async () => {
        await unclear();
        await b.removeGuestByBatch(undefined);
        const [answered] = await b.overlapping(() => b.answer({ status: "REJECTED" }), () => b.cancel());
        expect(answered.http).toBe(200);
        expect(await b.given()).toEqual({ paid: [20_000], toPay: [], credit: [] });
        expect(await b.requests()).toEqual([HELD(10_000, "REJECTED")]);
      });
      it("MUTATION: the cancel, then a decline behind it: the old amount is refused and nothing is counted, then the whole note counts", async () => {
        await unclear();
        await b.removeGuestByBatch(undefined);
        const [, answered] = await b.overlapping(() => b.cancel(), () => b.answer({ status: "REJECTED" }));
        expect(answered).toMatchObject({ http: 409, error: expect.stringContaining("The amount on hold is now $200.00") });
        await HELD_WHOLE();
        expect(await b.shown()).toMatchObject({ refunded: 20_000 });
        expect((await b.answer({ status: "REJECTED" })).http).toBe(200);
        expect(await b.requests()).toEqual([HELD(20_000, "REJECTED")]);
        expect(await b.shown()).toMatchObject({ refunded: 40_000, onRows: 40_000 });
      });
      it("the cancel, then an approval behind it: the old amount is refused", async () => {
        await unclear();
        await b.removeGuestByBatch(undefined);
        const [, answered] = await b.overlapping(() => b.cancel(), () => b.answer({ status: "APPROVED", approvedAmountCents: 10_000 }));
        expect(answered.http).toBe(409);
        await HELD_WHOLE();
      });
    });

    describe("an organisation's booking, whose refunds an officer pays", () => {
      it("MUTATION: holds nothing: the cancel's task carries the check, and paying it answers it", async () => {
        await b.ownedByOrganisation();
        await unclear();
        await b.cancel();
        expect(await b.requests()).toEqual([]);
        expect(await b.given()).toEqual({ paid: [20_000], toPay: [20_000], credit: [] });
        const task = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId: b.id, status: "OPEN" } });
        expect(task.reason).toContain(`CHECK FIRST: Xero credit note CN-${b.noteIdOf(1)}`);
        expect(await b.markers()).toMatchObject([{ refundRequestId: null, manualRefundTaskId: task.id }]);
        await b.syncNote(b.noteIdOf(1), 20_000);
        expect(await b.shown()).toMatchObject({ refunded: 20_000 });
        await b.payOpenTask();
        expect(await b.shown()).toMatchObject({ refunded: 40_000, onRows: 40_000 });
      });

      it("an edit's task carries it too", async () => {
        await b.ownedByOrganisation();
        await unclear();
        await b.removeGuestByBatch("card");
        const task = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId: b.id, status: "OPEN" } });
        expect(task).toMatchObject({ amountCents: 10_000, reason: expect.stringContaining("CHECK FIRST") });
        expect(await b.requests()).toEqual([]);
      });

      it("MUTATION: an edit's task dismissed as a second refund is counted, so a later cancel gives nothing more", async () => {
        await b.ownedByOrganisation();
        await unclear();
        await b.removeGuestByBatch("card");
        expect(await b.dismissOpenTask("raised-in-error")).toContain("The second refund is counted, and nothing more is owed.");
        expect(await b.shown()).toMatchObject({ refunded: 40_000, status: "REFUNDED", leftForAnEdit: 0 });
        await b.cancel();
        expect(await b.given()).toEqual({ paid: [20_000], toPay: [], credit: [] });
      });

      it("MUTATION: an edit's task can still say so after the booking is cancelled, and two tasks about one note count it once", async () => {
        await b.ownedByOrganisation();
        await unclear();
        await b.removeGuestByBatch("card");
        await b.cancel();
        expect(await b.given()).toEqual({ paid: [20_000], toPay: [10_000, 10_000], credit: [] });
        await b.dismissOpenTask("raised-in-error");
        // The note is counted now, but not listed for the task left: the bank's second $200 is still one not in its list.
        expect(await b.shown()).toMatchObject({ refunded: 40_000 });
        expect(await b.onRecord("task")).toEqual([["by-hand", 20_000]]);
        await b.dismissOpenTask("raised-in-error");
        expect(await b.given()).toEqual({ paid: [20_000], toPay: [], credit: [] });
        expect(await b.shown()).toMatchObject({ refunded: 40_000, onRows: 40_000 });
      });

      it("MUTATION: a note smaller than the task: what is still owed goes back on the list", async () => {
        await b.ownedByOrganisation();
        await b.cutNight();
        await b.payOpenTask();
        await b.typedNote(5_000);
        await b.cancel();
        expect(await b.given()).toEqual({ paid: [20_000], toPay: [20_000], credit: [] });
        expect(await b.dismissOpenTask("raised-in-error")).toContain("$150.00 still owed is back on the list");
        expect(await b.given()).toEqual({ paid: [20_000], toPay: [15_000], credit: [] });
        await b.payOpenTask();
        expect(await b.shown()).toMatchObject({ refunded: 40_000, onRows: 40_000 });
      });

      it.each([
        ["the edit's first", "edit", "cancel"],
        ["the cancel's first", "cancel", "edit"],
      ] as const)("MUTATION: two tasks about one note smaller than they are leave the same part owed, %s", async (_name, first, then) => {
        await b.ownedByOrganisation();
        await b.cutNight();
        await b.payOpenTask();
        await b.typedNote(12_000);
        await b.removeGuestByBatch("card");
        await b.cancel();
        expect(await b.given()).toEqual({ paid: [20_000], toPay: [10_000, 10_000], credit: [] });
        await b.dismissOpenTask("raised-in-error", first);
        // The other task is answered too, so paying it as well is refused: only $80 is left.
        await expect(b.payOpenTask(then)).rejects.toThrow();
        await b.dismissOpenTask("raised-in-error", then);
        expect(await b.given()).toEqual({ paid: [20_000], toPay: [8_000], credit: [] });
        expect(await b.shown()).toMatchObject({ refunded: 32_000, onRows: 32_000 });
        await b.payOpenTask();
        expect(await b.shown()).toMatchObject({ refunded: 40_000, onRows: 40_000 });
      });

      describe("under a 50% policy, with a $150 note that turns out to be a second refund", () => {
        const policy = (percent: number) => prisma.cancellationPolicy.updateMany({ where: { lodgeId: names.lodgeId }, data: { refundPercentage: percent, creditRefundPercentage: percent } });
        beforeEach(async () => {
          await b.cutNight();
          await b.payOpenTask();
          await b.typedNote(15_000);
          await policy(50);
        });
        afterEach(async () => { await policy(100); });
        // $400 less the $200 and the $150 leaves $50: 50% of it for the edit, and 50% of the $25 then left for the cancel.
        const OWED = { paid: [20_000], toPay: [1_250, 2_500], credit: [] };
        const given = async () => { const { toPay, ...rest } = await b.given(); return { ...rest, toPay: toPay.map((cents) => cents ?? 0).sort((x, y) => x - y) }; };

        it.each([["edit", "cancel"], ["cancel", "edit"]] as const)("MUTATION: an organisation is owed what a member is: the %s's task dismissed, then the %s's", async (first, then) => {
          await b.ownedByOrganisation();
          await b.removeGuestByBatch("card");
          await b.cancel(50);
          expect(await given()).toEqual({ paid: [20_000], toPay: [5_000, 5_000], credit: [] });
          await b.dismissOpenTask("raised-in-error", first);
          await b.dismissOpenTask("raised-in-error", then);
          expect(await given()).toEqual(OWED);
          expect(await b.shown()).toMatchObject({ refunded: 35_000, onRows: 35_000 });
        });

        it.each([["the task", true], ["the held request", false]] as const)("MUTATION: a held request beside a cash-settled cancel's task leaves the same owed, %s answered first", async (_name, taskFirst) => {
          await b.removeGuestByBatch("card");
          expect(await b.requests()).toEqual([HELD(2_500)]);
          await prisma.payment.update({ where: { id: b.paymentId }, data: { manuallyMarkedPaidAt: new Date() } });
          await b.cancel(50);
          expect(await given()).toEqual({ paid: [20_000], toPay: [2_500, 5_000], credit: [] });
          if (taskFirst) await b.dismissOpenTask("raised-in-error", "cancel");
          expect((await b.answer({ status: "REJECTED" })).http).toBe(200);
          if (!taskFirst) await b.dismissOpenTask("raised-in-error", "cancel");
          expect(await given()).toEqual(OWED);
          expect(await b.shown()).toMatchObject({ refunded: 35_000, onRows: 35_000 });
        });
      });

      it("MUTATION: dismissed because the member declined it, the note is not counted as a refund", async () => {
        await b.ownedByOrganisation();
        await unclear();
        await b.cancel();
        await b.dismissOpenTask("club-keeps");
        await b.syncNote(b.noteIdOf(1), 20_000);
        expect(await b.shown()).toMatchObject({ refunded: 20_000 });
      });
    });

    describe("a note typed for an edit's refund before it is marked paid", () => {
      beforeEach(async () => {
        await b.cutNight();
        await b.typedNote(20_000);
      });

      it("MUTATION: the cancel holds the other $200 instead of losing it", async () => {
        expect(await b.shown()).toMatchObject({ refunded: 0 });
        await b.cancel();
        expect(await b.requests()).toEqual([HELD(20_000)]);
        await b.payOpenTask();
        expect((await b.answer({ status: "APPROVED", approvedAmountCents: 20_000 })).http).toBe(200);
        await b.payOpenTask();
        expect(await b.given()).toEqual({ paid: [20_000, 20_000], toPay: [], credit: [] });
        expect(await b.shown()).toMatchObject({ refunded: 40_000, onRows: 40_000 });
      });

      it("MUTATION: marked paid, it is counted once, and the total is never decided before the refund is on the rows", async () => {
        const uncounted = await import("@/lib/xero-inbound/uncounted-note-refunds");
        const early = vi.spyOn(uncounted, "countNotesOfDismissedHandBack");
        await b.payOpenTask();
        expect(early).not.toHaveBeenCalled();
        await b.syncNote(b.noteIdOf(1), 20_000);
        expect(await b.shown()).toMatchObject({ refunded: 20_000, onRows: 20_000 });
      });
    });

    it("MUTATION: an edit's refund dismissed unpaid leaves its note a refund of its own, so a cancel gives only what is left", async () => {
      await b.cutNight();
      await b.typedNote(30_000);
      // $200 of the note may be the edit's refund, still on the list.
      expect(await b.shown()).toMatchObject({ refunded: 10_000 });
      await b.dismissOpenTask("raised-in-error");
      expect(await b.shown()).toMatchObject({ refunded: 30_000, status: "PARTIALLY_REFUNDED" });
      await b.cancel();
      expect(await b.given()).toEqual({ paid: [], toPay: [], credit: [10_000] });
    });

    it("MUTATION: put back on the list, its note is set against it again, so a cancel still pays or holds everything owed", async () => {
      await b.cutNight();
      await b.typedNote(20_000);
      await b.dismissOpenTask("raised-in-error");
      expect(await b.shown()).toMatchObject({ refunded: 20_000 });
      await b.reopenDismissedTask();
      expect(await b.shown()).toMatchObject({ refunded: 0, status: "SUCCEEDED" });
      await b.cancel();
      expect(await b.given()).toEqual({ paid: [], toPay: [20_000], credit: [] });
      expect(await b.requests()).toEqual([HELD(20_000)]);
    });

    describe("on a live booking, at a second edit", () => {
      it("MUTATION: a note that lands while the edit is saving is the next refund's: this edit pays, and holds nothing", async () => {
        await b.cutNight();
        await b.payOpenTask();
        await b.raiseQueuedNotes();
        const settlement = await import("@/lib/booking-modify-settlement");
        const settle = settlement.applyPaymentAdjustments;
        // After the edit has worked out its refund, before it settles it, on its real transaction.
        const between = vi.spyOn(settlement, "applyPaymentAdjustments").mockImplementationOnce(async (...args) => {
          await b.typedNote(20_000, { read: false });
          return settle(...args);
        });
        try {
          expect(await b.removeGuestByBatch("card")).toMatchObject({ refundAmountCents: 10_000 });
          expect(between).toHaveBeenCalledTimes(1);
        } finally {
          between.mockRestore();
        }
        expect(await b.given()).toEqual({ paid: [20_000], toPay: [10_000], credit: [] });
        expect(await b.requests()).toEqual([]);
        // The cancel sees it, and holds the $100 that is left.
        await b.cancel();
        expect(await b.requests()).toEqual([HELD(10_000)]);
      });

      it("MUTATION: a review refunded by hand cannot be paid what an unanswered note may have given back", async () => {
        await unclear("made");
        const { assertByHandReviewRefundWithinUnpromisedCash, editHandBackCashCeiling } = await import("@/lib/edit-refund-hand-back");
        expect(await editHandBackCashCeiling(prisma, b.paymentId)).toMatchObject({ ceilingCents: 0, noteToCheckCents: 20_000 });
        await expect(assertByHandReviewRefundWithinUnpromisedCash(prisma, b.paymentId, 20_000)).rejects.toThrow("A credit note in Xero may show that this money has already gone back");
      });

      it("MUTATION: no other refund by hand can be sized on what waits", async () => {
        await unclear();
        await b.removeGuestByBatch(undefined);
        const { editHandBackCashCeiling, refundAppealApprovalCeiling } = await import("@/lib/edit-refund-hand-back");
        expect(await editHandBackCashCeiling(prisma, b.paymentId)).toMatchObject({ ceilingCents: 0 });
        const payment = { id: b.paymentId, bookingId: b.id };
        expect(await refundAppealApprovalCeiling(prisma, payment)).toMatchObject({ ceilingCents: 10_000 });
        expect(await refundAppealApprovalCeiling(prisma, payment, { answeringRequestId: `held_${b.id}_1` })).toMatchObject({ ceilingCents: 20_000 });
      });

      it("MUTATION: raised by a cancel after its email went, it is not emailed again", async () => {
        const send = vi.spyOn(await import("@/lib/email"), "sendAdminBankRefundHeldAlert").mockResolvedValue("sent");
        await unclear();
        await b.removeGuestByBatch(undefined);
        const { sendOwedBankRefundHeldAlerts } = await import("@/lib/xero-inbound/unproved-note-refund");
        await sendOwedBankRefundHeldAlerts({ paymentId: b.paymentId }, CLUB_FORMAT_TEST);
        // The edit's own notice goes after its commit, on whichever claim was first.
        const [before] = await vi.waitFor(async () => {
          const markers = await b.markers();
          expect(markers[0]!.alertSentAt).not.toBeNull();
          return markers;
        }, { timeout: 10_000 });
        await b.cancel();
        expect(await b.markers()).toMatchObject([{ alertSentAt: before!.alertSentAt, cents: 20_000 }]);
        expect(send).toHaveBeenCalledTimes(1);
        send.mockRestore();
      });

      it("MUTATION: on a booking part paid by credit, what is held comes back by bank or not at all, never as the credit too", async () => {
        await b.partPaidByCredit();
        await unclear();
        // $300 paid by bank, $200 of it refunded: the $100 left is held, and the $100 of credit stays on the $200 booking.
        expect(await b.removeGuestByBatch(undefined)).toMatchObject({ refundAmountCents: 0, accountCreditAmountCents: 0, appliedCreditGivenBackCents: 0, heldForCheckCents: 10_000 });
        expect(await b.requests()).toEqual([HELD(10_000)]);
        expect((await b.given()).credit).toEqual([]);
      });

      it("MUTATION: the guest door holds it as well", async () => {
        await unclear();
        expect(await b.removeGuestByItsOwnDoor(undefined)).toMatchObject({ refundAmountCents: 0, accountCreditAmountCents: 0, heldForCheckCents: 10_000 });
        expect(await b.requests()).toEqual([HELD(10_000)]);
      });

      it("MUTATION: holds the edit's $100, a later cancel adds to that request, and one answer settles both", async () => {
        await unclear();
        expect(await b.removeGuestByBatch(undefined)).toMatchObject({ refundAmountCents: 0, accountCreditAmountCents: 0 });
        expect(await b.requests()).toEqual([HELD(10_000)]);
        await b.cancel();
        expect(await b.requests()).toEqual([HELD(20_000)]);
        expect(await b.markers()).toHaveLength(1);
        // The page the officer read before the cancel cannot pay the old amount.
        expect((await b.answer({ status: "APPROVED", approvedAmountCents: 10_000 })).http).toBe(409);
        expect((await b.answer({ status: "APPROVED", approvedAmountCents: 20_000 })).http).toBe(200);
        expect(await b.given()).toEqual({ paid: [20_000], toPay: [20_000], credit: [] });
      });

      it("answered as the same refund, a later cancel pays the rest and holds nothing", async () => {
        await unclear();
        await b.removeGuestByBatch(undefined);
        await b.answer({ status: "APPROVED", approvedAmountCents: 10_000 });
        await b.payOpenTask();
        await b.raiseQueuedNotes();
        expect(await b.shown()).toMatchObject({ refunded: 30_000 });
        await b.cancel();
        expect(await b.given()).toEqual({ paid: [20_000, 10_000], toPay: [], credit: [10_000] });
        expect(await b.requests()).toEqual([HELD(10_000, "APPROVED")]);
      });

      it("answered as a second refund, nothing is left for the cancel", async () => {
        await unclear();
        await b.removeGuestByBatch(undefined);
        await b.answer({ status: "REJECTED" });
        expect(await b.shown()).toMatchObject({ refunded: 40_000, status: "REFUNDED", onRows: 20_000, leftForAnEdit: 0 });
        await b.cancel();
        expect(await b.given()).toEqual({ paid: [20_000], toPay: [], credit: [] });
      });
    });
  });
});
