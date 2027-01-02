/**
 * #4516 review F1 against real PostgreSQL: an approved refund appeal racing a member merge of the booking's owner,
 * in both orders. The appeal is the real route (`PUT /api/admin/refund-requests/[id]`) under the harness's session
 * double; the merge is the real `executeMemberMerge`. The appeal's R05 reads the owner under the booking row, so
 * its transaction takes that row right after `lock(1)`, before the Payment row and the request's claim. Taken after
 * the claim instead, the merge (owner move, then the request's member) held the booking row the appeal waited on
 * while waiting on the request the appeal held: PostgreSQL broke the cycle by aborting one of them.
 *
 * The choreography is shared with the member-merge race suites (`support/member-merge-race.ts`): every wait is
 * matched to the backend it waits on (`pg_blocking_pids`), never counted across the database (#4861).
 *
 * #5191: each door that withdraws a refund debt whole (a kept late capture, a dismissed part to check, an appeal's bank
 * refund the member declined, #5740; an appeal's `release_claim` was one until ALP-921 retired it, #5877) racing
 * the same merge in both orders. The door reads the owner under the booking row, so whichever
 * commits second sees the first: merge first, the reversal lands on the duplicate and moves to the survivor by one
 * `merge-residue` transfer; door first, the merge's snapshot nets the reversal and nothing moves. The survivor ends
 * on the same balance either way, and the census reports no merged debtor.
 *
 * Ordinary Vitest runs skip the file; CI's real-PostgreSQL job runs it against the guarded loopback race database.
 */
import { NextRequest } from "next/server";
import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { cleanHistories, createHistoryBooking, historyNames, seedHistoryFixtures, settleHistoryByCard } from "./support/booking-ledger-history";
import { memberMoneyEventKeys } from "@/lib/member-money";
import { memberMoneyTestContext } from "./support/member-money-fixtures";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { arrivingWhilePaused, clearPauses, createRaceMember, expectFulfilled, previewMerge, writerArrivingWhileMergeIsParked } from "./support/member-merge-race";
import { raceSession } from "./support/race-session-double";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";
import { randomTestTag } from "./support/random-test-tag";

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

/** The route opens its transaction with no options: give it a budget the race, not the runner, decides (#4844 review F5). */
vi.mock("@/lib/prisma", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/prisma");
  const { withRaceTransactionBudget } = await import("./support/race-lock-waits");
  return { ...real, prisma: withRaceTransactionBudget(real.prisma) };
});

/** A pause inside the appeal's transaction, just before its R05 (slot "beforeAppealR05"): a pass-through unless a case arms it. */
vi.mock("@/lib/member-money/doors", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/member-money/doors");
  const { pauseIn } = await import("./support/member-merge-race");
  return {
    ...real,
    postRefundObligation: async (...args: Parameters<typeof real.postRefundObligation>) => {
      if (args[2].scope === "refund-request") await pauseIn("beforeAppealR05", args[0]);
      return real.postRefundObligation(...args);
    },
    // #5191: the dismissal's withdrawal, after the completion has taken lock(1), the booking row and its claim.
    withdrawRefundObligation: async (...args: Parameters<typeof real.withdrawRefundObligation>) => {
      await pauseIn(`beforeWithdraw:${args[2].bookingId}`, args[0]);
      return real.withdrawRefundObligation(...args);
    },
  };
});

/**
 * #5438: pauses for the repair races, pass-throughs unless a case arms them. "closePost:<booking>" sits after a family's
 * close has read every member's net under the caller's locks and before it posts; "repairLocked:<booking>" after the repair
 * holds `lock(1)` and the booking row (it is the only caller of the exported `lockedRefundBooking`).
 */
/** Bookings whose close the journal is made to refuse (the repair run carries on past one). */
const closeRefusals = vi.hoisted(() => new Set<string>());
/** Bookings whose close meets a fault that is not a refusal, as a timeout would (the repair run stops there). */
const closeFaults = vi.hoisted(() => new Set<string>());
vi.mock("@/lib/member-money/internal/post", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/member-money/internal/post");
  const { pauseIn } = await import("./support/member-merge-race");
  const { MemberMoneyPlanError } = await import("@/lib/member-money/internal/plan");
  return {
    ...real,
    postMemberMoneyEvent: async (...args: Parameters<typeof real.postMemberMoneyEvent>) => {
      if (String(args[2].eventKey).startsWith("refund-successor-close|")) {
        if (closeRefusals.has(args[2].source.id)) throw new MemberMoneyPlanError([`close of ${args[2].source.id} refused (test)`]);
        if (closeFaults.has(args[2].source.id)) throw new Error(`close of ${args[2].source.id} timed out (test)`);
        await pauseIn(`closePost:${args[2].source.id}`, args[0]);
      }
      return real.postMemberMoneyEvent(...args);
    },
  };
});
vi.mock("@/lib/member-money/internal/refund-obligations", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/member-money/internal/refund-obligations");
  const { pauseIn } = await import("./support/member-merge-race");
  return {
    ...real,
    lockedRefundBooking: async (...args: Parameters<typeof real.lockedRefundBooking>) => {
      const booking = await real.lockedRefundBooking(...args);
      await pauseIn(`repairLocked:${args[1]}`, args[0]);
      return booking;
    },
  };
});

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const PREFIX = "race-4516-appeal-merge-";
const names = historyNames(PREFIX);
const ADMIN = `${PREFIX}admin`;
const PRICE = 20_000;
let prisma: PrismaClient;

/**
 * A merge pair's member ids, fresh each run. A merge's journal event is keyed by its members, not a booking, so it
 * outlives the booking cleanup; fixed ids would meet the last run's merge on the same database and replay it.
 */
const MERGE_MEMBERS = `${PREFIX}${randomTestTag()}-`;
async function mergePairFor(tag: string) {
  const loser = `${MERGE_MEMBERS}loser-${tag}`;
  const master = `${MERGE_MEMBERS}master-${tag}`;
  await createRaceMember(prisma, loser);
  await createRaceMember(prisma, master);
  return { loser, master };
}

/** A card booking the duplicate member owns, settled on the ledger and in the journal, with a PENDING appeal. */
async function appealOnDuplicatesBooking(tag: string) {
  const { loser, master } = await mergePairFor(tag);
  const id = `${PREFIX}b-${tag}`;
  await createHistoryBooking(prisma, { ...names, memberId: loser }, id, { payment: { amountCents: PRICE, source: "STRIPE", intent: `pi_${id}` } });
  await settleHistoryByCard(id, PRICE);
  const requestId = `${id}-appeal`;
  await prisma.refundRequest.create({ data: { id: requestId, bookingId: id, memberId: loser, reason: "race 4516 appeal", requestedAmountCents: 1_000 } });
  return { id, loser, master, requestId };
}

