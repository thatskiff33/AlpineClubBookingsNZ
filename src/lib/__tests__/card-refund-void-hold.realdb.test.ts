/**
 * Real-PostgreSQL proof of #6010 (owner decision, 24 Dec 2026,
 * `INV-ADDPAY-069`): a card refund whose Xero credit note was voided waits for
 * an officer, and is never raised again by itself. In dollars, over the real
 * gap reader, enqueue, missing-note list, officer's list and spare marking:
 *
 * - one refund voided and one never raised: the first is held, the second is
 *   raised as before, one note over two refunds holds both, and an answer of
 *   "none needed" is never undone by a later refund;
 * - a bank-paid ("Paid another way") close's voided note is listed and never
 *   comes off the card ask, and nothing raises that close's note again;
 * - a legacy void already replaced: the next nightly run marks it spare, so a
 *   later refund is raised; a refund made before that run is asked about
 *   instead, stays asked about, and an officer's answer settles it;
 * - the spare marking under `lock(1)` and the Payment row leaves a busy link,
 *   cover from a resolve made within the hour, or a card refund's reversal on
 *   its way to Xero, to the next run;
 * - a voided note holding nothing is marked spare only when live notes cover
 *   every refund: never because another voided note took the gap, a refund
 *   failed, or a receipt was retired;
 * - a late capture kept on a booking Xero was never invoiced for is held and
 *   listed too, although the missing-note list never reads it.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions, which
 * imports this file so CI reaches it; it owns and cleans its own `race-6010h-`
 * fixtures. No Stripe or Xero call is made.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Prisma } from "@prisma/client";

import { cardRefundVoidRaceFixture, type CardRefundVoidRaceFixture } from "./support/card-refund-void-race-fixture";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const P = "race-6010h";
const NOW = new Date("2026-07-01T00:00:00.000Z");
const ASKED = "the app asks an officer before making another";

let f: CardRefundVoidRaceFixture;

(RUN ? describe : describe.skip)(
  "a card refund's voided Xero note holds its refund back for an officer - real PostgreSQL (#6010)",
  () => {
    beforeAll(async () => {
      f = await cardRefundVoidRaceFixture(P, "Card refund void hold");
      await f.create();
    });

    beforeEach(async () => {
      await f.clear();
    });

    afterAll(async () => {
      await f?.remove();
    });

    const markSpares = async () => {
      const { markSpareCardRefundVoidsOnPayment } = await import("@/lib/card-refund-void-scan");
      return markSpareCardRefundVoidsOnPayment(f.paymentId, NOW);
    };
    const outcomeOf = async (noteId: string) => {
      const { readBankRefundVoidMarker } = await import("@/lib/bank-refund-void-marker");
      return readBankRefundVoidMarker((await f.linkOf(noteId)).metadata)?.outcome ?? null;
    };

    it("$50 voided and $30 never raised on one payment: $50 waits for an officer and $30 is raised", async () => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.cardRefund(3_000);
      await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided" });

      expect(await f.gap()).toEqual({ uncoveredCents: 8_000, awaitingOfficerCents: 5_000, noneNeededCents: 0, cardNoteRaisableCents: 3_000, paidAnotherWayUncoveredCents: 0 });
      expect(await f.missingNoteRow()).toMatchObject({ cardNoteRaisableCents: 3_000 });
      expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-n50`, heldCents: 5_000, noteAmountCents: 5_000, retiredNotFoundInXero: false })]);

      // Asked for the whole $80, the enqueue takes the $30.
      const queued = await f.enqueue(8_000);
      expect(queued.queueOperationId).toEqual(expect.any(String));
      expect((await f.noteRows()).map((row) => row.requestPayload)).toEqual([expect.objectContaining({ refundAmountCents: 3_000 })]);
      await f.runQueuedNotes();
      expect(f.made().map((made) => made.cents)).toEqual([3_000]);
      expect(await f.gap()).toMatchObject({ uncoveredCents: 5_000, awaitingOfficerCents: 5_000, cardNoteRaisableCents: 0 });
      expect(await f.missingNoteRow()).toBeNull();
      expect((await f.enqueue(5_000)).message).toContain(ASKED);
    });

    it("one $80 note over two refunds, voided: the whole $80 waits and nothing is raised", async () => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.cardRefund(3_000);
      await f.note({ id: `${P}-n80`, cents: 8_000, state: "voided" });

      expect(await f.gap()).toMatchObject({ uncoveredCents: 8_000, awaitingOfficerCents: 8_000, cardNoteRaisableCents: 0 });
      const refused = await f.enqueue(3_000);
      expect(refused.queueOperationId).toBeNull();
      expect(refused.message).toContain(ASKED);
      expect(await f.noteRows()).toEqual([]);
    });

    it("a note voided while its link is still switched on is held the same way", async () => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.note({ id: `${P}-on`, cents: 5_000, state: "voided-active" });

      expect(await f.gap()).toMatchObject({ awaitingOfficerCents: 5_000, cardNoteRaisableCents: 0 });
      expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000 })]);
      // Its record is not final until the nightly heal turns it off, so it is never marked spare.
      await f.note({ id: `${P}-cover`, cents: 5_000 });
      expect(await markSpares()).toBe(0);
    });

    it("$50 answered none needed, then a new $30 refund: the $30 is raised, the $50 never, and nobody is asked", async () => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.note({ id: `${P}-none`, cents: 5_000, state: "voided", marker: { outcome: "none-needed", at: NOW.toISOString(), note: "Paid outside Xero" } });
      expect(await f.gap()).toMatchObject({ noneNeededCents: 5_000, awaitingOfficerCents: 0, cardNoteRaisableCents: 0 });
      expect(await f.missingNoteRow()).toBeNull();
      expect((await f.enqueue(5_000)).message).toContain("an officer said no other is needed");

      await f.cardRefund(3_000);
      expect(await f.gap()).toMatchObject({ uncoveredCents: 8_000, noneNeededCents: 5_000, cardNoteRaisableCents: 3_000 });
      // It still holds money back, so the nightly tidy-up leaves the answer in place.
      expect(await markSpares()).toBe(0);
      await f.enqueue(8_000);
      await f.runQueuedNotes();
      expect(f.made().map((made) => made.cents)).toEqual([3_000]);
      expect(await f.asked()).toEqual([]);
      expect(await f.missingNoteRow()).toBeNull();
    });

    it("a bank-paid close on a card payment: its voided note is listed for its own $50, and the card's $30 is still raised", async () => {
      await f.cardPayment();
      await f.cardRefund(3_000);
      await f.closeWithVoidedNote(5_000);

      expect(await f.gap()).toEqual({ uncoveredCents: 8_000, paidAnotherWayUncoveredCents: 5_000, awaitingOfficerCents: 5_000, noneNeededCents: 0, cardNoteRaisableCents: 3_000 });
      expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000 })]);
      await f.enqueue(3_000);
      await f.runQueuedNotes();
      expect(f.made().map((made) => made.cents)).toEqual([3_000]);
      expect(await f.gap()).toMatchObject({ uncoveredCents: 5_000, awaitingOfficerCents: 5_000, cardNoteRaisableCents: 0 });
    });

    it("MUTATION: nothing raises that close's note again: not the enqueue, nor a row an older release had queued", async () => {
      await f.cardPayment();
      await f.closeWithVoidedNote(5_000);

      expect(await f.enqueue(5_000, { paidAnotherWayTaskId: f.taskId })).toMatchObject({ queueOperationId: null, heldBy: "officer" });
      const queued = await f.prisma.xeroSyncOperation.create({ data: { ...f.closeNoteRow(5_000), status: "PENDING", correlationKey: `${P}-again`, idempotencyKey: `${P}-again` } });
      await f.runQueuedNotes();
      expect(f.made()).toEqual([]);
      expect(await f.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({ status: "CANCELLED", responsePayload: { skippedAwaitingOfficer: true } });
      expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000 })]);
    });

    it("a legacy $50 void already replaced, then a new $30 refund before the first nightly run: the $30 is asked about, stays asked after the run, and an answer settles it", async () => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.note({ id: `${P}-old`, cents: 5_000, state: "voided" });
      await f.note({ id: `${P}-replacement`, cents: 5_000 });
      await f.cardRefund(3_000);

      // Between the release and the nightly run: asked about, never raised and never silent.
      expect((await f.enqueue(3_000)).message).toContain(ASKED);
      expect(await f.gap()).toMatchObject({ uncoveredCents: 3_000, awaitingOfficerCents: 3_000, cardNoteRaisableCents: 0 });
      expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-old`, heldCents: 3_000, noteAmountCents: 5_000 })]);
      // The night does not decide it either: the note holds money, so it stays on the list for an officer.
      expect(await markSpares()).toBe(0);
      expect(await outcomeOf(`${P}-old`)).toBeNull();
      expect(await f.asked()).toHaveLength(1);

      // The officer's answer settles it: "make a new note" queues exactly the $30.
      await f.answer(`${P}-old`, { answer: "fresh-note" });
      expect((await f.noteRows()).map((row) => row.requestPayload)).toEqual([expect.objectContaining({ refundAmountCents: 3_000 })]);
      expect(await f.gap()).toMatchObject({ uncoveredCents: 3_000, awaitingOfficerCents: 0, cardNoteRaisableCents: 3_000 });
      expect(await f.asked()).toEqual([]);
    });

    it("a legacy $50 void already replaced is marked spare by the nightly run, and a later $30 refund is raised with nobody asked", async () => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.note({ id: `${P}-old`, cents: 5_000, state: "voided" });
      await f.note({ id: `${P}-replacement`, cents: 5_000 });

      const { markSpareCardRefundVoids } = await import("@/lib/card-refund-void-scan");
      expect(await markSpareCardRefundVoids(NOW)).toBe(1);
      expect(await outcomeOf(`${P}-old`)).toBe("spare");
      expect(await markSpareCardRefundVoids(NOW)).toBe(0);

      await f.cardRefund(3_000);
      expect(await f.gap()).toMatchObject({ uncoveredCents: 3_000, awaitingOfficerCents: 0, cardNoteRaisableCents: 3_000 });
      await f.enqueue(3_000);
      await f.runQueuedNotes();
      expect(f.made().map((made) => made.cents)).toEqual([3_000]);
    });

    it("a none-needed answer another note has since covered becomes a spare, so it holds nothing back later", async () => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.note({ id: `${P}-none`, cents: 5_000, state: "voided", marker: { outcome: "none-needed", at: NOW.toISOString() } });
      await f.note({ id: `${P}-byhand`, cents: 5_000 });

      expect(await markSpares()).toBe(1);
      expect(await outcomeOf(`${P}-none`)).toBe("spare");
    });

    it("MUTATION: a $50 refund failed and a $30 one stands, both notes voided: neither is marked spare, and answering the $50 note asks about the $30 one", async () => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.cardRefund(3_000);
      await f.note({ id: `${P}-b30`, cents: 3_000, state: "voided", updatedAt: new Date("2026-06-20T00:00:00.000Z") });
      await f.note({ id: `${P}-a50`, cents: 5_000, state: "voided", updatedAt: new Date("2026-06-21T00:00:00.000Z") });
      await f.failRefund(1);

      // The $50 note was voided last, so it takes the $30 gap and the $30 note holds nothing: not the same as covered.
      expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-a50`, heldCents: 3_000 })]);
      expect(await markSpares()).toBe(0);
      expect(await outcomeOf(`${P}-b30`)).toBeNull();

      await f.answer(`${P}-a50`, { answer: "none-needed", reason: "Corrected in the accounts" });
      expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-b30`, heldCents: 3_000 })]);
      expect(await markSpares()).toBe(0);
      expect(await f.gap()).toMatchObject({ awaitingOfficerCents: 3_000, cardNoteRaisableCents: 0 });
    });

    it("MUTATION: a voided note whose refund then failed is not marked spare: the gap closed, but no live note closed it", async () => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.cardRefund(3_000);
      await f.note({ id: `${P}-a50`, cents: 5_000, state: "voided" });
      await f.note({ id: `${P}-b30`, cents: 3_000 });
      await f.failRefund(1);

      expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });
      expect(await markSpares()).toBe(0);
      expect(await outcomeOf(`${P}-a50`)).toBeNull();
      // Asked twice at worst: a later refund on the payment waits for an officer.
      await f.cardRefund(2_000);
      expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-a50`, heldCents: 2_000 })]);
    });

    it("MUTATION: a voided note for a late capture Xero has no receipt for any more is not marked spare on another refund's cover", async () => {
      const { CANCELLED_BOOKING_LATE_CAPTURE_REASON } = await import("@/lib/cancellation-settled-money");
      await f.cardPayment();
      await f.cardRefund(3_000);
      await f.note({ id: `${P}-live`, cents: 3_000 });
      const late = { stripePaymentIntentId: `${f.intentId}_late`, amountCents: 5_000 };
      const { id } = await f.prisma.paymentTransaction.create({
        data: { ...late, paymentId: f.paymentId, kind: "ADDITIONAL", source: "STRIPE", status: "REFUNDED", refundedAmountCents: 5_000, reason: CANCELLED_BOOKING_LATE_CAPTURE_REASON },
      });
      await f.prisma.paymentRefund.create({ data: { ...late, paymentId: f.paymentId, paymentTransactionId: id, stripeRefundId: `re_${P}_late`, currency: "nzd", status: "succeeded", stripeCreatedAt: new Date("2026-06-01T00:00:00.000Z") } });
      await f.prisma.payment.update({ where: { id: f.paymentId }, data: { refundedAmountCents: { increment: 5_000 } } });
      await f.note({ id: `${P}-late`, cents: 5_000, state: "voided" });

      // The $50 is out of what a note may answer, so the gap is closed: but nothing live covers it.
      expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });
      expect(await markSpares()).toBe(0);
      expect(await outcomeOf(`${P}-late`)).toBeNull();
    });

    it("MUTATION: a voided note is not marked spare on the note of a close whose late capture Xero has no receipt for any more", async () => {
      const { cardRefundPaidAnotherWayOccurrenceKey } = await import("@/lib/manual-refund-task-settlement-rules");
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided" });
      await f.closeWithVoidedNote(5_000);
      // The close's own note is live, but its receipt is gone: its $50 is out of what a note may answer.
      await f.prisma.xeroObjectLink.updateMany({ where: { localId: f.paymentId, xeroObjectId: `${P}-close` }, data: { active: true, metadata: { amountCents: 5_000, status: "AUTHORISED", perDelta: true } } });
      await f.prisma.manualRefundTask.update({ where: { id: f.taskId }, data: { occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey(`${P}-operation`, { xeroRefundNote: "after-receipt" }) } });

      expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });
      expect(await markSpares()).toBe(0);
      // Nor where the payment's refunded total has fallen short of its refunds (#3640) and no longer shows the $50.
      await f.setRefundedTotal(5_000);
      expect(await markSpares()).toBe(0);
      expect(await outcomeOf(`${P}-n50`)).toBeNull();
    });

    it("MUTATION: a voided note is not marked spare while the refunded total has fallen short of the payment's refunds: the gap is measured no higher than it", async () => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.cardRefund(3_000);
      await f.note({ id: `${P}-a50`, cents: 5_000, state: "voided" });
      await f.note({ id: `${P}-b30`, cents: 3_000 });
      await f.setRefundedTotal(3_000); // #3640: the total lost the $50 its own refund row still shows.

      expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });
      expect(await markSpares()).toBe(0);
      expect(await outcomeOf(`${P}-a50`)).toBeNull();
      // Once the total is put right, the $50 is asked about.
      await f.setRefundedTotal(8_000);
      expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-a50`, heldCents: 5_000 })]);
    });

    it("MUTATION: a voided note for a refund older than the payment's refund rows is not marked spare on a later refund's note", async () => {
      await f.cardPayment();
      // $50 on the refunded total with no refund row of its own, then a $30 refund with its row and its note.
      await f.prisma.payment.update({ where: { id: f.paymentId }, data: { refundedAmountCents: 5_000 } });
      await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided" });
      await f.cardRefund(3_000);
      await f.note({ id: `${P}-n30`, cents: 3_000, metadata: { perDelta: true } });

      expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });
      expect(await markSpares()).toBe(0);
      expect(await outcomeOf(`${P}-n50`)).toBeNull();

      // Nor where the booking has account credit for as much: a restore from before the marker counts as one, and explains no refund.
      await f.accountCredit(5_000);
      expect(await markSpares()).toBe(0);
      // Once the $50 has a live note of its own, it is replaced.
      await f.note({ id: `${P}-again`, cents: 5_000, metadata: { perDelta: true } });
      expect(await markSpares()).toBe(1);
      expect(await outcomeOf(`${P}-n50`)).toBe("spare");
    });

    it("MUTATION: a voided note on a payment with no refund left to note is not marked spare: nothing live covers anything", async () => {
      await f.cardPayment();
      await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided" });

      expect(await markSpares()).toBe(0);
      expect(await outcomeOf(`${P}-n50`)).toBeNull();
    });

    it("MUTATION: a voided note whose amount cannot be read shares last: the $50 note is asked about for its $50, and the other for what is left", async () => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.cardRefund(3_000);
      await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided", updatedAt: new Date("2026-06-20T00:00:00.000Z") });
      // Voided last, so it would be shared first on its date alone.
      await f.note({ id: `${P}-unread`, cents: 0, state: "voided", updatedAt: new Date("2026-06-21T00:00:00.000Z") });

      const asked = await f.asked();
      expect(asked).toHaveLength(2);
      expect(asked).toEqual(expect.arrayContaining([
        expect.objectContaining({ creditNoteNumber: `CN-${P}-n50`, heldCents: 5_000, noteAmountCents: 5_000 }),
        expect.objectContaining({ creditNoteNumber: `CN-${P}-unread`, heldCents: 3_000, noteAmountCents: null }),
      ]));
      expect(await markSpares()).toBe(0);
    });

    it("a \"Paid another way\" close's voided note is marked spare once a live note of its own answers the close, never on the card's cover", async () => {
      await f.cardPayment();
      await f.cardRefund(3_000);
      await f.note({ id: `${P}-card`, cents: 3_000 });
      await f.closeWithVoidedNote(5_000);
      // The card refund is covered; the close is not.
      expect(await markSpares()).toBe(0);
      // MUTATION: nor is it on the record of a card note that once answered it, which may be void by now.
      const { paidAnotherWayCardNoteCoverContext } = await import("@/lib/card-refund-paid-another-way-cash");
      const setCover = (reviewContext: Prisma.InputJsonValue) => f.prisma.manualRefundTask.update({ where: { id: f.taskId }, data: { reviewContext } });
      await setCover(paidAnotherWayCardNoteCoverContext(5_000)!);
      expect(await markSpares()).toBe(0);
      await setCover({});

      await f.prisma.xeroSyncOperation.create({ data: { ...f.closeNoteRow(5_000), status: "SUCCEEDED", xeroObjectId: `${P}-close-2`, correlationKey: `${P}-close-2`, idempotencyKey: `${P}-close-2` } });
      await f.note({ id: `${P}-close-2`, cents: 5_000, metadata: { perDelta: true } });
      expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });
      expect(await markSpares()).toBe(1);
      expect(await outcomeOf(`${P}-close`)).toBe("spare");
    });

    it("MUTATION: nothing is marked spare while a card refund's reversal is on its way to Xero: the cover is about to fall", async () => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.note({ id: `${P}-old`, cents: 5_000, state: "voided" });
      await f.note({ id: `${P}-replacement`, cents: 5_000 });
      const { XERO_OUTBOX_CARD_REFUND_REVERSAL_INVOICE_TYPE } = await import("@/lib/xero-card-refund-reversal-outbox");
      const reversal = await f.prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "Payment", localId: f.paymentId, status: "PENDING", queueType: XERO_OUTBOX_CARD_REFUND_REVERSAL_INVOICE_TYPE,
          requestPayload: { queueType: XERO_OUTBOX_CARD_REFUND_REVERSAL_INVOICE_TYPE, bookingId: f.bookingId, paymentId: f.paymentId, closeTaskId: f.taskId, amountCents: 5_000, closedOn: "2026-06-30" },
        },
      });

      expect(await markSpares()).toBe(0);
      expect(await outcomeOf(`${P}-old`)).toBeNull();
      await f.prisma.xeroSyncOperation.update({ where: { id: reversal.id }, data: { status: "CANCELLED" } });
      expect(await markSpares()).toBe(1);
    });

    it("MUTATION: a note covered only by a resolve made within the hour is not marked spare yet, for that resolve can still be withdrawn", async () => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.note({ id: `${P}-old`, cents: 5_000, state: "voided" });
      await f.note({ id: `${P}-byhand`, cents: 5_000 });
      const resolvedAt = (minutesAgo: number) => ({ manuallyResolvedAt: new Date(NOW.getTime() - minutesAgo * 60_000) });
      const row = await f.prisma.xeroSyncOperation.create({
        data: { direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: f.paymentId, status: "FAILED", xeroObjectId: `${P}-byhand`, ...resolvedAt(5) },
      });

      expect(await markSpares()).toBe(0);
      expect(await outcomeOf(`${P}-old`)).toBeNull();
      await f.prisma.xeroSyncOperation.update({ where: { id: row.id }, data: resolvedAt(24 * 60) });
      expect(await markSpares()).toBe(1);
    });

    it("MUTATION: a resolve that commits after the marking starts, just before it reads the cover, is seen: nothing is marked", async () => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.note({ id: `${P}-old`, cents: 5_000, state: "voided" });
      // A create that made its note in Xero and failed before its link was written: resolving it covers the $50.
      const row = await f.prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: f.paymentId, status: "FAILED", queueType: "REFUND_CREDIT_NOTE", xeroObjectId: `${P}-made`,
          requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000, watermarkCents: 5_000 },
        },
      });
      expect(await f.gap()).toMatchObject({ uncoveredCents: 5_000 });
      const { claimResolvedInXeroMark } = await import("@/lib/xero-operation-resolve-guards");
      const gaps = await import("@/lib/xero-refund-credit-note-gap");
      const realRead = gaps.readRefundCreditNoteGap;
      const spy = vi.spyOn(gaps, "readRefundCreditNoteGap").mockImplementationOnce(async (...args) => {
        // The officer's own write, on its own connection: it takes neither of the marking's locks.
        expect(await claimResolvedInXeroMark({ id: row.id, resolvedAt: NOW, reason: "In Xero", resolvedById: `${P}-member` })).toBe(true);
        return realRead(...args);
      });
      try {
        expect(await markSpares()).toBe(0);
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
      expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });
      expect(await outcomeOf(`${P}-old`)).toBeNull();
    });

    it("MUTATION: a resolve withdrawn just after the marking counted its note as cover is seen: nothing is marked", async () => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.note({ id: `${P}-old`, cents: 5_000, state: "voided" });
      const row = await f.prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: f.paymentId, status: "FAILED", queueType: "REFUND_CREDIT_NOTE", xeroObjectId: `${P}-made`,
          requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000, watermarkCents: 5_000 },
        },
      });
      const { claimResolvedInXeroMark, withdrawResolvedInXeroMark } = await import("@/lib/xero-operation-resolve-guards");
      expect(await claimResolvedInXeroMark({ id: row.id, resolvedAt: NOW, reason: "In Xero", resolvedById: `${P}-member` })).toBe(true);
      expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });
      const gaps = await import("@/lib/xero-refund-credit-note-gap");
      const realRead = gaps.readRefundCreditNoteGap;
      const spy = vi.spyOn(gaps, "readRefundCreditNoteGap").mockImplementationOnce(async (...args) => {
        const counted = await realRead(...args);
        // A retry turned out to be running, so the resolve takes its mark back, on its own connection.
        await withdrawResolvedInXeroMark(row.id, NOW);
        return counted;
      });
      try {
        expect(await markSpares()).toBe(0);
      } finally {
        spy.mockRestore();
      }
      expect(await outcomeOf(`${P}-old`)).toBeNull();
      expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000 })]);
    });

    it("MUTATION: a voided note whose link row is busy is left to the next nightly run, never waited on", async () => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.note({ id: `${P}-old`, cents: 5_000, state: "voided" });
      await f.note({ id: `${P}-replacement`, cents: 5_000 });
      const link = await f.linkOf(`${P}-old`);

      await f.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "XeroObjectLink" WHERE "id" = ${link.id} FOR UPDATE`;
        expect(await markSpares()).toBe(0);
      }, { timeout: 30_000 });
      expect(await outcomeOf(`${P}-old`)).toBeNull();
      expect(await markSpares()).toBe(1);
    });

    it.each([
      ["lock(1)", (tx: Prisma.TransactionClient) => tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`],
      // A writer that holds only the Payment row, in the mode every refunded-total writer takes it.
      ["the Payment row", async (tx: Prisma.TransactionClient) => (await import("@/lib/payment-transactions")).lockPaymentForRefundedTotal(tx, f.paymentId)],
    ])("MUTATION: the marking waits for %s, and measures the gap after it: a refund landing meanwhile is held, not marked spare", async (_, take) => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.note({ id: `${P}-old`, cents: 5_000, state: "voided" });
      await f.note({ id: `${P}-replacement`, cents: 5_000 });

      let marking!: Promise<number>;
      await f.prisma.$transaction(async (tx) => {
        await take(tx);
        marking = markSpares();
        // Let it reach the lock, then add the refund it must see.
        await expect.poll(async () => {
          const [{ n }] = await f.prisma.$queryRaw<Array<{ n: bigint }>>`
            SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
          return Number(n);
        }, { timeout: 10_000 }).toBe(1);
        await f.cardRefund(3_000, tx);
      }, { timeout: 30_000 });
      expect(await marking).toBe(0);
      expect(await outcomeOf(`${P}-old`)).toBeNull();
      expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 3_000 })]);
    });

    describe("a \"none needed\" answer an older release did not trim", () => {
      const REASON = "The treasurer corrected it in the accounts";
      const CREDIT: Array<[string, number]> = [["no account credit", 0], ["$20 of account credit", 2_000]];
      /** $40 refunded, its note voided, and answered none needed, on a payment whose booking has `creditCents` of account credit. */
      const fortyAnswered = async (creditCents: number) => {
        await f.cardPayment();
        if (creditCents > 0) await f.accountCredit(creditCents, { onTotal: true });
        await f.cardRefund(4_000);
        await f.note({ id: `${P}-n40`, cents: 4_000, state: "voided" });
        await f.answer(`${P}-n40`, { answer: "none-needed", reason: REASON });
      };
      /** An older release records the failure: the refund is owed again, and no answer is settled. */
      const olderReleaseRecordsFailure = async (nth: number, options?: { byTheApp?: boolean }) => {
        const settle = await import("@/lib/card-refund-void-settle");
        const spy = vi.spyOn(settle, "settleNoneNeededAfterFailure").mockResolvedValue(undefined);
        try {
          expect(await f.stripeFailsRefund(nth, options)).toBe("recorded");
          expect(spy).toHaveBeenCalled();
        } finally {
          spy.mockRestore();
        }
      };
      const sentAgain = async (cents: number) => {
        await f.prisma.paymentRecoveryOperation.updateMany({ where: { paymentId: f.paymentId }, data: { status: "SUCCEEDED" } });
        await f.cardRefund(cents);
      };

      it.each(CREDIT)("with %s, an older release raises the note all the same: the nightly run settles the answer, and the next refund gets its own", async (_, creditCents) => {
        await fortyAnswered(creditCents);
        await f.note({ id: `${P}-older`, cents: 4_000 });
        expect(await markSpares()).toBe(1);
        expect(await outcomeOf(`${P}-n40`)).toBe("spare");
        expect(await markSpares()).toBe(0);

        await f.cardRefund(2_500);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 2_500, awaitingOfficerCents: 0, noneNeededCents: 0, cardNoteRaisableCents: 2_500 });
        await f.enqueue(2_500);
        await f.runQueuedNotes();
        expect(f.made().map(({ cents }) => cents)).toEqual([2_500]);
      });

      it.each(CREDIT)("MUTATION: with %s, an older release records that refund's failure: the nightly run takes the answer back, and once it is sent again an officer is asked, told why", async (_, creditCents) => {
        await fortyAnswered(creditCents);
        await olderReleaseRecordsFailure(1, { byTheApp: true });
        expect(await markSpares()).toBe(1);
        expect(await outcomeOf(`${P}-n40`)).toBeNull();
        expect(await markSpares()).toBe(0);
        expect(await f.asked()).toEqual([]);

        await sentAgain(4_000);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 4_000, awaitingOfficerCents: 4_000, noneNeededCents: 0, cardNoteRaisableCents: 0 });
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 4_000, answeredBefore: { answer: "none-needed", reason: REASON } })]);
        // Nothing holds back the refund after that.
        await f.cardRefund(2_500);
        expect(await f.gap()).toMatchObject({ awaitingOfficerCents: 4_000, cardNoteRaisableCents: 2_500 });
      });

      it("MUTATION: an older release records the failure of another refund, whose own note is live: the $40 is asked about again, never trimmed to what is left and then raised", async () => {
        await fortyAnswered(0);
        await f.cardRefund(3_000);
        await f.note({ id: `${P}-live`, cents: 3_000, metadata: { perDelta: true } });
        await olderReleaseRecordsFailure(2);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 1_000, noneNeededCents: 1_000 });
        expect(await markSpares()).toBe(1);
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 1_000, answeredBefore: { answer: "none-needed", reason: REASON } })]);
        await f.cardRefund(3_000);
        expect(await f.gap()).toMatchObject({ awaitingOfficerCents: 4_000, cardNoteRaisableCents: 0 });
      });

      it("MUTATION: a $25 refund lands before the nightly run: the old answer holds it back only until then, and an officer is asked about it, told why", async () => {
        await fortyAnswered(2_000);
        await f.note({ id: `${P}-older`, cents: 4_000 });
        await f.cardRefund(2_500);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 2_500, noneNeededCents: 2_500, awaitingOfficerCents: 0, cardNoteRaisableCents: 0 });
        expect(await f.asked()).toEqual([]);

        expect(await markSpares()).toBe(1);
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 2_500, answeredBefore: { answer: "none-needed", reason: REASON } })]);
        // It holds that $25 at most: the refund after it is raised.
        await f.cardRefund(3_000);
        expect(await f.gap()).toMatchObject({ awaitingOfficerCents: 2_500, cardNoteRaisableCents: 3_000 });
        await f.answer(`${P}-n40`, { answer: "fresh-note" });
        await f.enqueue(3_000);
        await f.runQueuedNotes();
        expect(f.made().reduce((sum, { cents }) => sum + cents, 0)).toBe(5_500);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });
      });

      it("STATED LIMIT: a refund as large as the old answer lands before the nightly run: it reads as the refund the answer was about, so nobody is asked, and the older release's note stands for it", async () => {
        await fortyAnswered(0);
        await f.note({ id: `${P}-older`, cents: 4_000 });
        await f.cardRefund(4_000);
        expect(await markSpares()).toBe(0);
        expect(await f.asked()).toEqual([]);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 4_000, noneNeededCents: 4_000, cardNoteRaisableCents: 0 });
      });

      it("MUTATION: only part of the $40 raised by an older release: the officer is asked about the $25 left, and the next refund is raised whole", async () => {
        await fortyAnswered(2_000);
        await f.note({ id: `${P}-older`, cents: 1_500 });
        expect(await markSpares()).toBe(1);
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 2_500, answeredBefore: { answer: "none-needed", reason: REASON } })]);
        await f.cardRefund(2_500);
        expect(await f.gap()).toMatchObject({ awaitingOfficerCents: 2_500, cardNoteRaisableCents: 2_500 });
      });

      it("MUTATION: the refunded total $10 short of the refund rows: the answer is taken back, for the money comes back when that is put right", async () => {
        await fortyAnswered(0);
        await f.cardRefund(1_000);
        await f.setRefundedTotal(4_000);
        await f.note({ id: `${P}-older`, cents: 4_000 });
        expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });
        expect(await markSpares()).toBe(1);
        await f.setRefundedTotal(5_000);
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 1_000, answeredBefore: { answer: "none-needed", reason: REASON } })]);
      });

      describe("an answer about another note, before the nightly run", () => {
        it.each([["with a new note", { answer: "fresh-note" as const }], ["with none needed", { answer: "none-needed" as const, reason: "Also corrected" }]])("MUTATION: about another card refund, %s: refused until that run, which asks about the overtaken one", async (_, picked) => {
          await fortyAnswered(0);
          await f.cardRefund(3_000);
          await f.note({ id: `${P}-n30`, cents: 3_000, state: "voided" });
          // The dashboard refund of $40 fails: the total falls, and no refund is owed again.
          await olderReleaseRecordsFailure(1);
          const before = await f.linkOf(`${P}-n40`);
          await expect(f.answer(`${P}-n30`, picked)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("tonight's credit check must settle that first") });
          expect(await f.linkOf(`${P}-n40`)).toEqual(before);
          expect(await f.noteRows()).toEqual([]);

          expect(await markSpares()).toBe(1);
          // The $40 goes back again: an officer is asked about each, and nothing is raised for either by itself.
          await f.cardRefund(4_000);
          expect(await f.gap()).toMatchObject({ uncoveredCents: 7_000, awaitingOfficerCents: 7_000, cardNoteRaisableCents: 0 });
          expect(await f.asked()).toEqual(expect.arrayContaining([expect.objectContaining({ heldCents: 4_000, answeredBefore: { answer: "none-needed", reason: REASON } }), expect.objectContaining({ heldCents: 3_000, answeredBefore: null })]));
          await f.answer(`${P}-n30`, picked);
          expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 4_000 })]);
        });

        it("MUTATION: refused within an hour of a resolve that covers the overtaken one, for that resolve can still be withdrawn; taken after", async () => {
          await fortyAnswered(0);
          await f.cardRefund(3_000);
          await f.note({ id: `${P}-n30`, cents: 3_000, state: "voided" });
          await f.note({ id: `${P}-byhand`, cents: 4_000 });
          const row = await f.prisma.xeroSyncOperation.create({
            data: { direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: f.paymentId, status: "FAILED", xeroObjectId: `${P}-byhand`, manuallyResolvedAt: new Date(NOW.getTime() - 5 * 60_000) },
          });
          await expect(f.answer(`${P}-n30`, { answer: "none-needed", reason: "Also corrected" })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("resolved by hand within the last hour") });
          expect(await outcomeOf(`${P}-n40`)).toBe("none-needed");

          await f.prisma.xeroSyncOperation.update({ where: { id: row.id }, data: { manuallyResolvedAt: new Date(NOW.getTime() - 24 * 60 * 60_000) } });
          await f.answer(`${P}-n30`, { answer: "none-needed", reason: "Also corrected" });
          expect(await outcomeOf(`${P}-n40`)).toBe("spare");
        });

        it("MUTATION: about a \"Paid another way\" close: taken, and the card refund's answer is left for that run", async () => {
          await fortyAnswered(0);
          await f.closeWithVoidedNote(5_000);
          await olderReleaseRecordsFailure(1);
          await f.answer(`${P}-close`, { answer: "fresh-note" });
          expect(await outcomeOf(`${P}-n40`)).toBe("none-needed");
          expect(await markSpares()).toBe(1);
          await f.cardRefund(4_000);
          expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 4_000, answeredBefore: { answer: "none-needed", reason: REASON } })]);
        });
      });

      it("MUTATION: an answer nothing has outlived is left as it is", async () => {
        await fortyAnswered(2_000);
        const before = await f.linkOf(`${P}-n40`);
        expect(await markSpares()).toBe(0);
        expect(await f.linkOf(`${P}-n40`)).toEqual(before);
      });

      it("MUTATION: nor is one settled on a resolve made within the hour, or while a card refund's reversal is on its way to Xero", async () => {
        await fortyAnswered(2_000);
        await f.note({ id: `${P}-older`, cents: 4_000 });
        const row = await f.prisma.xeroSyncOperation.create({
          data: { direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: f.paymentId, status: "FAILED", xeroObjectId: `${P}-older`, manuallyResolvedAt: new Date(NOW.getTime() - 5 * 60_000) },
        });
        expect(await markSpares()).toBe(0);
        await f.prisma.xeroSyncOperation.update({ where: { id: row.id }, data: { manuallyResolvedAt: new Date(NOW.getTime() - 24 * 60 * 60_000) } });

        const reversal = await f.prisma.xeroSyncOperation.create({ data: f.reversalRow(4_000, "PENDING") });
        expect(await markSpares()).toBe(0);
        expect(await outcomeOf(`${P}-n40`)).toBe("none-needed");
        // Resolved by hand, that reversal may still have been made in Xero (ALP-1102). Once an officer
        // says it was not, it never comes, and must not hold the nightly run off for ever.
        await f.prisma.xeroSyncOperation.update({ where: { id: reversal.id }, data: { status: "FAILED", manuallyResolvedAt: new Date(NOW.getTime() - 24 * 60 * 60_000) } });
        expect(await markSpares()).toBe(0);
        const { responsePayloadStating } = await import("@/lib/xero-card-refund-reversal-outbox");
        await f.prisma.xeroSyncOperation.update({ where: { id: reversal.id }, data: { responsePayload: responsePayloadStating(null, { noneMadeAt: NOW }) } });
        expect(await markSpares()).toBe(1);
        expect(await outcomeOf(`${P}-n40`)).toBe("spare");
      });

      it("MUTATION: a resolve withdrawn just after the marking counted its note as cover: the answer reads as done with, then as still holding $25, so neither is written until a run that reads one of them twice", async () => {
        await fortyAnswered(2_000);
        await f.note({ id: `${P}-older`, cents: 1_500 });
        // Another $25 an older release raised: made in Xero, and failed before its link was written.
        const row = await f.prisma.xeroSyncOperation.create({
          data: {
            direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: f.paymentId, status: "FAILED", queueType: "REFUND_CREDIT_NOTE", xeroObjectId: `${P}-made`,
            requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 2_500, watermarkCents: 4_000 },
          },
        });
        const { claimResolvedInXeroMark, withdrawResolvedInXeroMark } = await import("@/lib/xero-operation-resolve-guards");
        expect(await claimResolvedInXeroMark({ id: row.id, resolvedAt: NOW, reason: "In Xero", resolvedById: `${P}-member` })).toBe(true);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 0, noneNeededCents: 0 });
        const before = await f.linkOf(`${P}-n40`);
        const gaps = await import("@/lib/xero-refund-credit-note-gap");
        const realRead = gaps.readRefundCreditNoteGap;
        const spy = vi.spyOn(gaps, "readRefundCreditNoteGap").mockImplementationOnce(async (...args) => {
          const counted = await realRead(...args);
          await withdrawResolvedInXeroMark(row.id, NOW);
          return counted;
        });
        try {
          expect(await markSpares()).toBe(0);
          expect(spy).toHaveBeenCalledTimes(2);
        } finally {
          spy.mockRestore();
        }
        expect(await f.linkOf(`${P}-n40`)).toEqual(before);

        expect(await markSpares()).toBe(1);
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 2_500, answeredBefore: { answer: "none-needed", reason: REASON } })]);
      });

      it("the nightly job itself reaches the payment, though its other notes cover it and no list names it", async () => {
        await fortyAnswered(2_000);
        await f.note({ id: `${P}-older`, cents: 4_000 });
        const { markSpareCardRefundVoids } = await import("@/lib/card-refund-void-scan");
        expect(await markSpareCardRefundVoids(NOW)).toBeGreaterThanOrEqual(1);
        expect(await outcomeOf(`${P}-n40`)).toBe("spare");
      });
    });

    it("a late capture kept on a booking Xero was never invoiced for: its voided note is held, listed, and not marked spare", async () => {
      const { CANCELLED_BOOKING_LATE_CAPTURE_REASON } = await import("@/lib/cancellation-settled-money");
      const { KEPT_LATE_CAPTURE_INVOICE_ROLE } = await import("@/lib/late-capture-kept-xero-rules");
      await f.cardPayment({ invoiced: false, transactionReason: CANCELLED_BOOKING_LATE_CAPTURE_REASON });
      await f.prisma.manualRefundTask.create({
        data: {
          id: f.taskId, bookingId: f.bookingId, paymentId: f.paymentId, amountCents: 40_000, raisedAmountCents: 40_000, status: "DISMISSED",
          kind: "DELETED_BOOKING_LATE_CAPTURE", lateCaptureApprovalIntentId: f.intentId, reason: `${P} kept late capture`,
        },
      });
      await f.prisma.xeroObjectLink.create({
        data: { localModel: "ManualRefundTask", localId: f.taskId, xeroObjectType: "INVOICE", xeroObjectId: `inv-${P}-kept`, role: KEPT_LATE_CAPTURE_INVOICE_ROLE, metadata: { amountCents: 40_000 } },
      });
      await f.cardRefund(5_000);
      // The note's own create row, as the outbox leaves it: the capture's ask already counts its $50.
      await f.prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: f.paymentId, status: "SUCCEEDED", queueType: "REFUND_CREDIT_NOTE", xeroObjectId: `${P}-late`,
          requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000, paymentIntentId: f.intentId, refundMethod: "card" }, correlationKey: `${P}-late`, idempotencyKey: `${P}-late`,
        },
      });
      await f.note({ id: `${P}-late`, cents: 5_000, state: "voided" });

      expect(await f.gap()).toMatchObject({ uncoveredCents: 5_000, awaitingOfficerCents: 5_000, cardNoteRaisableCents: 0 });
      expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-late`, heldCents: 5_000 })]);
      expect(await markSpares()).toBe(0);
      const refused = await f.enqueue(5_000, { paymentIntentId: f.intentId });
      expect(refused.queueOperationId).toBeNull();
      expect(await f.noteRows()).toHaveLength(1);
      // The repair tool says it waits, never that the note was already raised.
      const { noteLateCaptureRefunds } = await import("@/lib/late-capture-refund-credit-note");
      const noteAgain = () => noteLateCaptureRefunds({ paymentId: f.paymentId, paymentIntentId: f.intentId });
      expect(await noteAgain()).toBe("awaiting-officer");
      expect(await f.noteRows()).toHaveLength(1);

      // MUTATION: a newer voided note on the payment takes the whole gap, so the capture's own holds nothing: it still is not "already raised".
      await f.note({ id: `${P}-newer`, cents: 5_000, state: "voided" });
      expect((await f.asked()).map((item) => item.creditNoteNumber)).toEqual([`CN-${P}-newer`]);
      expect(await noteAgain()).toBe("awaiting-officer");
      await f.prisma.xeroObjectLink.deleteMany({ where: { localId: f.paymentId, xeroObjectId: `${P}-newer` } });

      // MUTATION: a second refund whose voided note is known only by its link, so the capture's ask still counts it: the enqueue holds it, and the answer is the same.
      await f.cardRefund(3_000);
      await f.note({ id: `${P}-late-2`, cents: 3_000, state: "voided" });
      expect(await noteAgain()).toBe("awaiting-officer");
      expect(await f.noteRows()).toHaveLength(1);

      // The kept invoice retired: the refund is no longer a note's to answer, and the voided note is not marked spare for it.
      await f.prisma.xeroObjectLink.updateMany({ where: { localId: f.taskId, role: KEPT_LATE_CAPTURE_INVOICE_ROLE }, data: { active: false } });
      expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });
      expect(await markSpares()).toBe(0);
      expect(await outcomeOf(`${P}-late`)).toBeNull();
    });

    it("a payment that cannot be measured is named, so the nightly alert still goes out, and the screen says it could not load", async () => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided" });
      const gaps = await import("@/lib/xero-refund-credit-note-gap");
      const { listCardRefundVoidsToAnswer, readCardRefundVoidsToAnswer } = await import("@/lib/card-refund-void-scan");
      const broken = vi.spyOn(gaps, "readRefundCreditNoteGap").mockRejectedValue(new Error("unreadable"));
      try {
        expect((await readCardRefundVoidsToAnswer()).unreadPaymentIds).toContain(f.paymentId);
        await expect(listCardRefundVoidsToAnswer()).rejects.toThrow("Could not measure");
      } finally {
        broken.mockRestore();
      }
    });

    describe("Retry and the operations list", () => {
      /** A failed run of the payment's $50 card note, whose earlier note was voided. */
      async function failedNoteBesideTheVoid() {
        await f.cardPayment();
        await f.cardRefund(5_000);
        const { queueOperationId } = await f.enqueue(5_000);
        await f.prisma.xeroSyncOperation.update({ where: { id: queueOperationId! }, data: { status: "FAILED", lastErrorMessage: "Xero refused the credit note" } });
        await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided" });
        return queueOperationId!;
      }
      const listed = async (id: string) => {
        const { heldCardNoteFields, readHeldCardNoteRows } = await import("@/lib/card-refund-void-retry");
        const { resolveFailedXeroOperationStates } = await import("@/lib/xero-admin-failures");
        const row = await f.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id } });
        const failures = await resolveFailedXeroOperationStates(row.status === "FAILED" ? [row] : []);
        return heldCardNoteFields((await readHeldCardNoteRows([row], failures)).get(id));
      };
      const retry = async (id: string) => {
        const { enqueueXeroSyncOperationRetry } = await import("@/lib/xero-operation-queue");
        return enqueueXeroSyncOperationRetry(id);
      };

      it("MUTATION: Retry on a note held in full is refused with the reason and queues nothing, and the list says it waits for an officer", async () => {
        const rowId = await failedNoteBesideTheVoid();

        await expect(retry(rowId)).rejects.toMatchObject({ status: 409, message: expect.stringContaining(ASKED) });
        expect(await f.prisma.xeroSyncOperation.count({ where: { correlationKey: { contains: rowId } } })).toBe(0);
        expect(await listed(rowId)).toEqual({ supported: false, reason: expect.stringContaining(ASKED), awaitsRefundNoteAnswer: true });
      });

      it.each([
        ["a queued note's row", {}],
        ["an older release's row, with no queue type and no watermark", { queueType: null, correlationKey: null, requestPayload: { allocation: { amount: 50 } } }],
      ])("MUTATION: voided after the Retry of %s was queued: the retry is skipped, no note is made, and the failed row still says it waits", async (_, shape) => {
        await f.cardPayment();
        await f.cardRefund(5_000);
        const rowId = (await f.enqueue(5_000)).queueOperationId!;
        await f.prisma.xeroSyncOperation.update({ where: { id: rowId }, data: { status: "FAILED", lastErrorMessage: "Xero refused the credit note", ...shape } });
        await retry(rowId);
        await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided" });

        const { processQueuedXeroOperationRetries } = await import("@/lib/xero-operation-queue");
        const result = await processQueuedXeroOperationRetries({ limit: 1 }, CLUB_FORMAT_TEST);

        expect(result).toMatchObject({ processed: 1, succeeded: 0, failed: 0, skipped: 1 });
        expect(f.made()).toEqual([]);
        expect(await listed(rowId)).toMatchObject({ awaitsRefundNoteAnswer: true });
      });

      it("MUTATION: a \"Paid another way\" close's failed row, its note since made by a retry and voided, is refused and listed the same way", async () => {
        await f.cardPayment();
        await f.cardRefund(3_000);
        await f.closeWithVoidedNote(5_000);
        const row = await f.prisma.xeroSyncOperation.create({ data: { ...f.closeNoteRow(5_000), status: "FAILED", correlationKey: `${P}-first`, idempotencyKey: `${P}-first` } });

        await expect(retry(row.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining(ASKED) });
        expect(await listed(row.id)).toMatchObject({ supported: false, awaitsRefundNoteAnswer: true });
      });

      it("MUTATION: an older release's $50 row retried beside a new $30 refund makes the $30 only, never the voided $50 again", async () => {
        await f.cardPayment();
        await f.cardRefund(5_000);
        const rowId = (await f.enqueue(5_000)).queueOperationId!;
        await f.prisma.xeroSyncOperation.update({
          where: { id: rowId },
          data: { status: "FAILED", lastErrorMessage: "Xero refused the credit note", queueType: null, correlationKey: null, requestPayload: { allocation: { amount: 50 } } },
        });
        await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided" });
        await f.cardRefund(3_000);
        await retry(rowId);

        const { processQueuedXeroOperationRetries } = await import("@/lib/xero-operation-queue");
        await f.withFakeXero(() => processQueuedXeroOperationRetries({ limit: 1 }, CLUB_FORMAT_TEST));

        expect(f.made().map((made) => made.cents)).toEqual([3_000]);
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000 })]);
      });

      /** The payment's one $50 refund, with an older release's failed row for it, retried. */
      async function olderRowRetried(before: () => Promise<unknown>) {
        await f.cardPayment();
        await f.cardRefund(5_000);
        const rowId = (await f.enqueue(5_000)).queueOperationId!;
        await f.prisma.xeroSyncOperation.update({
          where: { id: rowId },
          data: { status: "FAILED", lastErrorMessage: "Xero refused the credit note", queueType: null, correlationKey: null, requestPayload: { allocation: { amount: 50 } } },
        });
        await before();
        await retry(rowId);
      }
      const runRetries = async () => {
        const { processQueuedXeroOperationRetries } = await import("@/lib/xero-operation-queue");
        return f.withFakeXero(() => processQueuedXeroOperationRetries({ limit: 1 }, CLUB_FORMAT_TEST));
      };

      it("MUTATION: an older release's $50 row makes nothing once its voided note is marked spare on cover an officer resolved by hand", async () => {
        await olderRowRetried(async () => {
          await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided", marker: { outcome: "spare", at: NOW.toISOString() } });
          // Resolved by hand naming no note: it covers the $50, and there is no live note to find.
          await f.prisma.xeroSyncOperation.create({
            data: {
              direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: f.paymentId, status: "SUCCEEDED", queueType: "REFUND_CREDIT_NOTE",
              requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000, watermarkCents: 5_000 }, manuallyResolvedAt: new Date("2026-06-02T00:00:00.000Z"),
            },
          });
          expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });
        });

        // Finished as covered, not left failing.
        expect(await runRetries()).toMatchObject({ processed: 1, succeeded: 1 });
        expect(f.made()).toEqual([]);
      });

      it("MUTATION: a $50 note voided while an older release's row looks for it is not replaced: the run fails, and the refund waits for an officer", async () => {
        await olderRowRetried(() => f.note({ id: `${P}-n50`, cents: 5_000 }));
        const holdModule = await import("@/lib/card-refund-void-hold");
        const realRead = holdModule.paymentIdsWithVoidedNote;
        const spy = vi.spyOn(holdModule, "paymentIdsWithVoidedNote").mockImplementationOnce(async (...args) => {
          const before = await realRead(...args);
          await f.inboundVoid(`${P}-n50`);
          return before;
        });
        try {
          expect(await runRetries()).toMatchObject({ processed: 1, succeeded: 0 });
        } finally {
          spy.mockRestore();
        }

        expect(f.made()).toEqual([]);
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000 })]);
      });

      it("MUTATION: a failed row a later run repaired, or a newer attempt replaced, is not said to wait for an officer, and Retry is still not offered", async () => {
        const rowId = await failedNoteBesideTheVoid();
        const row = await f.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: rowId } });
        const { heldCardNoteFields, readHeldCardNoteRows } = await import("@/lib/card-refund-void-retry");
        const { resolveFailedXeroOperationStates } = await import("@/lib/xero-admin-failures");
        const again = await f.prisma.xeroSyncOperation.create({
          data: {
            direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: f.paymentId, status: "FAILED", queueType: "REFUND_CREDIT_NOTE",
            requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000, watermarkCents: 5_000 }, correlationKey: row.correlationKey, createdAt: new Date(row.createdAt.getTime() + 60_000),
          },
        });
        const failed = [row, again];
        const states = await resolveFailedXeroOperationStates(failed);
        expect(failed.map(({ id }) => states.get(id)?.state)).toEqual(["SUPERSEDED", "ACTIVE"]);
        const held = await readHeldCardNoteRows(failed, states);
        expect(heldCardNoteFields(held.get(row.id))).toEqual({ supported: false, reason: expect.stringContaining("on this payment"), awaitsRefundNoteAnswer: false });
        expect(heldCardNoteFields(held.get(again.id))).toMatchObject({ awaitsRefundNoteAnswer: true });

        // The same run finishing instead repairs the first row.
        await f.prisma.xeroSyncOperation.update({ where: { id: again.id }, data: { status: "SUCCEEDED" } });
        expect(await listed(row.id)).toMatchObject({ supported: false, awaitsRefundNoteAnswer: false });
      });

      it("a refund beside the held one is still the app's to raise, so Retry goes ahead and the row is not marked", async () => {
        const rowId = await failedNoteBesideTheVoid();
        await f.cardRefund(3_000);

        expect(await listed(rowId)).toEqual({ awaitsRefundNoteAnswer: false });
        await expect(retry(rowId)).resolves.toBeTruthy();
      });
    });

    it("a note retired because Xero does not hold it (#5233) is held and listed as retired", async () => {
      const { RETIRED_NOT_FOUND_IN_XERO_KEY } = await import("@/lib/xero-missing-refund-note");
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.note({ id: `${P}-retired`, cents: 5_000, state: "voided", metadata: { status: "DELETED", [RETIRED_NOT_FOUND_IN_XERO_KEY]: { tenantId: "tenant", organisationName: null, actorId: "maintainer", recounted: true } } });

      expect(await f.gap()).toMatchObject({ awaitingOfficerCents: 5_000, cardNoteRaisableCents: 0 });
      expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000, retiredNotFoundInXero: true })]);
    });
  },
);
