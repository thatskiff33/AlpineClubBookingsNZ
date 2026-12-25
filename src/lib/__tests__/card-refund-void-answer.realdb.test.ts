/**
 * Real-PostgreSQL proof of #6010 (owner decision, 24 Dec 2026,
 * `INV-ADDPAY-069`): an officer's answer about a card refund whose Xero credit
 * note was voided or retired. In dollars, through the real service, enqueue,
 * outbox and failed-refund recorder, over a fake Xero:
 *
 * - once only: two officers at the same moment, or one pressing twice, record
 *   one answer and queue one note;
 * - each answer settles exactly the refund the note held, and never changes the
 *   refunded total, the money ledger or a refund row;
 * - an answer never covers a later refund: a legacy void already replaced, two
 *   voids sharing a gap a failed refund shrank, and a "none needed" on a payment
 *   whose refund then failed, asked about again where the app cannot tell whose;
 * - a bank-paid close, and a late capture on a booking Xero was never invoiced
 *   for, are answered on their own record and invoice;
 * - a note made after an answer, by the app or by hand, is asked about again
 *   if it is voided too;
 * - an answer waits for lock(1) and for the Payment row, and sees the refund or
 *   the failure that committed meanwhile; one that commits while a queued note's
 *   run is being sized has that run raise nothing.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions, which
 * imports this file so CI reaches it; it owns and cleans its own `race-6010a-`
 * fixtures. No Stripe or Xero call is made.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Prisma } from "@prisma/client";

import { cardRefundVoidRaceFixture, type CardRefundVoidRaceFixture, type FixtureAnswer } from "./support/card-refund-void-race-fixture";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const P = "race-6010a";
const ALREADY_ANSWERED = "This credit note has already been answered";
const NOTHING_TO_ANSWER = "No refund is waiting on this credit note any more";
const AMOUNT_MOVED = "The refund waiting on this credit note changed";
const JUST_RESOLVED = "resolved by hand within the last hour";
const REVERSAL_NOT_STATED = "resolved by hand without saying whether it was made in Xero";
const REFUND_FAILED = "A card refund on this payment failed, so the amount waiting on this credit note can still change";

const NEW_NOTE: FixtureAnswer = { answer: "fresh-note" };
const NONE_NEEDED: FixtureAnswer = { answer: "none-needed", reason: "The treasurer corrected it in the accounts" };

let f: CardRefundVoidRaceFixture;

(RUN ? describe : describe.skip)(
  "an officer's answer about a voided card refund note - real PostgreSQL (#6010)",
  { timeout: 30_000 },
  () => {
    beforeAll(async () => {
      f = await cardRefundVoidRaceFixture(P, "Card refund void answer");
      await f.create();
    });

    beforeEach(async () => {
      await f.clear();
    });

    afterAll(async () => {
      await f?.remove();
    });

    const markerOf = async (noteId: string) => {
      const { readBankRefundVoidMarker } = await import("@/lib/bank-refund-void-marker");
      return readBankRefundVoidMarker((await f.linkOf(noteId)).metadata);
    };
    /** The cents of each note the app queued, oldest first. */
    const queuedCents = async () => (await f.noteRows()).filter((row) => row.status === "PENDING").map((row) => (row.requestPayload as { refundAmountCents: number }).refundAmountCents);
    const madeCents = () => f.made().map(({ cents }) => cents);
    const audits = () => f.prisma.auditLog.findMany({ where: { targetId: f.bookingId, action: "booking-payment.card-refund.void-answered" } });
    /** What Stripe proved, which no answer may touch. */
    const moneyFacts = async () => ({
      payment: await f.prisma.payment.findUniqueOrThrow({ where: { id: f.paymentId }, select: { amountCents: true, refundedAmountCents: true, status: true } }),
      transactions: await f.prisma.paymentTransaction.findMany({ where: { paymentId: f.paymentId }, orderBy: { id: "asc" }, select: { id: true, refundedAmountCents: true, status: true } }),
      refunds: await f.prisma.paymentRefund.findMany({ where: { paymentId: f.paymentId }, orderBy: { id: "asc" } }),
      ledger: await f.prisma.bookingLedgerLine.findMany({ where: { bookingId: f.bookingId }, orderBy: { id: "asc" } }),
      tasks: await f.prisma.manualRefundTask.findMany({ where: { bookingId: f.bookingId }, orderBy: { id: "asc" } }),
      credits: await f.prisma.memberCredit.count({ where: { sourceBookingId: f.bookingId } }),
    });
    /** $50 refunded, its note voided. */
    const voidedFifty = async () => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided" });
    };
    /** The officer's statement on a reversal row resolved by hand, as the resolve route records it. */
    const saidNoneMade = async (id: string) => {
      const { responsePayloadStating } = await import("@/lib/xero-card-refund-reversal-outbox");
      await f.prisma.xeroSyncOperation.update({ where: { id }, data: { responsePayload: responsePayloadStating(null, { noneMadeAt: new Date() }) } });
    };
    /** Wait until exactly `count` sessions are waiting on another's lock. */
    const blockedBackends = (count: number) =>
      expect.poll(async () => {
        const [{ n }] = await f.prisma.$queryRaw<Array<{ n: bigint }>>`
          SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
        return Number(n);
      }, { timeout: 10_000 }).toBe(count);
    /** Hold `lock(1)` until `waiting` answers are queued behind it, then let them go together. */
    async function together<T>(answers: Array<() => Promise<T>>): Promise<Array<PromiseSettledResult<T>>> {
      let pressed!: Promise<Array<PromiseSettledResult<T>>>;
      await f.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        pressed = Promise.allSettled(answers.map((press) => press()));
        await blockedBackends(answers.length);
      }, { timeout: 30_000 });
      return pressed;
    }

    describe("once only", () => {
      it.each([
        ["two officers", [`${P}-officer-1`, `${P}-officer-2`]],
        ["one officer pressing twice", [`${P}-officer-1`, `${P}-officer-1`]],
      ])("MUTATION: %s ask for a new note at once: one answer is recorded, one note queued for the 5000 cents, and the other gets a 409", async (_who, officers) => {
        await f.prisma.member.createMany({
          data: [...new Set(officers)].map((id) => ({ id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Race", lastName: "Officer", role: "USER" as const, ageTier: "ADULT" as const })),
          skipDuplicates: true,
        });
        try {
          await voidedFifty();
          const results = await together(officers.map((actingMemberId) => () => f.answer(`${P}-n50`, NEW_NOTE, { heldCents: 5_000, actingMemberId })));

          expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
          const [lost] = results.filter((result) => result.status === "rejected");
          expect(lost!.reason).toMatchObject({ status: 409, message: expect.stringContaining(ALREADY_ANSWERED) });
          expect(await queuedCents()).toEqual([5_000]);
          expect(await audits()).toHaveLength(1);
          await f.runQueuedNotes();
          expect(madeCents()).toEqual([5_000]);
          expect(await f.gap()).toMatchObject({ uncoveredCents: 0, awaitingOfficerCents: 0 });
        } finally {
          await f.clear();
          await f.prisma.auditLog.deleteMany({ where: { memberId: { in: officers } } });
          await f.prisma.member.deleteMany({ where: { id: { in: officers } } });
        }
      });

      it("a second, different answer afterwards gets a 409 and changes nothing", async () => {
        await voidedFifty();
        await f.answer(`${P}-n50`, NONE_NEEDED);
        await expect(f.answer(`${P}-n50`, NEW_NOTE, { heldCents: 5_000 })).rejects.toMatchObject({ status: 409, message: expect.stringContaining(ALREADY_ANSWERED) });
        expect(await f.noteRows()).toEqual([]);
        expect(await markerOf(`${P}-n50`)).toMatchObject({ outcome: "none-needed", amountCents: 5_000 });
        expect(await audits()).toHaveLength(1);
      });

      it("MUTATION: a voided link another writer holds is refused at once, never waited on, and nothing is recorded", async () => {
        const { isPostgresLockNotAvailable } = await import("@/lib/prisma-errors");
        await voidedFifty();
        const { id } = await f.linkOf(`${P}-n50`);
        await f.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "XeroObjectLink" WHERE "id" = ${id} FOR UPDATE`;
          const busy = await f.answer(`${P}-n50`, NEW_NOTE, { heldCents: 5_000 }).then(() => null, (error: unknown) => error);
          expect(isPostgresLockNotAvailable(busy)).toBe(true);
        }, { timeout: 30_000 });
        expect(await f.noteRows()).toEqual([]);
        expect(await audits()).toEqual([]);
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000 })]);
      });

      it("MUTATION: an amount that moved since the officer saw it is refused: $50 shown, $80 waiting", async () => {
        await voidedFifty();
        await f.cardRefund(3_000);
        await f.note({ id: `${P}-n30`, cents: 3_000, state: "voided" });
        await f.prisma.xeroObjectLink.updateMany({ where: { localId: f.paymentId, xeroObjectId: `${P}-n50` }, data: { metadata: { amountCents: 8_000, status: "VOIDED" } } });
        await f.prisma.xeroObjectLink.deleteMany({ where: { localId: f.paymentId, xeroObjectId: `${P}-n30` } });
        await expect(f.answer(`${P}-n50`, NEW_NOTE, { heldCents: 5_000 })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("changed") });
        expect(await f.noteRows()).toEqual([]);
        expect(await markerOf(`${P}-n50`)).toBeNull();
      });
    });

    describe("MUTATION: the answer waits for each lock, and is about what the payment holds once it has it", () => {
      /** Each lock on its own, as a writer that takes only that one holds it. */
      const locks: Array<[string, (tx: Prisma.TransactionClient) => Promise<unknown>]> = [
        ["lock(1)", (tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`],
        ["the Payment row", async (tx) => (await import("@/lib/payment-transactions")).lockPaymentForRefundedTotal(tx, f.paymentId)],
      ];
      const failed = async (tx: Prisma.TransactionClient) => {
        await tx.paymentRefund.update({ where: { stripeRefundId: `re_${P}_2` }, data: { status: "failed" } });
        await tx.payment.update({ where: { id: f.paymentId }, data: { refundedAmountCents: { decrement: 3_000 } } });
        await tx.paymentTransaction.updateMany({ where: { paymentId: f.paymentId }, data: { refundedAmountCents: { decrement: 3_000 } } });
      };
      const cases = locks.flatMap(([lock, take]) => [
        { lock, take, lands: "another $20 refund", land: (tx: Prisma.TransactionClient) => f.cardRefund(2_000, tx), says: AMOUNT_MOVED, holds: 5_000 },
        { lock, take, lands: "the $30 refund's failure", land: failed, says: NOTHING_TO_ANSWER, holds: 0 },
      ]);

      it.each(cases)("$lock: $lands commits while the answer waits, so the amount it was shown is refused and nothing is recorded", async ({ take, land, says, holds }) => {
        // The $50 note was replaced, so all it holds is the $30 refund made since.
        await voidedFifty();
        await f.note({ id: `${P}-replacement`, cents: 5_000 });
        await f.cardRefund(3_000);
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 3_000 })]);

        let answered!: Promise<unknown>;
        await f.prisma.$transaction(async (tx) => {
          await take(tx);
          answered = f.answer(`${P}-n50`, NEW_NOTE, { heldCents: 3_000 }).then(() => "answered", (error: unknown) => error);
          await blockedBackends(1);
          await land(tx);
        }, { timeout: 30_000 });
        expect(await answered).toMatchObject({ status: 409, message: expect.stringContaining(says) });
        expect(await f.noteRows()).toEqual([]);
        expect(await markerOf(`${P}-n50`)).toBeNull();
        expect(await audits()).toEqual([]);
        expect((await f.asked()).map(({ heldCents }) => heldCents)).toEqual(holds ? [holds] : []);
      });
    });

    describe("an answer that commits while a queued note's run is being sized", () => {
      /** Run the queue, and have `answers` commit between the run's read of the cover and its read of the hold. */
      const runWith = async (reader: "readUnheldCardRefundGap" | "readUnheldCloseGap", answers: () => Promise<unknown>) => {
        const hold = await import("@/lib/card-refund-void-hold");
        const realRead = hold[reader] as (...args: unknown[]) => Promise<never>;
        const spy = vi.spyOn(hold, reader).mockImplementationOnce(async (...args: unknown[]) => {
          await answers();
          return realRead(...args);
        });
        try {
          const result = await f.runQueuedNotes();
          expect(spy).toHaveBeenCalled();
          return result;
        } finally {
          spy.mockRestore();
        }
      };
      /** Back in the queue with its reason, not failed: the next run sizes it afresh. */
      const WAITS = { status: "PENDING", lastErrorMessage: expect.stringContaining("changed while its credit note was sized") };
      const madeByHand = (noteId: string) => () => f.answer(noteId, { answer: "recorded-in-xero", creditNoteNumber: f.noteMadeInXero(`${P}-byhand`, 5_000) }, { heldCents: 5_000 });

      it("MUTATION: \"I've already made one\" for the $50 the run is about: the app makes no second $50 note, now or later", async () => {
        await f.cardPayment();
        await f.cardRefund(5_000);
        // Queued before the void was seen, as an older release's nightly run leaves it.
        await f.enqueue(5_000);
        await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided" });
        await runWith("readUnheldCardRefundGap", madeByHand(`${P}-n50`));
        expect(madeCents()).toEqual([]);
        expect(await f.noteRows()).toHaveLength(1);
        expect((await f.noteRows()).at(-1)).toMatchObject(WAITS);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 0, awaitingOfficerCents: 0, cardNoteRaisableCents: 0 });
        await f.runQueuedNotes();
        expect((await f.noteRows()).at(-1)!.status).toBe("SUCCEEDED");
        expect(madeCents()).toEqual([]);
        expect((await f.enqueue(5_000)).queueOperationId).toBeNull();
      });

      it("MUTATION: the same for a \"Paid another way\" close's own note", async () => {
        await f.cardPayment();
        await f.closeWithVoidedNote(5_000);
        await f.prisma.xeroSyncOperation.create({ data: { ...f.closeNoteRow(5_000), status: "PENDING", correlationKey: `${P}-close-2`, idempotencyKey: `${P}-close-2` } });
        await runWith("readUnheldCloseGap", madeByHand(`${P}-close`));
        expect(madeCents()).toEqual([]);
        expect(await f.noteRows()).toHaveLength(2);
        expect((await f.noteRows()).at(-1)).toMatchObject(WAITS);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 0, paidAnotherWayUncoveredCents: 0 });
      });

      it("a new note asked for there is one note: the run is sized from what the answer left", async () => {
        await f.cardPayment();
        await f.cardRefund(5_000);
        await f.enqueue(5_000);
        await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided" });
        await runWith("readUnheldCardRefundGap", () => f.answer(`${P}-n50`, NEW_NOTE, { heldCents: 5_000 }));
        await f.runQueuedNotes();
        expect(madeCents()).toEqual([5_000]);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });
      });
    });

    describe("what each answer settles", () => {
      const answers: Array<[string, () => FixtureAnswer, { outcome: string; queued: number[]; gap: object }]> = [
        ["a new note", () => NEW_NOTE, { outcome: "fresh-note", queued: [5_000], gap: { uncoveredCents: 5_000, awaitingOfficerCents: 0, cardNoteRaisableCents: 5_000 } }],
        ["already made one", () => ({ answer: "recorded-in-xero", creditNoteNumber: f.noteMadeInXero(`${P}-byhand`, 5_000) }), { outcome: "recorded-in-xero", queued: [], gap: { uncoveredCents: 0, awaitingOfficerCents: 0, cardNoteRaisableCents: 0 } }],
        ["none is needed", () => NONE_NEEDED, { outcome: "none-needed", queued: [], gap: { uncoveredCents: 5_000, awaitingOfficerCents: 0, noneNeededCents: 5_000, cardNoteRaisableCents: 0 } }],
      ];

      it.each(answers)("%s: the refund held is settled, the refund's own records are untouched, and the audit log says who answered", async (_name, picked, expected) => {
        await voidedFifty();
        const before = await moneyFacts();
        expect(await f.answer(`${P}-n50`, picked())).toMatchObject({ amountCents: 5_000, bookingId: f.bookingId });

        expect(await moneyFacts()).toEqual(before);
        expect(await queuedCents()).toEqual(expected.queued);
        expect(await f.gap()).toMatchObject(expected.gap);
        expect(await markerOf(`${P}-n50`)).toMatchObject({ outcome: expected.outcome, amountCents: 5_000, memberId: f.memberId });
        expect(await f.asked()).toEqual([]);
        expect(await audits()).toEqual([expect.objectContaining({ actorMemberId: f.memberId, metadata: expect.objectContaining({ paymentId: f.paymentId, amountCents: 5_000 }) })]);
      });

      it.each(answers)("%s: a later refund is still raised, whole and once", async (_name, picked) => {
        await voidedFifty();
        await f.answer(`${P}-n50`, picked());
        await f.runQueuedNotes();
        const before = f.made().length;
        await f.cardRefund(3_000);
        await f.enqueue(3_000);
        await f.runQueuedNotes();
        expect(madeCents().slice(before)).toEqual([3_000]);
        expect(await f.asked()).toEqual([]);
        expect((await f.enqueue(8_000)).queueOperationId).toBeNull();
      });

      it.each([
        ["a new note", () => NEW_NOTE, [3_000]],
        ["already made one", (): FixtureAnswer => ({ answer: "recorded-in-xero", creditNoteNumber: f.noteMadeInXero(`${P}-byhand`, 3_000) }), []],
        ["none is needed", () => NONE_NEEDED, []],
      ] as const)("MUTATION: a legacy void already replaced, then a new refund: answered %s for the new refund alone, and the one after it is raised", async (_name, picked, raised) => {
        await voidedFifty();
        await f.note({ id: `${P}-replacement`, cents: 5_000 });
        await expect(f.answer(`${P}-n50`, picked(), { heldCents: 5_000 })).rejects.toMatchObject({ status: 409, message: expect.stringContaining(NOTHING_TO_ANSWER) });
        await f.cardRefund(3_000);

        expect(await f.answer(`${P}-n50`, picked())).toMatchObject({ amountCents: 3_000 });
        await f.runQueuedNotes();
        expect(madeCents()).toEqual(raised);
        expect(await f.asked()).toEqual([]);

        await f.cardRefund(2_000);
        await f.enqueue(2_000);
        await f.runQueuedNotes();
        expect(madeCents()).toEqual([...raised, 2_000]);
        expect(await f.asked()).toEqual([]);
      });

      it("a note retired because Xero does not hold it: a new note is refused, and the other two answers stand", async () => {
        const { RETIRED_NOTE_NO_NEW_NOTE } = await import("@/lib/bank-refund-void-follow-up-copy");
        const { RETIRED_NOT_FOUND_IN_XERO_KEY } = await import("@/lib/xero-missing-refund-note");
        const retired = { status: "DELETED", [RETIRED_NOT_FOUND_IN_XERO_KEY]: { tenantId: "tenant", organisationName: null, actorId: "maintainer", recounted: true } };
        await f.cardPayment();
        await f.cardRefund(8_000);
        await f.note({ id: `${P}-gone-1`, cents: 5_000, state: "voided", metadata: retired });
        await f.note({ id: `${P}-gone-2`, cents: 3_000, state: "voided", metadata: retired });
        await expect(f.answer(`${P}-gone-1`, NEW_NOTE)).rejects.toMatchObject({ status: 409, message: RETIRED_NOTE_NO_NEW_NOTE });
        expect(await f.noteRows()).toEqual([]);

        await f.answer(`${P}-gone-1`, { answer: "recorded-in-xero", creditNoteNumber: f.noteMadeInXero(`${P}-byhand`, 5_000) });
        await f.answer(`${P}-gone-2`, NONE_NEEDED);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 3_000, noneNeededCents: 3_000, awaitingOfficerCents: 0, cardNoteRaisableCents: 0 });
      });

      it("a payment with no Xero invoice: a new note is refused, and nothing is recorded", async () => {
        await f.cardPayment({ invoiced: false });
        await f.cardRefund(5_000);
        await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided" });
        await expect(f.answer(`${P}-n50`, NEW_NOTE)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("no Xero invoice for a credit note to credit") });
        expect(await f.noteRows()).toEqual([]);
        expect(await markerOf(`${P}-n50`)).toBeNull();
      });

      it("a hand-made note for the wrong amount, or already recorded here, is refused and nothing is recorded", async () => {
        await voidedFifty();
        await expect(f.answer(`${P}-n50`, { answer: "recorded-in-xero", creditNoteNumber: f.noteMadeInXero(`${P}-forty`, 4_000) })).rejects.toMatchObject({ message: expect.stringContaining("not $50.00") });
        await f.note({ id: `${P}-again`, cents: 5_000, metadata: { perDelta: true } });
        await f.cardRefund(5_000);
        await expect(f.answer(`${P}-n50`, { answer: "recorded-in-xero", creditNoteNumber: f.noteMadeInXero(`${P}-again`, 5_000) })).rejects.toMatchObject({ status: 409 });
        expect(await markerOf(`${P}-n50`)).toBeNull();
        expect(await f.gap()).toMatchObject({ awaitingOfficerCents: 5_000 });
      });

      it("MUTATION: a new note while another $50 refund's is still on its way is refused, not taken for the officer's; once that is sent, both refunds have one", async () => {
        await voidedFifty();
        await f.cardRefund(5_000);
        await f.enqueue(5_000);
        await expect(f.answer(`${P}-n50`, NEW_NOTE)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("on its way to Xero") });
        expect(await queuedCents()).toEqual([5_000]);
        expect(await markerOf(`${P}-n50`)).toBeNull();

        await f.runQueuedNotes();
        await f.answer(`${P}-n50`, NEW_NOTE);
        await f.runQueuedNotes();
        expect(madeCents()).toEqual([5_000, 5_000]);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });
      });

      it("MUTATION: the same note queued at the same moment without lock(1), as the nightly run would, is refused and nothing is recorded", async () => {
        await voidedFifty();
        await f.answer(`${P}-n50`, NEW_NOTE);
        const row = await f.prisma.xeroSyncOperation.findFirstOrThrow({ where: { localId: f.paymentId } });
        await f.clear();
        await voidedFifty();
        let answered!: Promise<unknown>;
        await f.prisma.$transaction(async (tx) => {
          await tx.xeroSyncOperation.create({ data: { ...row, requestPayload: row.requestPayload as object, responsePayload: undefined } });
          answered = f.answer(`${P}-n50`, NEW_NOTE).then(() => null, (error: unknown) => error);
          await blockedBackends(1);
        }, { timeout: 30_000 });
        expect(await answered).toMatchObject({ status: 409, message: expect.stringContaining("on its way to Xero") });
        expect(await queuedCents()).toEqual([5_000]);
        expect(await markerOf(`${P}-n50`)).toBeNull();
        expect(await audits()).toEqual([]);
      });

      it("a note queued for this very refund before its void was seen makes no second one beside the officer's", async () => {
        await f.cardPayment();
        await f.cardRefund(5_000);
        await f.enqueue(5_000);
        await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided" });
        await f.answer(`${P}-n50`, NEW_NOTE);
        await f.runQueuedNotes();
        await f.runQueuedNotes();
        expect(madeCents()).toEqual([5_000]);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });
      });
    });

    describe("two voided notes on one payment", () => {
      /** $30 and $50 refunded, both notes voided, the $30 one last; then the $30 refund fails. */
      const thirtyFailed = async () => {
        await f.cardPayment();
        await f.cardRefund(3_000);
        await f.cardRefund(5_000);
        await f.note({ id: `${P}-a50`, cents: 5_000, state: "voided", updatedAt: new Date("2026-06-20T00:00:00.000Z") });
        await f.note({ id: `${P}-b30`, cents: 3_000, state: "voided", updatedAt: new Date("2026-06-21T00:00:00.000Z") });
        await f.failRefund(1);
        expect((await f.asked()).map(({ creditNoteNumber, heldCents }) => [creditNoteNumber, heldCents]).sort()).toEqual([[`CN-${P}-a50`, 2_000], [`CN-${P}-b30`, 3_000]]);
      };

      it("MUTATION: the $30 and $20 they hold are each raised in full, $50 between them, whichever is answered first", async () => {
        await thirtyFailed();
        await f.answer(`${P}-b30`, NEW_NOTE);
        expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-a50`, heldCents: 2_000 })]);
        await f.runQueuedNotes();
        expect(madeCents()).toEqual([3_000]);
        await f.answer(`${P}-a50`, NEW_NOTE);
        await f.runQueuedNotes();
        expect(madeCents()).toEqual([3_000, 2_000]);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });
      });

      it("MUTATION: a hand-made note for the $30 leaves the other note its $20, and a later $40 refund is raised whole", async () => {
        await thirtyFailed();
        await f.answer(`${P}-b30`, { answer: "recorded-in-xero", creditNoteNumber: f.noteMadeInXero(`${P}-byhand`, 3_000) });
        await f.cardRefund(4_000);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 6_000, awaitingOfficerCents: 2_000, cardNoteRaisableCents: 4_000 });
      });

      it("MUTATION: the other note's link held by another writer refuses the answer at once, and nothing is recorded", async () => {
        const { isPostgresLockNotAvailable } = await import("@/lib/prisma-errors");
        await thirtyFailed();
        const { id } = await f.linkOf(`${P}-a50`);
        await f.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "XeroObjectLink" WHERE "id" = ${id} FOR UPDATE`;
          const answered = f.answer(`${P}-b30`, NEW_NOTE).then(() => null, (error: unknown) => error);
          const waited = new Promise((resolve) => setTimeout(() => resolve("waited"), 3_000));
          expect(isPostgresLockNotAvailable(await Promise.race([answered, waited]))).toBe(true);
        }, { timeout: 30_000 });
        expect(await f.noteRows()).toEqual([]);
        expect(await audits()).toEqual([]);
      });

      it("the first holding $0: it cannot be answered, and none needed on the other asks about it instead", async () => {
        await f.cardPayment();
        await f.cardRefund(5_000);
        await f.cardRefund(3_000);
        await f.note({ id: `${P}-b30`, cents: 3_000, state: "voided", updatedAt: new Date("2026-06-20T00:00:00.000Z") });
        await f.note({ id: `${P}-a50`, cents: 5_000, state: "voided", updatedAt: new Date("2026-06-21T00:00:00.000Z") });
        await f.failRefund(1);
        for (const heldCents of [3_000, 1]) {
          await expect(f.answer(`${P}-b30`, NONE_NEEDED, { heldCents })).rejects.toMatchObject({ status: 409, message: expect.stringContaining(NOTHING_TO_ANSWER) });
        }

        await f.answer(`${P}-a50`, NONE_NEEDED);
        expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-b30`, heldCents: 3_000 })]);
        // The one refund that stands is answered by one new note; the first answer, left holding nothing, is done with.
        await f.answer(`${P}-b30`, NEW_NOTE);
        await f.runQueuedNotes();
        expect(madeCents()).toEqual([3_000]);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 0, noneNeededCents: 0 });
      });
    });

    describe("a refund that fails after its answer", () => {
      it("MUTATION: $50 answered none needed, then that refund fails: the next $50 refund is raised, not swallowed", async () => {
        await voidedFifty();
        await f.answer(`${P}-n50`, NONE_NEEDED);
        expect(await f.stripeFailsRefund(1)).toBe("recorded");
        expect(await markerOf(`${P}-n50`)).toMatchObject({ outcome: "spare", amountCents: 0 });

        await f.cardRefund(5_000);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 5_000, noneNeededCents: 0, cardNoteRaisableCents: 5_000 });
        await f.enqueue(5_000);
        await f.runQueuedNotes();
        expect(madeCents()).toEqual([5_000]);
      });

      it("MUTATION: only the part still refunded stays answered: $50 none needed on two refunds, the $30 one fails, and the next $40 is raised whole", async () => {
        await f.cardPayment();
        await f.cardRefund(3_000);
        await f.cardRefund(2_000);
        await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided" });
        await f.answer(`${P}-n50`, NONE_NEEDED);
        await f.stripeFailsRefund(1);
        expect(await markerOf(`${P}-n50`)).toMatchObject({ outcome: "none-needed", amountCents: 2_000 });
        await f.cardRefund(4_000);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 6_000, noneNeededCents: 2_000, cardNoteRaisableCents: 4_000 });
      });

      it("MUTATION: a busy note rolls the failure's whole record back, and Stripe's resend records it", async () => {
        const { isPostgresLockNotAvailable } = await import("@/lib/prisma-errors");
        await voidedFifty();
        await f.answer(`${P}-n50`, NONE_NEEDED);
        const before = await moneyFacts();
        const { id } = await f.linkOf(`${P}-n50`);
        await f.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "XeroObjectLink" WHERE "id" = ${id} FOR UPDATE`;
          const busy = await f.stripeFailsRefund(1).then(() => null, (error: unknown) => error);
          expect(isPostgresLockNotAvailable(busy)).toBe(true);
        }, { timeout: 30_000 });
        expect(await moneyFacts()).toEqual(before);

        await f.stripeFailsRefund(1);
        expect(await moneyFacts()).toMatchObject({ payment: { refundedAmountCents: 0 }, refunds: [{ status: "failed" }] });
        expect(await markerOf(`${P}-n50`)).toMatchObject({ outcome: "spare" });
      });
    });

    describe("a refund that fails after its answer, beside another refund", () => {
      const REASON = (NONE_NEEDED as { reason: string }).reason;
      /** The failed refund is sent again: a new refund, and nothing left owing. */
      const sentAgain = async (cents: number) => {
        await f.prisma.paymentRecoveryOperation.updateMany({ where: { paymentId: f.paymentId }, data: { status: "SUCCEEDED" } });
        await f.cardRefund(cents);
      };

      it("MUTATION: $50 answered none needed and another $50 refund's note still on its way: when the first fails, an officer is asked again, told why, and the second is noted", async () => {
        await voidedFifty();
        // When the app found the note voided, which the row must still say after the answer and the asking again.
        const updatedAt = new Date("2026-06-20T00:00:00.000Z");
        await f.prisma.xeroObjectLink.update({ where: { id: (await f.linkOf(`${P}-n50`)).id }, data: { updatedAt } });
        await f.answer(`${P}-n50`, NONE_NEEDED);
        expect((await f.linkOf(`${P}-n50`)).updatedAt).toEqual(updatedAt);
        await f.cardRefund(5_000);
        await f.enqueue(5_000);
        await f.stripeFailsRefund(1);
        expect(await markerOf(`${P}-n50`)).toBeNull();
        expect((await f.linkOf(`${P}-n50`)).updatedAt).toEqual(updatedAt);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 5_000, awaitingOfficerCents: 5_000, noneNeededCents: 0 });
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000, answeredBefore: { answer: "none-needed", reason: REASON } })]);

        await f.runQueuedNotes();
        expect(madeCents()).toEqual([]);
        await f.answer(`${P}-n50`, NEW_NOTE);
        await f.runQueuedNotes();
        expect(madeCents()).toEqual([5_000]);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });
      });

      it("MUTATION: two voided $50 notes, one answered with a new note and one with none needed: whichever refund fails, an officer decides about the money left", async () => {
        await voidedFifty();
        await f.cardRefund(5_000);
        await f.note({ id: `${P}-other`, cents: 5_000, state: "voided" });
        await f.answer(`${P}-other`, NEW_NOTE);
        await f.answer(`${P}-n50`, NONE_NEEDED);
        await f.stripeFailsRefund(1);
        await f.runQueuedNotes();
        expect(madeCents()).toEqual([]);
        expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-n50`, heldCents: 5_000 })]);
      });

      it.each([
        { says: "a new note", picked: NEW_NOTE, thenAsked: [], notes: [5_000, 5_000] },
        { says: "none needed", picked: NONE_NEEDED, thenAsked: ["other"], notes: [5_000] },
      ])("MUTATION: a refund whose own note was voided later, and nobody has answered, fails: the officer is asked about the note they did answer, and told why; after $says, the refund sent again gets its one note", async ({ picked, thenAsked, notes }) => {
        await voidedFifty();
        await f.answer(`${P}-n50`, NONE_NEEDED);
        await f.cardRefund(5_000);
        await f.note({ id: `${P}-other`, cents: 5_000, state: "voided" });
        await f.stripeFailsRefund(2, { byTheApp: true });
        expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-n50`, heldCents: 5_000, answeredBefore: { answer: "none-needed", reason: REASON } })]);

        await f.answer(`${P}-n50`, picked);
        await f.runQueuedNotes();
        // "None needed" moves the question on to the other voided note, as it does wherever two share one refund.
        expect((await f.asked()).map(({ creditNoteNumber }) => creditNoteNumber)).toEqual(thenAsked.map((id) => `CN-${P}-${id}`));
        for (const id of thenAsked) await f.answer(`${P}-${id}`, NONE_NEEDED);

        await sentAgain(5_000);
        expect(await f.asked()).toEqual([]);
        await f.enqueue(5_000);
        await f.runQueuedNotes();
        expect(madeCents()).toEqual(notes);
      });

      it.each([3_000, 5_000])("MUTATION: a noted refund of %i cents beside one answered none needed fails: while it is owed none needed is refused, and once it is sent again the officer is asked about the whole 5000, never overruled", async (cents) => {
        await f.cardPayment();
        await f.cardRefund(cents);
        await f.note({ id: `${P}-live`, cents });
        await f.cardRefund(5_000);
        await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided" });
        await f.answer(`${P}-n50`, NONE_NEEDED);
        await f.stripeFailsRefund(1, { byTheApp: true });
        const heldCents = 5_000 - cents;
        expect(await f.gap()).toMatchObject({ awaitingOfficerCents: heldCents, noneNeededCents: 0, cardNoteRaisableCents: 0 });
        if (heldCents > 0) {
          await expect(f.answer(`${P}-n50`, NONE_NEEDED)).rejects.toMatchObject({ status: 409, message: expect.stringContaining(REFUND_FAILED) });
          expect(await markerOf(`${P}-n50`)).toBeNull();
        }

        await sentAgain(cents);
        expect(await f.gap()).toMatchObject({ awaitingOfficerCents: 5_000, cardNoteRaisableCents: 0 });
        await f.answer(`${P}-n50`, NONE_NEEDED);
        expect(await f.gap()).toMatchObject({ awaitingOfficerCents: 0, noneNeededCents: 5_000, cardNoteRaisableCents: 0 });
        expect(await f.asked()).toEqual([]);
      });

      it("MUTATION: a failed refund paid another way, its reversal invoice not yet in Xero: none needed is refused, and a new note for the rest is still taken", async () => {
        await f.cardPayment();
        await f.cardRefund(3_000);
        await f.note({ id: `${P}-live`, cents: 3_000 });
        await f.cardRefund(5_000);
        await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided" });
        await f.failRefund(1);
        const reversal = await f.prisma.xeroSyncOperation.create({ data: f.reversalRow(3_000, "PENDING") });
        await expect(f.answer(`${P}-n50`, NONE_NEEDED)).rejects.toMatchObject({ status: 409, message: expect.stringContaining(REFUND_FAILED) });
        expect(await audits()).toEqual([]);
        // The same while Xero refuses it: it can still be retried, and lands then.
        await f.prisma.xeroSyncOperation.update({ where: { id: reversal.id }, data: { status: "FAILED" } });
        await expect(f.answer(`${P}-n50`, NONE_NEEDED)).rejects.toMatchObject({ status: 409, message: expect.stringContaining(REFUND_FAILED) });
        expect(await f.answer(`${P}-n50`, NEW_NOTE)).toMatchObject({ amountCents: 2_000 });
      });

      it("MUTATION: that reversal invoice resolved by hand and said not to have been made never comes, so it does not refuse the answer for good; until that is said, every answer is refused (ALP-1102)", async () => {
        await f.cardPayment();
        await f.cardRefund(3_000);
        await f.note({ id: `${P}-live`, cents: 3_000 });
        await f.cardRefund(5_000);
        await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided" });
        await f.failRefund(1);
        const { id } = await f.prisma.xeroSyncOperation.create({ data: f.reversalRow(3_000, "FAILED") });
        const { claimResolvedInXeroMark } = await import("@/lib/xero-operation-resolve-guards");
        expect(await claimResolvedInXeroMark({ id, resolvedAt: new Date("2026-06-30T00:00:00.000Z"), reason: "Invoiced by hand", resolvedById: f.memberId })).toBe(true);
        for (const picked of [NONE_NEEDED, NEW_NOTE]) await expect(f.answer(`${P}-n50`, picked)).rejects.toMatchObject({ status: 409, message: expect.stringContaining(REVERSAL_NOT_STATED) });
        expect(await audits()).toEqual([]);
        await saidNoneMade(id);
        expect(await f.answer(`${P}-n50`, NONE_NEEDED)).toMatchObject({ amountCents: 2_000 });
      });

      it("MUTATION: said within the hour not to have been made: none needed on the $20 shown of $50 is refused, a new note for it is taken, and none needed on a note holding all it can is too", async () => {
        await f.cardPayment();
        await f.cardRefund(3_000);
        await f.note({ id: `${P}-live`, cents: 3_000 });
        await f.cardRefund(5_000);
        await f.note({ id: `${P}-n50`, cents: 5_000, state: "voided" });
        await f.failRefund(1);
        const { id } = await f.prisma.xeroSyncOperation.create({ data: f.reversalRow(3_000, "FAILED") });
        const { claimResolvedInXeroMark } = await import("@/lib/xero-operation-resolve-guards");
        expect(await claimResolvedInXeroMark({ id, resolvedAt: new Date(), reason: "Never invoiced", resolvedById: f.memberId })).toBe(true);
        await saidNoneMade(id);
        await expect(f.answer(`${P}-n50`, NONE_NEEDED)).rejects.toMatchObject({ status: 409, message: expect.stringContaining(JUST_RESOLVED) });
        expect(await markerOf(`${P}-n50`)).toBeNull();
        expect(await audits()).toEqual([]);

        // Neither of these leaves money out, so neither rests on the resolve.
        expect(await f.answer(`${P}-n50`, NEW_NOTE)).toMatchObject({ amountCents: 2_000 });
        await f.runQueuedNotes();
        await f.cardRefund(4_000);
        await f.note({ id: `${P}-n40`, cents: 4_000, state: "voided" });
        expect(await f.answer(`${P}-n40`, NONE_NEEDED)).toMatchObject({ amountCents: 4_000 });
      });

      it("MUTATION: a $50 note's failed replacement resolved by hand within the hour: a new note for another $30 would cap the $50 one at nothing, so it is refused; the resolve taken back, the officer is asked about the $50", async () => {
        await voidedFifty();
        // A replacement an older release raised: Xero made it, and the row failed before its link was written.
        const { id } = await f.prisma.xeroSyncOperation.create({
          data: {
            direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: f.paymentId, status: "FAILED", queueType: "REFUND_CREDIT_NOTE", xeroObjectId: `${P}-again`,
            requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000, watermarkCents: 5_000 },
          },
        });
        await f.cardRefund(3_000);
        await f.note({ id: `${P}-n30`, cents: 3_000, state: "voided", updatedAt: new Date("2026-07-02T00:00:00.000Z") });
        const { claimResolvedInXeroMark, withdrawResolvedInXeroMark } = await import("@/lib/xero-operation-resolve-guards");
        const resolvedAt = new Date();
        expect(await claimResolvedInXeroMark({ id, resolvedAt, reason: "In Xero", resolvedById: f.memberId })).toBe(true);
        expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-n30`, heldCents: 3_000 })]);
        for (const picked of [NEW_NOTE, { answer: "recorded-in-xero", creditNoteNumber: f.noteMadeInXero(`${P}-byhand`, 3_000) } as const]) {
          await expect(f.answer(`${P}-n30`, picked)).rejects.toMatchObject({ status: 409, message: expect.stringContaining(JUST_RESOLVED) });
        }
        expect(await markerOf(`${P}-n30`)).toBeNull();
        expect(await audits()).toEqual([]);

        await withdrawResolvedInXeroMark(id, resolvedAt);
        await f.answer(`${P}-n30`, NEW_NOTE);
        expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-n50`, heldCents: 5_000 })]);
        expect(await f.gap()).toMatchObject({ awaitingOfficerCents: 5_000 });
      });

      it("MUTATION: two voided $50 notes beside a third $50 refund that failed, its own note live: while it is owed a new note or one already made is refused, and once it is sent again the officer is asked about each $50, never overruled", async () => {
        await f.cardPayment();
        for (let refund = 0; refund < 3; refund += 1) await f.cardRefund(5_000);
        await f.note({ id: `${P}-a50`, cents: 5_000, state: "voided", updatedAt: new Date("2026-06-20T00:00:00.000Z") });
        await f.note({ id: `${P}-b50`, cents: 5_000, state: "voided", updatedAt: new Date("2026-06-21T00:00:00.000Z") });
        await f.note({ id: `${P}-live`, cents: 5_000 });
        await f.stripeFailsRefund(3, { byTheApp: true });
        expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-b50`, heldCents: 5_000 })]);
        for (const picked of [NEW_NOTE, { answer: "recorded-in-xero", creditNoteNumber: f.noteMadeInXero(`${P}-byhand`, 5_000) } as const]) {
          await expect(f.answer(`${P}-b50`, picked)).rejects.toMatchObject({ status: 409, message: expect.stringContaining(REFUND_FAILED) });
        }
        expect(await markerOf(`${P}-b50`)).toBeNull();
        expect(await f.noteRows()).toEqual([]);

        await sentAgain(5_000);
        await f.answer(`${P}-b50`, NEW_NOTE);
        await f.runQueuedNotes();
        expect(madeCents()).toEqual([5_000]);
        expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-a50`, heldCents: 5_000 })]);
        expect(await f.gap()).toMatchObject({ awaitingOfficerCents: 5_000, cardNoteRaisableCents: 0 });
      });

      it.each([
        ["Stripe telling us twice about one failure", () => f.stripeFailsRefund(1, { byTheApp: true })],
        ["the app sending the failed refund again and getting Stripe's first answer back", () => f.appReplaysRefund(1)],
      ])("MUTATION: %s never takes back the answer given since", async (_, again) => {
        await voidedFifty();
        await f.answer(`${P}-n50`, NONE_NEEDED);
        await f.cardRefund(5_000);
        // Made by the app, so its debt is planned: hearing of it again must not count as another failure.
        await f.stripeFailsRefund(1, { byTheApp: true });
        expect(await markerOf(`${P}-n50`)).toBeNull();
        await f.answer(`${P}-n50`, NONE_NEEDED);
        await again();
        expect(await markerOf(`${P}-n50`)).toMatchObject({ outcome: "none-needed", amountCents: 5_000 });
        expect(await f.asked()).toEqual([]);
      });
    });

    it("MUTATION: $50 answered none needed and covered by another note since: a second $50 refund whose note is voided still gets the new note asked for", async () => {
      await voidedFifty();
      await f.answer(`${P}-n50`, NONE_NEEDED);
      await f.note({ id: `${P}-cover`, cents: 5_000 });
      await f.cardRefund(5_000);
      await f.note({ id: `${P}-second`, cents: 5_000, state: "voided" });
      await f.answer(`${P}-second`, NEW_NOTE);
      await f.runQueuedNotes();
      expect(madeCents()).toEqual([5_000]);
      expect(await f.gap()).toMatchObject({ uncoveredCents: 0, noneNeededCents: 0 });
      expect(await markerOf(`${P}-n50`)).toMatchObject({ outcome: "spare" });
    });

    describe("a refund that went back by bank with no close of its own", () => {
      const handBack = async () => {
        await f.cardPayment();
        await f.cardRefund(5_000);
        await f.note({ id: `${P}-bank`, cents: 5_000, state: "voided", metadata: { refundMethod: "internet-banking" } });
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000, paidByBank: true })]);
      };

      it("MUTATION: the new note says bank transfer, as the voided one did", async () => {
        await handBack();
        await f.answer(`${P}-bank`, NEW_NOTE);
        expect((await f.noteRows())[0]!.requestPayload).toMatchObject({ refundAmountCents: 5_000, refundMethod: "internet-banking" });
      });

      it("MUTATION: a note made by hand is still known as a bank refund's if it is voided too", async () => {
        await handBack();
        await f.answer(`${P}-bank`, { answer: "recorded-in-xero", creditNoteNumber: f.noteMadeInXero(`${P}-byhand`, 5_000) });
        await f.inboundVoid(`${P}-byhand`);
        expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-byhand`, paidByBank: true })]);
      });
    });

    describe("a review refund an officer handed back in cash (`INV-PAY-116`)", () => {
      const paidInCash = async () => {
        await f.cardPayment();
        await f.cardRefund(5_000);
        await f.note({ id: `${P}-cash`, cents: 5_000, state: "voided", metadata: { refundMethod: "internet-banking", noteWording: "cash" } });
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000, paidByBank: true, paidInCash: true })]);
      };

      it("MUTATION: the new note says cash, as the voided one did", async () => {
        await paidInCash();
        await f.answer(`${P}-cash`, NEW_NOTE);
        expect((await f.noteRows())[0]!.requestPayload).toMatchObject({ refundAmountCents: 5_000, refundMethod: "internet-banking", noteWording: "cash" });
      });

      it("MUTATION: a note made by hand is still known as a cash refund's if it is voided too", async () => {
        await paidInCash();
        await f.answer(`${P}-cash`, { answer: "recorded-in-xero", creditNoteNumber: f.noteMadeInXero(`${P}-byhand`, 5_000) });
        await f.inboundVoid(`${P}-byhand`);
        expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-byhand`, paidInCash: true })]);
      });
    });

    describe("a bank-paid close on a card payment", () => {
      const closeOnCard = async () => {
        await f.cardPayment();
        await f.cardRefund(3_000);
        await f.note({ id: `${P}-n30`, cents: 3_000 });
        await f.closeWithVoidedNote(5_000);
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000, paidByBank: true })]);
      };

      it("a new note is the close's own, for its $50, and names it", async () => {
        await closeOnCard();
        const before = await moneyFacts();
        await f.answer(`${P}-close`, NEW_NOTE);
        const [, queued] = await f.noteRows();
        expect(queued!.requestPayload).toMatchObject({ refundAmountCents: 5_000, paidAnotherWayTaskId: f.taskId, refundMethod: "internet-banking" });
        await f.runQueuedNotes();
        expect(madeCents()).toEqual([5_000]);
        expect(await moneyFacts()).toEqual(before);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 0, paidAnotherWayUncoveredCents: 0 });
        // Voided too, the close's $50 is asked about again.
        await f.inboundVoid(f.made()[0]!.id);
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000, paidByBank: true })]);
      });

      it("MUTATION: none needed on it stands beside a card refund that failed and is still owed: that refund is no part of what the bank paid", async () => {
        await closeOnCard();
        await f.cardRefund(2_000);
        await f.stripeFailsRefund(2, { byTheApp: true });
        expect(await f.answer(`${P}-close`, NONE_NEEDED)).toMatchObject({ amountCents: 5_000 });
      });

      it("MUTATION: a card refund failing after it takes no answer about the close back", async () => {
        await closeOnCard();
        await f.answer(`${P}-close`, NONE_NEEDED);
        await f.stripeFailsRefund(1, { byTheApp: true });
        expect(await markerOf(`${P}-close`)).toMatchObject({ outcome: "none-needed", amountCents: 5_000 });
      });

      it("MUTATION: an answer about the card's voided note caps nothing on the close's", async () => {
        const { readCardRefundVoidShareCents } = await import("@/lib/bank-refund-void-marker");
        await voidedFifty();
        await f.note({ id: `${P}-other`, cents: 5_000, state: "voided", updatedAt: new Date("2026-06-20T00:00:00.000Z") });
        await f.closeWithVoidedNote(4_000);
        await f.answer(`${P}-n50`, NEW_NOTE);
        // The card's other note is capped at the nothing it held; the close's is not capped at all.
        expect(readCardRefundVoidShareCents((await f.linkOf(`${P}-other`)).metadata)).toBe(0);
        expect(readCardRefundVoidShareCents((await f.linkOf(`${P}-close`)).metadata)).toBeNull();
      });

      it("already made one covers the close, not the card, and is asked about again if it is voided", async () => {
        await closeOnCard();
        await f.answer(`${P}-close`, { answer: "recorded-in-xero", creditNoteNumber: f.noteMadeInXero(`${P}-byhand`, 5_000) });
        expect(await f.gap()).toMatchObject({ uncoveredCents: 0, paidAnotherWayUncoveredCents: 0 });
        await f.cardRefund(2_000);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 2_000, cardNoteRaisableCents: 2_000 });
        await f.inboundVoid(`${P}-byhand`);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 7_000, paidAnotherWayUncoveredCents: 5_000, awaitingOfficerCents: 5_000, cardNoteRaisableCents: 2_000 });
        expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-byhand`, heldCents: 5_000, paidByBank: true })]);
      });
    });

    it("a late capture on a booking Xero was never invoiced for: the new note credits its own invoice, and a later refund of it is raised too", async () => {
      const { CANCELLED_BOOKING_LATE_CAPTURE_REASON } = await import("@/lib/cancellation-settled-money");
      const { KEPT_LATE_CAPTURE_INVOICE_ROLE } = await import("@/lib/late-capture-kept-xero-rules");
      const { noteLateCaptureRefunds } = await import("@/lib/late-capture-refund-credit-note");
      const noteAgain = () => noteLateCaptureRefunds({ paymentId: f.paymentId, paymentIntentId: f.intentId });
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
      await f.prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: f.paymentId, status: "SUCCEEDED", queueType: "REFUND_CREDIT_NOTE", xeroObjectId: `${P}-late`,
          requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000, paymentIntentId: f.intentId, refundMethod: "card" }, correlationKey: `${P}-late`, idempotencyKey: `${P}-late`,
        },
      });
      await f.note({ id: `${P}-late`, cents: 5_000, state: "voided" });

      await f.answer(`${P}-late`, NEW_NOTE);
      expect((await f.noteRows())[1]!.requestPayload).toMatchObject({ refundAmountCents: 5_000, paymentIntentId: f.intentId });
      await f.runQueuedNotes();
      expect(madeCents()).toEqual([5_000]);
      expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });

      await f.cardRefund(2_000);
      expect(await noteAgain()).toBe("queued");
      await f.runQueuedNotes();
      expect(madeCents()).toEqual([5_000, 2_000]);
      expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });
    });

    it("MUTATION: a late capture whose invoice is still on its way to Xero: a hand-made note cannot be checked against it yet, so it is refused, never checked against the payment's own invoice", async () => {
      const { CANCELLED_BOOKING_LATE_CAPTURE_REASON } = await import("@/lib/cancellation-settled-money");
      await f.cardPayment({ transactionReason: CANCELLED_BOOKING_LATE_CAPTURE_REASON });
      await f.prisma.manualRefundTask.create({
        data: {
          id: f.taskId, bookingId: f.bookingId, paymentId: f.paymentId, amountCents: 40_000, raisedAmountCents: 40_000, status: "DISMISSED",
          kind: "DELETED_BOOKING_LATE_CAPTURE", lateCaptureApprovalIntentId: f.intentId, reason: `${P} late capture on a change`,
        },
      });
      await f.prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "Payment", localId: f.paymentId, status: "PENDING", queueType: "SUPPLEMENTARY_INVOICE",
          requestPayload: { queueType: "SUPPLEMENTARY_INVOICE", paymentIntentId: f.intentId }, correlationKey: `${P}-supplementary`, idempotencyKey: `${P}-supplementary`,
        },
      });
      await f.cardRefund(5_000);
      await f.note({ id: `${P}-late`, cents: 5_000, state: "voided", metadata: { paymentIntentId: f.intentId } });
      await expect(f.answer(`${P}-late`, { answer: "recorded-in-xero", creditNoteNumber: f.noteMadeInXero(`${P}-byhand`, 5_000) }))
        .rejects.toMatchObject({ status: 409, message: expect.stringContaining("has not reached Xero yet") });
      expect(await markerOf(`${P}-late`)).toBeNull();
    });

    describe("a note made after the answer, voided too", () => {
      it("the app's new note is asked about again, and a second new note is made", async () => {
        await voidedFifty();
        await f.answer(`${P}-n50`, NEW_NOTE);
        await f.runQueuedNotes();
        await f.inboundVoid(f.made()[0]!.id);
        expect((await f.enqueue(5_000)).queueOperationId).toBeNull();
        expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${f.made()[0]!.id}`, heldCents: 5_000 })]);
        await f.answer(f.made()[0]!.id, NEW_NOTE);
        await f.runQueuedNotes();
        expect(madeCents()).toEqual([5_000, 5_000]);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 0 });
      });

      it("a note made by hand is asked about again, never raised again by itself", async () => {
        await voidedFifty();
        await f.answer(`${P}-n50`, { answer: "recorded-in-xero", creditNoteNumber: f.noteMadeInXero(`${P}-byhand`, 5_000) });
        await f.inboundVoid(`${P}-byhand`);
        expect((await f.enqueue(5_000)).queueOperationId).toBeNull();
        expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-byhand`, heldCents: 5_000 })]);
      });

      it("a new note Xero refuses is raised again as any failed note is, with nobody asked", async () => {
        await voidedFifty();
        await f.answer(`${P}-n50`, NEW_NOTE);
        const [row] = await f.noteRows();
        await f.prisma.xeroSyncOperation.update({ where: { id: row!.id }, data: { status: "FAILED" } });
        expect(await f.asked()).toEqual([]);
        expect(await f.missingNoteRow()).toMatchObject({ cardNoteRaisableCents: 5_000 });
        expect((await f.enqueue(5_000)).queueOperationId).toEqual(expect.any(String));
      });
    });
  },
);