/** The officer approves it through the real route; resolves to the response status, or rejects as the route did. */
async function approve(requestId: string): Promise<number> {
  const email = await import("@/lib/email");
  const spy = vi.spyOn(email, "sendEmail").mockResolvedValue(undefined as never);
  raceSession.current = { user: { id: ADMIN, role: "ADMIN" } };
  try {
    const { PUT } = await import("@/app/api/admin/refund-requests/[id]/route");
    const response = await PUT(new NextRequest(`http://localhost/api/admin/refund-requests/${requestId}`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "APPROVED", approvedAmountCents: 1_000, notifyMember: false }),
    }), { params: Promise.resolve({ id: requestId }) });
    return response.status;
  } finally {
    raceSession.current = null;
    spy.mockRestore();
  }
}

async function appealDebtor(requestId: string) {
  const obligation = await prisma.memberMoneyObligation.findUnique({ where: { obligationKey: `refund-obligation|refund-request|${requestId}` }, select: { memberId: true } });
  return obligation?.memberId ?? null;
}

async function conservationHolds(bookingId: string) {
  const { readMemberMoneyApplicationState } = await import("@/lib/member-money/internal/application-read");
  const { memberMoneyConservationProblems } = await import("@/lib/member-money/internal/application-state");
  const state = await prisma.$transaction((tx) => readMemberMoneyApplicationState(tx, bookingId));
  expect(memberMoneyConservationProblems(state)).toEqual([]);
}

