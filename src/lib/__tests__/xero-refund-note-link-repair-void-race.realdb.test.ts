/**
 * Real-PostgreSQL proof of Sekreton ALP-923 (`INV-ADDPAY-041`, `INV-LOCK-002`):
 * the #2901 Stripe refund-note link repair's `--apply`, raced against an
 * inbound void of the note it would repoint the payment at, never leaves the
 * payment's pointer (`Payment.xeroRefundCreditNoteId`) naming a voided note.
 *
 * The fixture: a refunded Stripe payment whose pointer names N1, a note Xero
 * voided whose link is still active (so the repair deactivates it and must
 * repoint), and a newer live note N2. The void of N2 is the inbound sync's link
 * write (`upsertXeroObjectLink` naming VOIDED), which takes the Payment row,
 * then N2's link row, then releases a pointer that names N2.
 *
 * Case A, the failure the repair had: the void holds the Payment row and waits
 * on N2's link (held by the test). The repair, started then, read N2 as live
 * without the row and wrote it into the pointer once the void had committed, a
 * write the void's release could no longer see. Under the Payment row, taken
 * first, the repair waits for the void, re-plans, and finds no live note.
 * Case B, the other order: the repair holds the row at its link claim and the
 * void waits behind it, then releases the pointer the repair wrote.
 * Case C: the repoint never adopts a per-refund note (#3880).
 *
 * Xero is not called (the repair makes no provider call). Ordinary Vitest runs
 * skip the whole file. It reuses the guarded, disposable loopback PostgreSQL
 * `concurrency-lock-races.realdb.test.ts` provisions, which imports this file
 * so CI reaches it; it owns and cleans its own `race-alp923-` fixtures.
 */
import type { Prisma } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { realElapsedMs } from "@/lib/__tests__/helpers/clock";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { assertSafeRaceDbUrl } from "./support/race-db-url";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const MEMBER_ID = "race-alp923-member";
const LODGE_ID = "race-alp923-lodge";
const BOOKING_ID = "race-alp923-booking";
const PAYMENT_ID = "race-alp923-payment";
const INVOICE_ID = "inv-race-alp923";
const N1 = "cn-race-alp923-voided";
const N2 = "cn-race-alp923-live";
const N3 = "cn-race-alp923-per-refund";
const REFUNDED_CENTS = 10_000;

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let repair: typeof import("@/lib/xero-refund-note-link-repair");

