/**
 * Real-PostgreSQL proof of #6010 (`INV-ADDPAY-069`): a card refund's Xero
 * credit note voided while another of the payment's notes is queued or running
 * never makes the app raise the voided one again.
 *
 * The payment was refunded $50, noted, then $30, whose note is queued. The
 * REAL outbox runs that note against a fake Xero while the REAL inbound link
 * write voids the $50 note at each point the run can meet it: before it reads
 * anything, between its coverage read and its hold read, and while Xero is
 * making the $30 note. Whatever the order, Xero is never asked for more than
 * the $30, and the $50 is left waiting for an officer. Where the void lands
 * between the two reads the run raises nothing (it errs towards too little)
 * and the nightly list still shows the $30, so it is raised later.
 *
 * And a replacement an older release had already queued for a voided note when
 * this shipped closes CANCELLED as held, making nothing.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions, which
 * imports this file so CI reaches it; it owns and cleans its own `race-6010q-`
 * fixtures. No Stripe or Xero call is made.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { cardRefundVoidRaceFixture, type CardRefundVoidRaceFixture } from "./support/card-refund-void-race-fixture";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const P = "race-6010q";
const NOTED = `${P}-n50`;

let f: CardRefundVoidRaceFixture;

(RUN ? describe : describe.skip)(
  "a card note voided while another is queued or running is never raised again - real PostgreSQL (#6010)",
  () => {
    beforeAll(async () => {
      f = await cardRefundVoidRaceFixture(P, "Card refund void against a queued note");
      await f.create();
    });

    beforeEach(async () => {
      await f.clear();
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    afterAll(async () => {
      await f?.remove();
    });

    /** $50 refunded and noted, then $30 refunded with its note queued. */
    async function thirtyQueuedBesideANotedFifty() {
      await f.cardPayment();
      await f.cardRefund(5_000);
      await f.note({ id: NOTED, cents: 5_000 });
      await f.cardRefund(3_000);
      expect((await f.enqueue(3_000)).queueOperationId).toEqual(expect.any(String));
    }

    const madeCents = () => f.made().map((note) => note.cents);
    const FIFTY_WAITS = { uncoveredCents: 5_000, awaitingOfficerCents: 5_000, cardNoteRaisableCents: 0 };

    it("voided after the $30 note was queued and before it runs: the run makes $30 only", async () => {
      await thirtyQueuedBesideANotedFifty();
      await f.inboundVoid(NOTED);

      await f.runQueuedNotes();
      expect(madeCents()).toEqual([3_000]);
      expect(await f.gap()).toMatchObject(FIFTY_WAITS);
    });

    it("MUTATION: voided between the run's coverage read and its hold read: nothing is made, and the $30 is still listed and raised next", async () => {
      await thirtyQueuedBesideANotedFifty();
      const holdModule = await import("@/lib/card-refund-void-hold");
      const realRead = holdModule.readUnheldCardRefundGap;
      const spy = vi.spyOn(holdModule, "readUnheldCardRefundGap").mockImplementationOnce(async (...args) => {
        await f.inboundVoid(NOTED);
        return realRead(...args);
      });

      await f.runQueuedNotes();
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockRestore();
      expect(madeCents()).toEqual([]);
      // The cover it was sized from has moved, so the run is left to be retried rather than sized from it.
      expect((await f.noteRows()).map((row) => row.status)).toEqual(["FAILED"]);

      expect(await f.missingNoteRow()).toMatchObject({ cardNoteRaisableCents: 3_000 });
      await f.enqueue(3_000);
      await f.runQueuedNotes();
      expect(madeCents()).toEqual([3_000]);
      expect(await f.gap()).toMatchObject(FIFTY_WAITS);
      expect(await f.missingNoteRow()).toBeNull();
    });

    it("voided while Xero is making the $30 note: the $30 stands and the $50 waits for an officer", async () => {
      await thirtyQueuedBesideANotedFifty();

      await f.runQueuedNotes(() => f.inboundVoid(NOTED));
      expect(madeCents()).toEqual([3_000]);
      expect(await f.gap()).toMatchObject(FIFTY_WAITS);
      expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${NOTED}`, heldCents: 5_000 })]);
    });

    it("MUTATION: a replacement an older release had queued for the voided note closes as held, makes nothing, and leaves the refund on the officer's list", async () => {
      await f.cardPayment();
      await f.cardRefund(5_000);
      // The older release's nightly job queued it before the hold existed: enqueued here with no void on record.
      expect((await f.enqueue(5_000)).queueOperationId).toEqual(expect.any(String));
      await f.note({ id: NOTED, cents: 5_000, state: "voided" });

      await f.runQueuedNotes();
      expect(madeCents()).toEqual([]);
      const { SKIPPED_AWAITING_OFFICER_KEY } = await import("@/lib/card-refund-void-hold");
      expect(await f.noteRows()).toEqual([expect.objectContaining({ status: "CANCELLED", xeroObjectId: null, responsePayload: expect.objectContaining({ [SKIPPED_AWAITING_OFFICER_KEY]: true }) })]);
      expect(await f.gap()).toMatchObject(FIFTY_WAITS);
      expect(await f.asked()).toHaveLength(1);
    });

    it("the $30 note itself voided once made: both refunds then wait, and nothing raises either", async () => {
      await thirtyQueuedBesideANotedFifty();
      await f.runQueuedNotes();
      await f.inboundVoid(NOTED);
      await f.inboundVoid(f.made()[0]!.id);

      expect(await f.gap()).toMatchObject({ uncoveredCents: 8_000, awaitingOfficerCents: 8_000, cardNoteRaisableCents: 0 });
      expect(await f.asked()).toHaveLength(2);
      expect((await f.enqueue(8_000)).queueOperationId).toBeNull();
      expect(await f.missingNoteRow()).toBeNull();
    });
  },
);