(RUN ? describe : describe.skip)("an approved appeal racing a member merge of its booking's owner (#4516 review F1)", { timeout: 180_000 }, () => {
  beforeAll(async () => {
    const url = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
    assertSafeRaceDbUrl(url, "M4c appeal merge race");
    process.env.DATABASE_URL = url;
    ({ prisma } = await import("@/lib/prisma"));
    await cleanup();
    await seedHistoryFixtures(prisma, PREFIX);
    await createRaceMember(prisma, ADMIN, { role: "ADMIN", canLogin: true, accessRoles: { create: { role: "ADMIN" } } });
    resetStripeRaceHooks();
    stripeRaceHooks.refund = async (args) => ({ id: `re_${args.idempotencyKey}`.slice(0, 200), object: "refund", amount: args.amountCents, currency: "nzd",
      status: "succeeded", created: 1_782_864_000, payment_intent: args.paymentIntentId, charge: `ch_${args.paymentIntentId}`, metadata: args.metadata ?? {}, reason: args.reason });
  }, 120_000);

  afterAll(async () => {
    resetStripeRaceHooks();
    clearPauses();
    if (prisma) await cleanup();
  }, 120_000);

  async function cleanup() {
    await cleanHistories(prisma, PREFIX);
    const members = { startsWith: PREFIX };
    await prisma.auditLog.deleteMany({ where: { OR: [{ memberId: members }, { actorMemberId: members }, { targetId: members }] } });
    await prisma.memberAccessRole.deleteMany({ where: { memberId: members } });
    await prisma.member.deleteMany({ where: { id: members } });
  }

  describe("a refund debt withdrawn whole racing the merge (#5191)", () => {
    const context = memberMoneyTestContext();
    const receivable = async (bookingId: string, memberId: string) => (await prisma.memberMoneyLine.findMany({
      where: { bookingId, account: "MEMBER_RECEIVABLE", debtorKind: "MEMBER", memberId }, select: { side: true, amountCents: true } }))
      .reduce((sum, l) => sum + (l.side === "DEBIT" ? l.amountCents : -l.amountCents), 0);
    const residues = (bookingId: string) => prisma.memberMoneyEvent.count({ where: { eventKey: { startsWith: "merge-residue:" }, sourceIdentity: bookingId } });
    async function mergedDebtorFindings(bookingId: string) {
      const { readBookingReceiptCensus } = await import("@/lib/member-money");
      return (await prisma.$transaction((tx) => readBookingReceiptCensus(tx, `${bookingId}-payment`))).filter((f) => f.kind === "MERGED_DEBTOR_BALANCE");
    }
    /** lock(1), then the booking row: the order every one of these doors opens with. A case may pause it there. */
    async function openDoor(tx: Prisma.TransactionClient, bookingId: string) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      const { lockBookingRowForOwnerRead } = await import("@/lib/booking-row-lock");
      await lockBookingRowForOwnerRead(tx, bookingId);
      const { pauseIn } = await import("./support/member-merge-race");
      await pauseIn(`door:${bookingId}`, tx);
    }

    interface Door {
      /** What the door's reversal takes off the owner's receivable. */
      cents: number;
      /** The door's own transaction, or its real entry. Resolves truthy when it withdrew. */
      run: () => Promise<unknown>;
      /** Where a door-first case pauses it, holding the booking row. */
      slot: string;
      /** Replays the door's journal step; never a second residue move. */
      replay: () => Promise<unknown>;
    }

    /** A card booking the duplicate owns, settled; a PENDING request of the duplicate's parks a merge right after its owner move. */
    async function settled(tag: string) {
      const { loser, master } = await mergePairFor(tag);
      const id = `${PREFIX}b-${tag}`;
      await createHistoryBooking(prisma, { ...names, memberId: loser }, id, { payment: { amountCents: PRICE, source: "STRIPE", intent: `pi_${id}` } });
      await settleHistoryByCard(id, PRICE);
      const requestId = `${id}-request`;
      await prisma.refundRequest.create({ data: { id: requestId, bookingId: id, memberId: loser, reason: "race 5191", requestedAmountCents: 500 } });
      return { id, loser, master, requestId };
    }

    /** A kept late capture, as `prepareLateCaptureDecision` runs it: lock(1), the booking row, then the keep (which takes the Payment row). */
    async function keep(id: string): Promise<Door> {
      const { syncBookingLedgerSettlements } = await import("@/lib/booking-ledger-settlement-sync");
      const { closeKeptCaptureReturn, postBookingReceipts, reserveCardRefundSlice } = await import("@/lib/member-money/doors");
      const { recordStripeRefundsAgainstTransaction } = await import("@/lib/payment-transactions");
      const { buildLateCaptureRefundStripeKeyPrefix, refundSliceStripeIdempotencyKey } = await import("@/lib/payment-recovery-keys");
      const intent = `${id}-late`;
      const late = await prisma.paymentTransaction.create({ data: { paymentId: `${id}-payment`, source: "STRIPE", kind: "ADDITIONAL", status: "SUCCEEDED", amountCents: 3_000, stripePaymentIntentId: intent } });
      await prisma.$transaction((tx) => syncBookingLedgerSettlements({ paymentId: `${id}-payment`, store: tx }));
      await prisma.$transaction((tx) => postBookingReceipts(tx, context, { paymentId: `${id}-payment`, decision: { paymentIntentId: intent, collect: false } }));
      const prefix = buildLateCaptureRefundStripeKeyPrefix(id, intent);
      const key = refundSliceStripeIdempotencyKey(prefix, { paymentTransactionId: late.id, amountCents: 3_000 });
      await prisma.$transaction((tx) => reserveCardRefundSlice(tx, context, { paymentId: `${id}-payment`, obligation: { scope: "capture-return", id: intent, ensureFaceCents: 3_000 },
        attemptKey: key, senderKeyPrefix: prefix, paymentTransactionId: late.id, amountCents: 3_000, planAttemptKeys: [key] }));
      await recordStripeRefundsAgainstTransaction({ paymentId: `${id}-payment`, paymentTransactionId: late.id, journal: context, attemptKeys: new Map([[`re_${id}`, key]]),
        refunds: [{ id: `re_${id}`, amount: 3_000, currency: "nzd", status: "failed", created: 1_782_864_000, payment_intent: intent, metadata: { refundSliceKey: key } }] });
      const step = (tx: Prisma.TransactionClient) => closeKeptCaptureReturn(tx, context, { bookingId: id, paymentIntentId: intent, actorMemberId: ADMIN });
      return { cents: 3_000, slot: `door:${id}`, run: () => prisma.$transaction(async (tx) => { await openDoor(tx, id); return step(tx); }),
        replay: () => prisma.$transaction(async (tx) => { await openDoor(tx, id); return step(tx); }) };
    }

    /** A card shortfall's part to check, dismissed through the real `resolveManualRefundTask`. */
    async function dismiss(id: string): Promise<Door> {
      const { raiseCancelCardShortfallHandBack } = await import("@/lib/cancel-card-refund-shortfall");
      const { CLUB_FORMAT_TEST } = await import("./support/club-format-fixture");
      const shortfall = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        await tx.booking.update({ where: { id }, data: { status: "CANCELLED" } });
        return raiseCancelCardShortfallHandBack(tx, { bookingId: id, paymentId: `${id}-payment`, refundAmountCents: PRICE, plannedCardRefundCents: 0, format: CLUB_FORMAT_TEST, journal: context, actorMemberId: ADMIN });
      });
      const check = shortfall!.check!;
      const resolution = await import("@/lib/manual-refund-task-resolution");
      const { withdrawRefundObligation } = await import("@/lib/member-money/doors");
      return { cents: check.cents, slot: `beforeWithdraw:${id}`,
        run: () => resolution.resolveManualRefundTask({ taskId: check.taskId, resolution: "dismissed", note: "Member has it", actingMemberId: ADMIN, recordedNightPrices: null }, CLUB_FORMAT_TEST),
        replay: () => prisma.$transaction(async (tx) => {
          await openDoor(tx, id);
          return withdrawRefundObligation(tx, context, { bookingId: id, scope: "hand-back", id: check.taskId, actorMemberId: ADMIN, reason: "replay", senderKeyPrefix: `hand-back-dismiss:${check.taskId}`,
            part: { eventKey: memberMoneyEventKeys.handBackRestWithdrawn(check.taskId), amountCents: "open", debtorRead: "booking-row" } });
        }) };
    }

    /** #5740: an approved appeal's bank part, raised as the route raises it, that the member declined: its goodwill reverses with its debt. */
    async function declineAppeal(id: string, requestId: string): Promise<Door> {
      const { raiseRefundRequestHandBack } = await import("@/lib/edit-refund-hand-back");
      const { refundRequestHandBackOccurrenceKey } = await import("@/lib/manual-refund-task-settlement-rules");
      const { CLUB_FORMAT_TEST } = await import("./support/club-format-fixture");
      const APPEAL_CENTS = 8_000;
      const task = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        await tx.booking.update({ where: { id }, data: { status: "CANCELLED" } });
        await tx.refundRequest.update({ where: { id: requestId }, data: { status: "APPROVED", approvedAmountCents: APPEAL_CENTS, reviewedAt: new Date() } });
        const booking = await tx.booking.findUniqueOrThrow({ where: { id }, include: { payment: true } });
        await raiseRefundRequestHandBack(tx, { bookingId: id, paymentId: `${id}-payment`, refundRequestId: requestId, amountCents: APPEAL_CENTS, booking, journal: context, actorMemberId: ADMIN });
        return tx.manualRefundTask.findUniqueOrThrow({ where: { occurrenceKey: refundRequestHandBackOccurrenceKey(requestId) }, select: { id: true } });
      });
      const { dismissHandBackWithReason } = await import("@/lib/manual-refund-task-dismiss-reason");
      const { withdrawRefundObligation } = await import("@/lib/member-money/doors");
      // Goodwill's side of the receivable and the debt's cancel out, so the withdrawal leaves nothing there for a merge to move.
      return { cents: 0, slot: `beforeWithdraw:${id}`,
        run: () => dismissHandBackWithReason({ taskId: task.id, reason: "club-keeps", note: "Member rang to say no", handedBackInCash: null, actingMemberId: ADMIN }, CLUB_FORMAT_TEST),
        replay: () => prisma.$transaction(async (tx) => {
          await openDoor(tx, id);
          return withdrawRefundObligation(tx, context, { bookingId: id, scope: "hand-back", id: task.id, actorMemberId: ADMIN, reason: "replay", senderKeyPrefix: `hand-back-dismiss:${task.id}` });
        }) };
    }

    /** Every debt the door withdraws is reversed: the R05s of its booking carry a reversal each. */
    async function withdrew(bookingId: string) {
      const r05s = await prisma.memberMoneyEvent.findMany({ where: { sourceIdentity: bookingId, eventKey: { startsWith: "refund-obligation|" } }, select: { journal: { select: { reversedBy: { select: { id: true } } } } } });
      return r05s.length > 0 && r05s.every((e) => e.journal?.reversedBy != null);
    }

    const doors = {
      "the keep": async (f: Awaited<ReturnType<typeof settled>>) => keep(f.id),
      "a part to check's dismissal": async (f: Awaited<ReturnType<typeof settled>>) => dismiss(f.id),
      "an appeal's refund declined (#5740)": async (f: Awaited<ReturnType<typeof settled>>) => declineAppeal(f.id, f.requestId),
    } as const;

    for (const [name, make] of Object.entries(doors)) {
      const tag = name.replace(/[^a-z]+/gi, "-").toLowerCase();

      it(`${name}, merge first: the reversal follows the owner to the survivor, by one residue move when it leaves a receivable on the duplicate`, async () => {
        const fixture = await settled(`5191-merge-first-${tag}`);
        const door = await make(fixture);
        const before = await receivable(fixture.id, fixture.loser);
        const execute = await previewMerge(fixture.master, fixture.loser, ADMIN);
        // Parked on the request's row, the merge holds the booking row from its owner move; the door queues behind it.
        const { merged, written } = await writerArrivingWhileMergeIsParked(
          prisma, (tx) => tx.$executeRaw`SELECT 1 FROM "RefundRequest" WHERE "id" = ${fixture.requestId} FOR UPDATE`, execute, door.run,
        );
        expectFulfilled(merged);
        expectFulfilled(written);
        expect(await withdrew(fixture.id)).toBe(true);
        expect(await receivable(fixture.id, fixture.loser)).toBe(0);
        expect(await receivable(fixture.id, fixture.master)).toBe(before - door.cents);
        // MUTATION: on a door whose reversal leaves a receivable (`cents` above 0), reading the owner plainly before the booking
        // row, or deleting the residue move, leaves it here. A declined appeal's two receivable legs cancel, so it has none to move.
        expect(await residues(fixture.id)).toBe(door.cents === 0 ? 0 : 1);
        await door.replay();
        expect(await residues(fixture.id)).toBe(door.cents === 0 ? 0 : 1);
        expect(await mergedDebtorFindings(fixture.id)).toEqual([]);
        await conservationHolds(fixture.id);
      });

      it(`${name}, door first: the merge waits on the booking row and its snapshot nets the reversal, so nothing moves`, async () => {
        const fixture = await settled(`5191-door-first-${tag}`);
        const door = await make(fixture);
        const before = await receivable(fixture.id, fixture.loser);
        const { held, arrived } = await arrivingWhilePaused(prisma, door.slot, door.run, async () => (await previewMerge(fixture.master, fixture.loser, ADMIN))());
        expectFulfilled(held);
        expectFulfilled(arrived);
        expect(await withdrew(fixture.id)).toBe(true);
        expect(await receivable(fixture.id, fixture.loser)).toBe(0);
        expect(await receivable(fixture.id, fixture.master)).toBe(before - door.cents);
        expect(await residues(fixture.id)).toBe(0);
        expect(await mergedDebtorFindings(fixture.id)).toEqual([]);
        await conservationHolds(fixture.id);
      });
    }
  });

  /**
   * #5438 (owner decision, 27 Nov 2026, comment 7201132011): after a merge everything belongs to the survivor. A refund
   * debt raised on the duplicate, a merge, then a reservation step that posts D4's successor on the survivor (and skips,
   * `merged-debtor`, because the receipt stayed on the duplicate): a whole withdrawal after that reverses the root R05
   * on the duplicate. Without closing the family on the survivor, the duplicate is left owing −X refund-payable
   * and the survivor +X for a debt nobody owes any more.
   */
  describe("a whole withdrawal after a merge and a D4 successor (#5438)", () => {
    const context = memberMoneyTestContext();
    const LATE = 3_000;

    /** Each REFUND obligation of the booking, by key, with its net refund-payable (credits less debits) and debtor. */
    async function refundPayableNets(bookingId: string) {
      const obligations = await prisma.memberMoneyObligation.findMany({ where: { kind: "REFUND", lines: { some: { bookingId } } },
        select: { obligationKey: true, memberId: true, lines: { where: { account: "REFUND_PAYABLE" }, select: { side: true, amountCents: true } } } });
      return new Map(obligations.map((o) => [o.obligationKey, {
        memberId: o.memberId, cents: o.lines.reduce((n, l) => n + (l.side === "CREDIT" ? l.amountCents : -l.amountCents), 0) }]));
    }
    async function memberRefundPayable(bookingId: string, memberId: string) {
      return [...(await refundPayableNets(bookingId)).values()].filter((o) => o.memberId === memberId).reduce((n, o) => n + o.cents, 0);
    }
    async function expectEveryFamilyMemberAtZero(bookingId: string) {
      const nets = await refundPayableNets(bookingId);
      expect(nets.size).toBeGreaterThan(1);
      expect([...nets].filter(([, o]) => o.cents !== 0)).toEqual([]);
    }
    async function merge(master: string, loser: string) {
      await (await previewMerge(master, loser, ADMIN))();
    }
    const closes = (bookingId: string) => prisma.memberMoneyEvent.count({ where: { eventKey: { startsWith: "refund-successor-close|" }, sourceIdentity: bookingId } });
    /** The close again, as the repair would call it, under the R05's own reversal. */
    async function closeAgain(bookingId: string, r05Key: string) {
      const { closeWithdrawnRefundFamily } = await import("@/lib/member-money/internal/refund-family");
      const r05 = await prisma.memberMoneyEvent.findUniqueOrThrow({ where: { eventKey: r05Key }, select: { journal: { select: { id: true } } } });
      const { lodgeId } = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { lodgeId: true } });
      return prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        return closeWithdrawnRefundFamily(tx, context, { bookingId, lodgeId }, r05Key, memberMoneyEventKeys.reversal(r05.journal!.id),
          { origin: "OFFICER", reason: "the repair's close again" });
      });
    }

    /**
     * A card booking the duplicate owns, settled, with a late capture whose receipt posted on the duplicate and whose
     * capture-return R05 is raised on the duplicate before any merge.
     */
    async function lateCaptureOnDuplicate(tag: string) {
      const { loser, master } = await mergePairFor(tag);
      const id = `${PREFIX}b-${tag}`;
      await createHistoryBooking(prisma, { ...names, memberId: loser }, id, { payment: { amountCents: PRICE, source: "STRIPE", intent: `pi_${id}` } });
      await settleHistoryByCard(id, PRICE);
      const { syncBookingLedgerSettlements } = await import("@/lib/booking-ledger-settlement-sync");
      const { postBookingReceipts, postRefundObligation } = await import("@/lib/member-money/doors");
      const intent = `${id}-late`;
      const late = await prisma.paymentTransaction.create({ data: { paymentId: `${id}-payment`, source: "STRIPE", kind: "ADDITIONAL", status: "SUCCEEDED", amountCents: LATE, stripePaymentIntentId: intent } });
      await prisma.$transaction((tx) => syncBookingLedgerSettlements({ paymentId: `${id}-payment`, store: tx }));
      await prisma.$transaction((tx) => postBookingReceipts(tx, context, { paymentId: `${id}-payment`, decision: { paymentIntentId: intent, collect: false } }));
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        await postRefundObligation(tx, context, { bookingId: id, scope: "capture-return", id: intent, amountCents: LATE, origin: "APP", debtorRead: "booking-row" });
      });
      return { id, loser, master, intent, lateId: late.id };
    }

    /** The automatic refund's reservation step: D4 posts the successor on the owner, then skips (the receipt stayed behind). */
    async function reservationStep(f: { id: string; intent: string; lateId: string }) {
      const { reserveCardRefundSlice } = await import("@/lib/member-money/doors");
      const { buildLateCaptureRefundStripeKeyPrefix, refundSliceStripeIdempotencyKey } = await import("@/lib/payment-recovery-keys");
      const prefix = buildLateCaptureRefundStripeKeyPrefix(f.id, f.intent);
      const key = refundSliceStripeIdempotencyKey(prefix, { paymentTransactionId: f.lateId, amountCents: LATE });
      const outcome = await prisma.$transaction((tx) => reserveCardRefundSlice(tx, context, { paymentId: `${f.id}-payment`,
        obligation: { scope: "capture-return", id: f.intent, ensureFaceCents: LATE },
        attemptKey: key, senderKeyPrefix: prefix, paymentTransactionId: f.lateId, amountCents: LATE, planAttemptKeys: [key] }));
      expect(outcome).toEqual({ outcome: "skipped", reason: "merged-debtor" });
      return key;
    }

    /** Stripe refuses the slice it was sent anyway; no reservation answers it. */
    async function refusal(f: { id: string; intent: string; lateId: string }, key: string, tag: string) {
      const { recordStripeRefundsAgainstTransaction } = await import("@/lib/payment-transactions");
      await recordStripeRefundsAgainstTransaction({ paymentId: `${f.id}-payment`, paymentTransactionId: f.lateId, journal: context, attemptKeys: new Map([[`re_${f.id}-${tag}`, key]]),
        refunds: [{ id: `re_${f.id}-${tag}`, amount: LATE, currency: "nzd", status: "failed", created: 1_782_864_000, payment_intent: f.intent, metadata: { refundSliceKey: key } }] });
    }

    /** The keep, as `prepareLateCaptureDecision` runs it: lock(1), the booking row, then the keep. */
    function keepNow(f: { id: string; intent: string }) {
      return prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        const { lockBookingRowForOwnerRead } = await import("@/lib/booking-row-lock");
        await lockBookingRowForOwnerRead(tx, f.id);
        const { closeKeptCaptureReturn } = await import("@/lib/member-money/doors");
        return closeKeptCaptureReturn(tx, context, { bookingId: f.id, paymentIntentId: f.intent, actorMemberId: ADMIN });
      });
    }

    it("the keep: R05 on the duplicate, merge, successor on the survivor, refusal, keep: every family member nets 0", async () => {
      const f = await lateCaptureOnDuplicate("5438-keep");
      await merge(f.master, f.loser);
      const key = await reservationStep(f);
      // The successor is posted on the survivor: the family's tip is the survivor's.
      expect(await memberRefundPayable(f.id, f.master)).toBe(LATE);
      await refusal(f, key, "refused");
      expect(await keepNow(f)).toBe(true);
      await expectEveryFamilyMemberAtZero(f.id);
      expect(await memberRefundPayable(f.id, f.loser)).toBe(0);
      expect(await memberRefundPayable(f.id, f.master)).toBe(0);
      expect(await closes(f.id)).toBe(1);
      // A door's close is the app's own, told apart from the owner's repair by its origin and reason.
      expect(await prisma.memberMoneyEvent.findFirstOrThrow({ where: { eventKey: { startsWith: "refund-successor-close|" }, sourceIdentity: f.id },
        select: { origin: true, reason: true } })).toEqual({ origin: "APP", reason: "Refund debt withdrawn after a member merge: closed on the survivor" });
      await conservationHolds(f.id);
      // A replay of the keep, and of the close itself under the same reversal, posts nothing.
      const events = await prisma.memberMoneyEvent.count({ where: { sourceIdentity: f.id } });
      expect(await keepNow(f)).toBe(false);
      expect(await closeAgain(f.id, `refund-obligation|capture-return|${f.intent}`)).toBeNull();
      expect(await prisma.memberMoneyEvent.count({ where: { sourceIdentity: f.id } })).toBe(events);
      await expectEveryFamilyMemberAtZero(f.id);
    });

    it("a chain A→B→C: successors on B then C, the keep closes on C, and A and B carry nothing", async () => {
      const f = await lateCaptureOnDuplicate("5438-chain");
      const third = `${MERGE_MEMBERS}third-5438-chain`;
      await createRaceMember(prisma, third);
      await merge(f.master, f.loser);
      await reservationStep(f);
      await merge(third, f.master);
      const key = await reservationStep(f);
      expect(await memberRefundPayable(f.id, third)).toBe(LATE);
      await refusal(f, key, "refused");
      expect(await keepNow(f)).toBe(true);
      await expectEveryFamilyMemberAtZero(f.id);
      for (const member of [f.loser, f.master, third]) expect(await memberRefundPayable(f.id, member)).toBe(0);
      expect(await closes(f.id)).toBe(1);
      await conservationHolds(f.id);
    });

    /**
     * Review item 1 (#5438): a middle member left owing. Refund payable shown as A/B/C. R05 3000 on A (3000/0/0); merge
     * A into B and D4 carries it (0/3000/0); a card refund of 1000 from a capture made after the merge (its receipt is
     * B's) is answered on B (0/2000/0); merge B into C and D4 carries B's 2000 (0/0/2000); Stripe then fails that refund
     * and R13 credits B back (0/1000/2000). The keep's reversal leaves -3000/1000/2000; the close debits B 1000 and C
     * 2000 and credits A 3000 in one TRANSFER. MUTATION: a close of the tip alone leaves -1000/1000/0, its final check
     * refuses, and the keep rolls back.
     */
    it("a middle member left owing (A→B→C, a refund on B failed later): the keep closes every successor, and every member nets 0", async () => {
      const f = await lateCaptureOnDuplicate("5438-middle");
      const third = `${MERGE_MEMBERS}third-5438-middle`;
      await createRaceMember(prisma, third);
      await merge(f.master, f.loser);
      await reservationStep(f);
      expect(await memberRefundPayable(f.id, f.master)).toBe(LATE);
      // A capture after the merge: its receipt is the survivor's, so it funds B's successor.
      const { syncBookingLedgerSettlements } = await import("@/lib/booking-ledger-settlement-sync");
      const { postBookingReceipts, reserveCardRefundSlice } = await import("@/lib/member-money/doors");
      const { buildLateCaptureRefundStripeKeyPrefix, refundSliceStripeIdempotencyKey } = await import("@/lib/payment-recovery-keys");
      const { recordStripeRefundsAgainstTransaction } = await import("@/lib/payment-transactions");
      const intent = `${f.id}-later`;
      const later = await prisma.paymentTransaction.create({ data: { paymentId: `${f.id}-payment`, source: "STRIPE", kind: "ADDITIONAL", status: "SUCCEEDED", amountCents: 1_000, stripePaymentIntentId: intent } });
      await prisma.$transaction((tx) => syncBookingLedgerSettlements({ paymentId: `${f.id}-payment`, store: tx }));
      await prisma.$transaction((tx) => postBookingReceipts(tx, context, { paymentId: `${f.id}-payment`, decision: { paymentIntentId: intent, collect: false } }));
      const prefix = buildLateCaptureRefundStripeKeyPrefix(f.id, f.intent);
      const key = refundSliceStripeIdempotencyKey(prefix, { paymentTransactionId: later.id, amountCents: 1_000 });
      expect(await prisma.$transaction((tx) => reserveCardRefundSlice(tx, context, { paymentId: `${f.id}-payment`,
        obligation: { scope: "capture-return", id: f.intent }, attemptKey: key, senderKeyPrefix: prefix, paymentTransactionId: later.id,
        amountCents: 1_000, planAttemptKeys: [key] }))).toMatchObject({ outcome: "reserved" });
      const refund = (status: string) => recordStripeRefundsAgainstTransaction({ paymentId: `${f.id}-payment`, paymentTransactionId: later.id, journal: context,
        attemptKeys: new Map([[`re_${f.id}-paid`, key]]),
        refunds: [{ id: `re_${f.id}-paid`, amount: 1_000, currency: "nzd", status, created: 1_782_864_000, payment_intent: intent, metadata: { refundSliceKey: key } }] });
      await refund("succeeded");
      expect(await memberRefundPayable(f.id, f.master)).toBe(LATE - 1_000);
      await merge(third, f.master);
      const main = await reservationStep(f);
      expect(await memberRefundPayable(f.id, third)).toBe(LATE - 1_000);
      await refund("failed");
      expect([await memberRefundPayable(f.id, f.loser), await memberRefundPayable(f.id, f.master), await memberRefundPayable(f.id, third)])
        .toEqual([0, 1_000, LATE - 1_000]);
      await refusal(f, main, "refused");
      expect(await keepNow(f)).toBe(true);
      await expectEveryFamilyMemberAtZero(f.id);
      for (const member of [f.loser, f.master, third]) expect(await memberRefundPayable(f.id, member)).toBe(0);
      expect(await closes(f.id)).toBe(1);
      await conservationHolds(f.id);
    });

    /** The state rows posted before #5438 left: R05, merge, successor, refusal, then the R05 reversed with no close. */
    async function legacyUnbalanced(tag: string) {
      const f = await lateCaptureOnDuplicate(tag);
      await merge(f.master, f.loser);
      await refusal(f, await reservationStep(f), "refused");
      const { reverseMemberMoneyJournal } = await import("@/lib/member-money");
      const r05 = await prisma.memberMoneyEvent.findUniqueOrThrow({ where: { eventKey: `refund-obligation|capture-return|${f.intent}` }, select: { journal: { select: { id: true } } } });
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        await reverseMemberMoneyJournal(tx, context, { reversesJournalId: r05.journal!.id, origin: "OFFICER", actorMemberId: ADMIN,
          source: { kind: "BOOKING", id: f.id, version: memberMoneyEventKeys.reversal(r05.journal!.id) }, reason: "Late capture kept (before #5438)" });
      });
      expect(await memberRefundPayable(f.id, f.loser)).toBe(-LATE);
      expect(await memberRefundPayable(f.id, f.master)).toBe(LATE);
      return f;
    }
    /** The dry run, as the command reads it: a read-only repeatable-read snapshot. */
    async function dryRun(bookingId: string) {
      const { readBookingRefundCensus } = await import("@/lib/member-money");
      const { Prisma: P } = await import("@prisma/client");
      return prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        return readBookingRefundCensus(tx, `${bookingId}-payment`);
      }, { isolationLevel: P.TransactionIsolationLevel.RepeatableRead });
    }
    /** One booking's repair, in its own transaction; resolves to how many closes it posted. */
    async function repair(bookingId: string) {
      const { repairBookingRefundFamilies } = await import("@/lib/member-money");
      return (await prisma.$transaction((tx) => repairBookingRefundFamilies(tx, context, bookingId))).length;
    }
    const journalRows = async () => Promise.all([prisma.memberMoneyEvent.count(), prisma.memberMoneyJournal.count(), prisma.memberMoneyLine.count(), prisma.memberMoneyApplication.count()]);

    it("the repair: the dry run lists the family and writes nothing; apply zeroes every member; a second apply posts 0", async () => {
      const f = await legacyUnbalanced("5438-repair");
      const before = await journalRows();
      const root = `refund-obligation|capture-return|${f.intent}`;
      expect((await dryRun(f.id)).filter((x) => x.kind === "REFUND_PAYABLE_UNBALANCED"))
        .toEqual([{ bookingId: f.id, identity: root, kind: "REFUND_PAYABLE_UNBALANCED", cents: LATE, repairable: true,
          nets: [{ obligationKey: root, memberId: f.loser, cents: -LATE }, { obligationKey: `${root}|for|MEMBER|${f.master}`, memberId: f.master, cents: LATE }] }]);
      expect(await journalRows()).toEqual(before);
      expect(await repair(f.id)).toBe(1);
      await expectEveryFamilyMemberAtZero(f.id);
      expect(await memberRefundPayable(f.id, f.loser)).toBe(0);
      expect((await dryRun(f.id)).filter((x) => x.kind === "REFUND_PAYABLE_UNBALANCED")).toEqual([]);
      const after = await journalRows();
      expect(await repair(f.id)).toBe(0);
      expect(await journalRows()).toEqual(after);
      expect(await closes(f.id)).toBe(1);
      await conservationHolds(f.id);
    });

    /**
     * #5668: the nightly booking money check, its real reads and its real alert claims, over the same rows. Its finding is
     * the owner's report's, field for field. MUTATION: without the store passing the unsettled bookings on, the check
     * finds nothing here; keyed by the booking, the family seen from two bookings alerts twice.
     */
    it("the nightly check alerts the family once, as the dry run lists it, and nothing for one the keep closed or the repair has closed (#5668)", async () => {
      const f = await legacyUnbalanced("5668-nightly");
      const balanced = await lateCaptureOnDuplicate("5668-balanced");
      await merge(balanced.master, balanced.loser);
      await refusal(balanced, await reservationStep(balanced), "refused");
      expect(await keepNow(balanced)).toBe(true);
      const { censusBookingLedgerProjection } = await import("@/lib/booking-ledger-projection-census-store");
      const { runBookingMoneyCensus } = await import("@/lib/cron-booking-money-census");
      const { bookingMoneyCensusAlertKey } = await import("@/lib/booking-money-census-summary");
      const root = `refund-obligation|capture-return|${f.intent}`;
      const key = bookingMoneyCensusAlertKey({ class: "integrity:REFUND_PAYABLE_UNBALANCED", bookingId: f.id, refundDebt: { rootKey: root, repairable: true } });
      await prisma.alertCooldown.deleteMany({ where: { key: { startsWith: "booking-money-census:" } } });
      const found = async () => (await censusBookingLedgerProjection(prisma)).integrity.findings
        .filter((x) => x.kind === "REFUND_PAYABLE_UNBALANCED" && [f.id, balanced.id].includes(x.bookingId))
        .map(({ lineId, detail: _detail, ...finding }) => ({ ...finding, identity: lineId }));
      const alerted: string[] = [];
      const night = () => runBookingMoneyCensus({ sendAlert: async ({ classes }) => {
        alerted.push(...classes.filter((entry) => entry.class === "integrity:REFUND_PAYABLE_UNBALANCED" && entry.repairable).flatMap((entry) => entry.bookingIds));
        return { deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0, failedBeforeLogged: 0 };
      } });
      try {
        const listed = (await dryRun(f.id)).filter((x) => x.kind === "REFUND_PAYABLE_UNBALANCED");
        expect(listed).toMatchObject([{ identity: root, cents: LATE, repairable: true }]);
        expect(await found()).toEqual(listed);

        await night();
        expect(alerted).toEqual([f.id]);
        expect(await prisma.alertCooldown.count({ where: { key } })).toBe(1);
        const summary = await night();
        expect(summary.classes.find((entry) => entry.class === "integrity:REFUND_PAYABLE_UNBALANCED" && entry.repairable)?.bookingIds).toContain(f.id);
        expect(alerted).toEqual([f.id]);

        expect(await repair(f.id)).toBe(1);
        expect(await found()).toEqual([]);
      } finally {
        await prisma.alertCooldown.deleteMany({ where: { key: { startsWith: "booking-money-census:" } } });
      }
    });

    /** No writer splits a family's lines across bookings today, so the test moves one in a transaction it rolls back. */
    it("the nightly check lists a family whose lines sit on two bookings on each, under the one root key (#5668)", async () => {
      const f = await legacyUnbalanced("5668-two-a");
      const other = await lateCaptureOnDuplicate("5668-two-b");
      const { readUnbalancedRefundFindings } = await import("@/lib/member-money");
      const root = `refund-obligation|capture-return|${f.intent}`;
      const undo = new Error("rolled back (test)");
      await expect(prisma.$transaction(async (tx) => {
        // The journal's lines are immutable by trigger; replica mode lets this transaction alone move one.
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        const line = await tx.memberMoneyLine.findFirstOrThrow({ where: { bookingId: f.id, account: "REFUND_PAYABLE", memberId: f.loser }, orderBy: { id: "asc" }, select: { id: true } });
        await tx.memberMoneyLine.update({ where: { id: line.id }, data: { bookingId: other.id } });
        const found = await readUnbalancedRefundFindings(tx, [f.id, other.id]);
        expect([...found].map(([bookingId, own]) => [bookingId, own.map((x) => x.identity)]).sort()).toEqual([[f.id, [root]], [other.id, [root]]].sort());
        throw undo;
      })).rejects.toBe(undo);
    });

    it("the repair run: a booking the journal refuses rolls back alone and is recorded; the bookings either side of it are repaired", async () => {
      const fs = [await legacyUnbalanced("5438-run-a"), await legacyUnbalanced("5438-run-b"), await legacyUnbalanced("5438-run-c")];
      const { repairRefundFamilies } = await import("@/lib/refund-family-repair");
      closeRefusals.add(fs[1]!.id);
      try {
        const run = await repairRefundFamilies(context, fs.map((f) => f.id).reverse());
        expect(run.posted).toBe(2);
        expect(run.closed.map((c) => c.bookingId)).toEqual([fs[0]!.id, fs[2]!.id]);
        expect(run.closed[0]!.closes[0]!.legs).toEqual([
          { obligationKey: `refund-obligation|capture-return|${fs[0]!.intent}|for|MEMBER|${fs[0]!.master}`, memberId: fs[0]!.master, side: "DEBIT", cents: LATE },
          { obligationKey: `refund-obligation|capture-return|${fs[0]!.intent}`, memberId: fs[0]!.loser, side: "CREDIT", cents: LATE }]);
        expect(run.refused).toEqual([{ bookingId: fs[1]!.id, problems: [`close of ${fs[1]!.id} refused (test)`] }]);
        expect(run.failed).toBeNull();
      } finally {
        closeRefusals.delete(fs[1]!.id);
      }
      // The owner's repair posts as the officer, under its own reason, and audits each booking it closed in the same
      // transaction (`payment`, as the OPERATOR release does); the refused booking has neither.
      expect(await prisma.memberMoneyEvent.findFirstOrThrow({ where: { eventKey: { startsWith: "refund-successor-close|" }, sourceIdentity: fs[0]!.id },
        select: { origin: true, reason: true } })).toEqual({ origin: "OFFICER", reason: "Owner repair (#5438): a refund debt withdrawn whole after a member merge, closed on the survivor" });
      const audits = await prisma.auditLog.findMany({ where: { action: "booking-payment.refund-family.closed-by-operator", targetId: { in: fs.map((f) => f.id) } },
        select: { targetId: true, category: true, severity: true, metadata: true } });
      expect(audits.map((a) => a.targetId).sort()).toEqual([fs[0]!.id, fs[2]!.id].sort());
      expect(audits.find((a) => a.targetId === fs[0]!.id)).toMatchObject({ category: "payment", severity: "critical",
        metadata: { closes: [{ rootKey: `refund-obligation|capture-return|${fs[0]!.intent}`, amountCents: LATE }] } });
      for (const f of [fs[0]!, fs[2]!]) await expectEveryFamilyMemberAtZero(f.id);
      expect(await memberRefundPayable(fs[1]!.id, fs[1]!.loser)).toBe(-LATE);
      expect(await closes(fs[1]!.id)).toBe(0);
      // The next run repairs it, and only it.
      const again = await repairRefundFamilies(context, fs.map((f) => f.id));
      expect([again.posted, again.refused]).toEqual([1, []]);
      await expectEveryFamilyMemberAtZero(fs[1]!.id);
    });

    it("the repair run: a fault that is not a refusal stops the run at that booking, and returns what the bookings before it committed", async () => {
      const fs = [await legacyUnbalanced("5438-fault-a"), await legacyUnbalanced("5438-fault-b"), await legacyUnbalanced("5438-fault-c")];
      const { repairRefundFamilies } = await import("@/lib/refund-family-repair");
      closeFaults.add(fs[1]!.id);
      try {
        const run = await repairRefundFamilies(context, fs.map((f) => f.id));
        expect([run.posted, run.closed.map((c) => c.bookingId), run.refused]).toEqual([1, [fs[0]!.id], []]);
        expect(run.failed).toEqual({ bookingId: fs[1]!.id, error: `close of ${fs[1]!.id} timed out (test)` });
      } finally {
        closeFaults.delete(fs[1]!.id);
      }
      await expectEveryFamilyMemberAtZero(fs[0]!.id);
      // The faulted booking rolled back whole (no close, no audit row), and the one after it was never reached.
      for (const f of [fs[1]!, fs[2]!]) {
        expect(await closes(f.id)).toBe(0);
        expect(await memberRefundPayable(f.id, f.loser)).toBe(-LATE);
        expect(await prisma.auditLog.count({ where: { action: "booking-payment.refund-family.closed-by-operator", targetId: f.id } })).toBe(0);
      }
    });

    /**
     * Forced interleavings, every wait matched to the backend it waits on. Two repairs: the first pauses after reading
     * the family's nets and before posting its close, holding `lock(1)`; the second queues behind it and then finds the
     * family closed. MUTATION: drop the repair's `lock(1)` and the close refuses (INV-LOCK-001), so the first never
     * reaches its pause (the PR #5653 mutation probe record on #5438, probe P1).
     */
    it("two repairs racing on one family: exactly one close is posted", async () => {
      const f = await legacyUnbalanced("5438-race-repairs");
      const { held, arrived } = await arrivingWhilePaused(prisma, `closePost:${f.id}`, () => repair(f.id), () => repair(f.id));
      expect([held, arrived]).toEqual([{ status: "fulfilled", value: 1 }, { status: "fulfilled", value: 0 }]);
      expect(await closes(f.id)).toBe(1);
      await expectEveryFamilyMemberAtZero(f.id);
      await conservationHolds(f.id);
    });

    it("the repair racing the keep, the keep first: the keep closes the family, the repair then posts nothing", async () => {
      const f = await lateCaptureOnDuplicate("5438-race-keep-first");
      await merge(f.master, f.loser);
      await refusal(f, await reservationStep(f), "refused");
      const { held, arrived } = await arrivingWhilePaused(prisma, `closePost:${f.id}`, () => keepNow(f), () => repair(f.id));
      expect([held, arrived]).toEqual([{ status: "fulfilled", value: true }, { status: "fulfilled", value: 0 }]);
      expect(await closes(f.id)).toBe(1);
      await expectEveryFamilyMemberAtZero(f.id);
      await conservationHolds(f.id);
    });

    /**
     * The repair first: it holds `lock(1)` and the booking row while the keep waits, finds the debt still live (not
     * withdrawn, so not repairable) and posts nothing; the keep then withdraws and closes it. This order proves no
     * locking: the repair posts nothing here with or without `lock(1)`. It shows only that a repair reading a live debt
     * leaves it to its door. Exactly one close in every order rests on the close's unique event key and the Payment row
     * lock, and the keep-first order above is the one that exercises the wait.
     */
    it("the repair racing the keep, the repair first: it finds the debt live and posts nothing; the keep then closes it", async () => {
      const f = await lateCaptureOnDuplicate("5438-race-repair-first");
      await merge(f.master, f.loser);
      await refusal(f, await reservationStep(f), "refused");
      const { held, arrived } = await arrivingWhilePaused(prisma, `repairLocked:${f.id}`, () => repair(f.id), () => keepNow(f));
      expect([held, arrived]).toEqual([{ status: "fulfilled", value: 0 }, { status: "fulfilled", value: true }]);
      expect(await closes(f.id)).toBe(1);
      await expectEveryFamilyMemberAtZero(f.id);
      await conservationHolds(f.id);
    });

    it("with no successor posted, the keep's reversal alone nets 0 and nothing is closed", async () => {
      const f = await lateCaptureOnDuplicate("5438-no-successor");
      await merge(f.master, f.loser);
      expect(await keepNow(f)).toBe(true);
      expect([...(await refundPayableNets(f.id)).values()].map((o) => o.cents)).toEqual([0]);
      expect(await closes(f.id)).toBe(0);
      await conservationHolds(f.id);
    });
  });

  it("MUTATION: the appeal holds the booking row first; the merge waits for it, and both commit", async () => {
    const { id, loser, master, requestId } = await appealOnDuplicatesBooking("appeal-first");
    // The merge reaches the owner move and waits on the booking row the appeal holds.
    const { held: approved, arrived: merged } = await arrivingWhilePaused(
      prisma, "beforeAppealR05", () => approve(requestId), async () => (await previewMerge(master, loser, ADMIN))(),
    );
    expect(approved).toEqual({ status: "fulfilled", value: 200 });
    expectFulfilled(merged);
    expect(await appealDebtor(requestId)).toBe(loser);
    expect((await prisma.refundRequest.findUniqueOrThrow({ where: { id: requestId }, select: { memberId: true, status: true } }))).toEqual({ memberId: master, status: "APPROVED" });
    await conservationHolds(id);
  });

  it("the merge holds the booking row first; the appeal waits for it, and reads the survivor as owner", async () => {
    const { id, loser, master, requestId } = await appealOnDuplicatesBooking("merge-first");
    const execute = await previewMerge(master, loser, ADMIN);
    // The request's row, held, so the merge stops right after its owner move; the appeal queues behind the merge.
    const { merged, written: approved } = await writerArrivingWhileMergeIsParked(
      prisma, (tx) => tx.$executeRaw`SELECT 1 FROM "RefundRequest" WHERE "id" = ${requestId} FOR UPDATE`, execute, () => approve(requestId),
    );
    expectFulfilled(merged);
    expect(approved).toEqual({ status: "fulfilled", value: 200 });
    expect(await appealDebtor(requestId)).toBe(master);
    await conservationHolds(id);
  });
});