(RUN ? describe : describe.skip)(
  "the #2901 refund-note link repair never points a payment at a note voided while it runs - real PostgreSQL (ALP-923)",
  { timeout: 60_000 },
  () => {
    async function deleteFixtures() {
      await prisma.xeroObjectLink.deleteMany({ where: { localId: PAYMENT_ID } });
      await prisma.payment.deleteMany({ where: { id: PAYMENT_ID } });
    }

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "Refund-note link repair void race");
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      repair = await import("@/lib/xero-refund-note-link-repair");
      await deleteFixtures();
      // Inactive and archived, so while it exists it never joins the active
      // population another suite counts. Upserted, so a killed run starts over.
      const outOfPopulation = { active: false, archivedAt: new Date("2026-06-01T00:00:00.000Z") };
      await prisma.member.upsert({
        where: { id: MEMBER_ID },
        create: {
          id: MEMBER_ID, email: `${MEMBER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Repair", lastName: "Proof",
          role: "ADMIN", ageTier: "ADULT", ...outOfPopulation,
        },
        update: outOfPopulation,
      });
      await prisma.lodge.upsert({ where: { id: LODGE_ID }, create: { id: LODGE_ID, name: "Race ALP-923 Lodge", slug: "race-alp923" }, update: {} });
      await prisma.booking.upsert({
        where: { id: BOOKING_ID },
        create: {
          id: BOOKING_ID, memberId: MEMBER_ID, lodgeId: LODGE_ID, status: "CANCELLED", totalPriceCents: REFUNDED_CENTS, finalPriceCents: REFUNDED_CENTS,
          checkIn: new Date("2026-08-01T00:00:00.000Z"), checkOut: new Date("2026-08-03T00:00:00.000Z"),
        },
        update: {},
      });
    }, 60_000);

    afterAll(async () => {
      if (!prisma) return;
      await deleteFixtures();
      // The booking holds the foreign keys to the lodge and the member, so it goes first.
      await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: MEMBER_ID } });
    }, 60_000);

    beforeEach(async () => {
      await deleteFixtures();
    });

    /**
     * A $100 Stripe refund with no ledger rows (the legacy cash evidence is the
     * mirror), its pointer on N1: Xero voided N1 but its link is still active.
     */
    async function seed(liveNotes: Array<{ id: string; metadata: Prisma.InputJsonObject }>) {
      await prisma.payment.create({
        data: {
          id: PAYMENT_ID, bookingId: BOOKING_ID, amountCents: REFUNDED_CENTS, source: "STRIPE", status: "REFUNDED",
          refundedAmountCents: REFUNDED_CENTS, xeroInvoiceId: INVOICE_ID, xeroRefundCreditNoteId: N1,
        },
      });
      const notes = [{ id: N1, metadata: { status: "VOIDED", amountCents: REFUNDED_CENTS } }, ...liveNotes];
      // Oldest first: the repoint takes the newest eligible note.
      for (const [index, note] of notes.entries()) {
        await prisma.xeroObjectLink.create({
          data: {
            localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: note.id, xeroObjectNumber: note.id.toUpperCase(),
            role: "REFUND_CREDIT_NOTE", active: true, metadata: note.metadata,
            createdAt: new Date(Date.UTC(2026, 5, 1 + index)),
          },
        });
      }
    }

    const linkId = async (noteId: string) =>
      (await prisma.xeroObjectLink.findFirstOrThrow({ where: { localId: PAYMENT_ID, xeroObjectId: noteId }, select: { id: true } })).id;

    /** Backends of this database waiting on a lock: the holder's queue, direct or behind an earlier waiter. */
    async function lockWaiters(): Promise<number> {
      const [{ n }] = await prisma.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*)::bigint AS n FROM pg_stat_activity
        WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
      return Number(n);
    }

    /** Poll until `done()` holds; a schedule that never arrives fails rather than hangs. */
    async function until(done: () => Promise<boolean>, what: string) {
      const startedAt = process.hrtime.bigint();
      while (!(await done())) {
        if (realElapsedMs(startedAt) > 10_000) throw new Error(`Timed out waiting for ${what}.`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }

    /** A writer holding one refund-note link row until `release()`. */
    async function holdLinkRow(id: string) {
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const holding = new Promise<void>((resolve) => (locked = resolve));
      const committed = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "XeroObjectLink" WHERE "id" = ${id} FOR UPDATE`;
        locked();
        await released;
      }, { timeout: 30_000 });
      await Promise.race([holding, committed.then(() => { throw new Error("Link holder ended before locking"); })]);
      return { release, committed };
    }

    /** The inbound sync's link write for N2 reported VOIDED (what `reconcileXeroCreditNote` sends). */
    async function inboundVoidOfN2() {
      const { upsertXeroObjectLink } = await import("@/lib/xero-sync");
      return upsertXeroObjectLink({
        localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: N2, xeroObjectNumber: N2.toUpperCase(),
        role: "REFUND_CREDIT_NOTE", metadata: { status: "VOIDED", total: 100 }, mergeMetadata: true,
      });
    }

    const applyRepair = () => repair.applyStripeRefundNoteLinkRepairs(CLUB_FORMAT_TEST, { paymentIds: [PAYMENT_ID] });

    async function state() {
      const payment = await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { xeroRefundCreditNoteId: true } });
      const liveLinks = await prisma.xeroObjectLink.findMany({ where: { localId: PAYMENT_ID, active: true }, select: { xeroObjectId: true } });
      return { pointer: payment.xeroRefundCreditNoteId, liveNotes: liveLinks.map((link) => link.xeroObjectId).sort() };
    }

    it("a void of the newest live note that holds the Payment row while the repair starts leaves no pointer to it (race)", async () => {
      await seed([{ id: N2, metadata: { status: "AUTHORISED", amountCents: REFUNDED_CENTS } }]);
      const holder = await holdLinkRow(await linkId(N2));
      let voided: Promise<unknown> | undefined;
      let applied: ReturnType<typeof applyRepair> | undefined;
      try {
        // The void takes the Payment row, then queues on N2's link.
        voided = inboundVoidOfN2();
        await until(async () => (await lockWaiters()) === 1, "the void to queue on N2's link");
        // The repair queues behind the void: on its first statement (the row),
        // or, unlocked, at its pointer write after reading N2 as live.
        applied = applyRepair();
        await until(async () => (await lockWaiters()) === 2, "the repair to queue behind the void");
      } finally {
        holder.release();
        // A schedule that timed out still lets both writers finish before the next fixture.
        await Promise.allSettled([holder.committed, voided, applied]);
      }
      await holder.committed;
      await voided;
      await applied;

      expect(await state()).toEqual({ pointer: null, liveNotes: [] });
    });

    it("a repair holding the Payment row at its link claim commits first, and the waiting void then releases the pointer it wrote (race, other order)", async () => {
      await seed([{ id: N2, metadata: { status: "AUTHORISED", amountCents: REFUNDED_CENTS } }]);
      const holder = await holdLinkRow(await linkId(N1));
      let voided: Promise<unknown> | undefined;
      let applied: ReturnType<typeof applyRepair> | undefined;
      try {
        // The repair takes the Payment row, then queues at its claim on N1.
        applied = applyRepair();
        await until(async () => (await lockWaiters()) === 1, "the repair to queue at its claim on N1");
        voided = inboundVoidOfN2();
        await until(async () => (await lockWaiters()) === 2, "the void to queue on the Payment row");
      } finally {
        holder.release();
        // A schedule that timed out still lets both writers finish before the next fixture.
        await Promise.allSettled([holder.committed, voided, applied]);
      }
      await holder.committed;
      await expect(applied).resolves.toMatchObject({ appliedPayments: 1, deactivatedLinks: 1, skippedPayments: [] });
      await voided;

      expect(await state()).toEqual({ pointer: null, liveNotes: [] });
    });

    it("the repoint passes over a newer per-refund note for the newest note that may be the payment's one note (#3880)", async () => {
      await seed([
        { id: N2, metadata: { status: "AUTHORISED", amountCents: REFUNDED_CENTS / 2 } },
        { id: N3, metadata: { status: "AUTHORISED", amountCents: REFUNDED_CENTS / 2, perDelta: true } },
      ]);

      await expect(applyRepair()).resolves.toMatchObject({ appliedPayments: 1, deactivatedLinks: 1, skippedPayments: [] });
      expect(await state()).toEqual({ pointer: N2, liveNotes: [N3, N2].sort() });
    });
  },
);
