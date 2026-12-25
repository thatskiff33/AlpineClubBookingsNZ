/**
 * Real-PostgreSQL proof that the edit financial review's, the duplicate capture's, the treasurer-approved late
 * capture's and the capacity race's card refunds stay the door's own (`INV-PAY-118`, `INV-PAY-130`; Sekreton
 * ALP-1012, the follow-up to ALP-1006's `door-card-refund-attribution.realdb.test.ts`).
 *
 * Each door writes its refund row before Stripe is asked, then settles it after the inline attempt through the one
 * shared settle (`settlePrePersistedCardRefundRow`), which marks each made slice with its refund (`madeRefundId`).
 * Unmarked, "Refunds owed" matches the refund by amount to the NEWEST open row with a same-sized slice raised before
 * Stripe made it: an equal appeal's row raised on the same charge while the door's refund was held reads paid, the
 * refund cash cap (`refundAppealApprovalCeiling`) frees its cash, and a further appeal is approved that the club cannot
 * pay. The first three doors run that race here, as ALP-1006's proof runs it for the cancellation and the edit.
 *
 * The capacity race cannot run it: on a full card plan it refunds every refundable card cent, so no equal appeal can
 * be approved beside it; and the hold-back shape that leaves card cash (a superseded capture still owned by its own
 * refund row) leaves that cash to the superseded-intent machinery, which the appeal's planner holds back too
 * (`INV-PAY-150`), so no appeal can plan the same transaction while the race's refund is in flight. Its marks and its
 * epilogue are proven against the runner instead.
 *
 * Every door is also raced against the recovery runner, both orders: the door's close lands while the runner holds
 * the row (the runner's mark and close lose, at debug), and the runner marks and closes first (the door's close is
 * read back). In both, the door's epilogue - the duplicate capture's event, the capacity race's REFUNDED event, the
 * late capture's record and Xero step - is written exactly once, by whichever close moved the row. The edit review's
 * REFUNDED event is not a close's: its door writes it for a refund its own call was answered with, as on main, so it
 * too is written once here (a door whose call throws writes none, and the runner none either: Sekreton ALP-1022).
 *
 * The edit review and the late capture are driven from their after-commit step (`executeEditReviewCardRefund`,
 * `executeLateCaptureApprovalRefund`) on a row their own enqueue wrote with the plan their completion would freeze:
 * the completion's transaction is theirs to prove (`manual-refund-task.test.ts`); the settle is this file's. The late
 * capture's "capture" is the booking's own card charge, the same shape on the transaction it refunds. The duplicate
 * capture and the capacity race run through the real `markBookingPaymentSucceeded`.
 *
 * ALP-1033 (`INV-PAY-150`): the last block runs each door that freezes a card plan - a cancellation, a booking edit,
 * an edit financial review and the runner's first plan for a row saved without one - while the duplicate capture's
 * refund is held, and proves its plan leaves alone the cash that refund still owes (`readCardPlanHeldBack`). ALP-1048
 * (`INV-PAY-117`, `INV-PAY-131`): the cancellation's refund, and its preview's quote, are sized past that cash too.
 *
 * ALP-1047 (`INV-PAY-135`, `INV-PAY-150`): the block after it proves the capacity race plans its refund on the charge
 * it just captured and no other, past what any other open card refund row owes there.
 *
 * Ordinary Vitest runs skip the whole file. `concurrency-lock-races.realdb.test.ts` imports it and
 * `scripts/ci/kept-change-realdb.sh` names it; it owns and cleans its own `race-alp1012-` fixtures.
 */
import { type PrismaClient } from "@prisma/client";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { cleanHistories, createHistoryBooking, historyNames, seedHistoryFixtures } from "@/lib/__tests__/support/booking-ledger-history";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { CARD_BOOKING_PAID_CENTS, doorCardRefundRace } from "./support/door-card-refund-race";
import { memberMoneyTestContext } from "./support/member-money-fixtures";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";
import { raceSession } from "./support/race-session-double";

vi.hoisted(() => {
  if (process.env.RUN_CONCURRENCY_RACE_TESTS === "1" && process.env.CONCURRENCY_RACE_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.CONCURRENCY_RACE_DATABASE_URL;
  }
});

/** The one shared double: the LAST file to register a factory wins, so every realdb file registers this same one. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "race-alp1012-";
const NAMES = historyNames(PREFIX);
/** The history booking's four $100.00 nights, settled by card (`cardBooking`). */
const PAID_CENTS = CARD_BOOKING_PAID_CENTS;
/** Each door's refund, and the equal appeal raised while it is held. */
const DOOR_CENTS = 15_000;
let sequence = 0;
let prisma: PrismaClient;
const { cardBooking, doorRow, refundGates, fileAppeal, putApproval, payment, ceiling, refundsOwed } = doorCardRefundRace(() => prisma, PREFIX, "ALP-1012 appeal");


/** The booking's one card charge: the transaction every plan here refunds. */
const cardCharge = (bookingId: string) =>
  prisma.paymentTransaction.findFirstOrThrow({ where: { payment: { bookingId }, stripePaymentIntentId: `pi_${bookingId}` }, select: { id: true, paymentId: true } });

/** A door, as the shared races drive it. */
type Door = {
  /** The booking's money as this door leaves it: what was captured, so what the ceiling starts from. */
  paidCents: number;
  /** A fragment of the door's Stripe key, so its call (and the runner's replay of it) can be held. */
  stripeFragment: string;
  /** The door's own refund row. */
  rowKey: { startsWith: string };
  /** Writes the door's row (where the door's own step does not) and runs the door. */
  run: () => Promise<unknown>;
  /** How many times the door's once-only epilogue was written. */
  epilogues: () => Promise<number>;
};

const everySliceMarked = (plan: unknown) => (plan as Array<{ madeRefundId?: string }>).every((slice) => Boolean(slice.madeRefundId));

/**
 * The race of ALP-1006's proof: the door's refund is held at Stripe, an equal appeal is approved (its own refund held
 * too), the door's refund is released and its row closes. The cap must still count the appeal: a further appeal for
 * the cash the appeal holds is refused.
 *
 * The duplicate capture's door holds all of the newest charge, the duplicate, while its refund is in flight. The
 * appeal's card plan leaves that cash alone (ALP-1024, `readCardPlanHeldBack`) and plans the first
 * charge, so it reaches Stripe like the others; planned onto the duplicate, the member-money journal refused it there
 * (`C1_source_cap`) and its row was left owed for good.
 */
async function doorThenEqualAppeal(bookingId: string, door: Door) {
  const gates = refundGates();
  const heldDoor = gates.hold(door.stripeFragment);
  const doorRun = door.run();
  await heldDoor.reached;
  expect(await doorRow(bookingId, door.rowKey)).toMatchObject({ status: "PENDING", amountCents: DOOR_CENTS });
  expect(await ceiling(bookingId)).toBe(door.paidCents - DOOR_CENTS);

  const appeal = await fileAppeal(bookingId, "b", DOOR_CENTS);
  const heldAppeal = gates.hold(appeal);
  const approval = putApproval(appeal, DOOR_CENTS);
  // An approval answered before it asks Stripe was refused: fail on its answer rather than wait for a call never made.
  await Promise.race([heldAppeal.reached, approval.then((answer) => { throw new Error(`the equal appeal did not reach Stripe: ${JSON.stringify(answer)}`); })]);
  expect(await ceiling(bookingId)).toBe(door.paidCents - 2 * DOOR_CENTS);

  heldDoor.release();
  await doorRun;
  expect(await doorRow(bookingId, door.rowKey)).toMatchObject({ status: "SUCCEEDED" });
  expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: DOOR_CENTS });

  // Unmarked, the door's refund is read as the appeal's: the appeal owes nothing, the ceiling reads the appeal's
  // cash as free again and a further appeal for it is approved, more promised back than the payment holds.
  expect(await refundsOwed(bookingId)).toBe(DOOR_CENTS);
  expect(await ceiling(bookingId)).toBe(door.paidCents - 2 * DOOR_CENTS);
  const further = await fileAppeal(bookingId, "c", door.paidCents - DOOR_CENTS);
  expect((await putApproval(further, door.paidCents - DOOR_CENTS)).status).toBe(400);
  // What keeps it the door's: each slice marked with the refund that made it, in the close.
  expect(everySliceMarked((await doorRow(bookingId, door.rowKey)).allocationPlan)).toBe(true);
  expect(await door.epilogues()).toBe(1);

  heldAppeal.release();
  expect((await approval).status).toBe(200);
  expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: 2 * DOOR_CENTS });
  expect(await refundsOwed(bookingId)).toBe(0);
}

/** A lost mark or close that warned: on a settled door's row the race below is expected, and logged at debug. */
const lostMarkOrClose = ([, message]: unknown[]) =>
  typeof message === "string" && (message.includes("was not marked") || message.includes("completion matched no live claim"));

/**
 * The runner claims the door's row and its replay is held at Stripe while the door's inline call is answered. The
 * door's close (fenced on the plan it sent, not the claim) marks and closes the row; the runner, answered with the same
 * refund, loses its mark and its close - the expected race, so no warning - and writes nothing. `closes: "runner"` is
 * the late capture, whose close takes only an untouched row (#4126): its close loses to the held row instead, and the
 * runner marks, closes and writes the epilogue.
 */
async function doorWhileRunnerHolds(bookingId: string, door: Door & { cents: number; closes?: "door" | "runner" }) {
  const gates = refundGates();
  const inline = gates.hold(door.stripeFragment);
  const doorRun = door.run();
  await inline.reached;

  const replayed = gates.hold(door.stripeFragment);
  const { processPaymentRecoveryOperations } = await import("@/lib/payment-recovery");
  const runner = processPaymentRecoveryOperations({ limit: 50 });
  await replayed.reached;
  expect(await doorRow(bookingId, door.rowKey)).toMatchObject({ status: "PROCESSING" });

  const { default: logger } = await import("@/lib/logger");
  const warn = vi.spyOn(logger, "warn");
  const debug = vi.spyOn(logger, "debug");
  try {
    inline.release();
    await doorRun;
    if ((door.closes ?? "door") === "door") {
      const closed = await doorRow(bookingId, door.rowKey);
      expect(closed).toMatchObject({ status: "SUCCEEDED", amountCents: door.cents });
      expect(everySliceMarked(closed.allocationPlan)).toBe(true);
      replayed.release();
      await runner;
      expect(await doorRow(bookingId, door.rowKey)).toEqual(closed);
      // The runner did try to mark the row (it is a settled door's), and lost that mark to the door's close: at debug.
      expect(debug.mock.calls.filter(([, message]) => typeof message === "string" && message.includes("was not marked"))).toHaveLength(1);
    } else {
      expect(await doorRow(bookingId, door.rowKey)).toMatchObject({ status: "PROCESSING" });
      replayed.release();
      await runner;
      const closed = await doorRow(bookingId, door.rowKey);
      expect(closed).toMatchObject({ status: "SUCCEEDED", amountCents: door.cents });
      expect(everySliceMarked(closed.allocationPlan)).toBe(true);
    }
    expect(warn.mock.calls.filter(lostMarkOrClose)).toEqual([]);
  } finally {
    warn.mockRestore();
    debug.mockRestore();
  }
  expect(await prisma.paymentRefund.count({ where: { payment: { bookingId } } })).toBe(1);
  expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: door.cents });
  expect(await refundsOwed(bookingId)).toBe(0);
  expect(await door.epilogues()).toBe(1);
}

/**
 * The other order: the runner replays the door's row while the inline call is held, marks every slice, closes it and
 * writes the epilogue. The door's close then loses its compare-and-set on the plan it sent and writes nothing.
 */
async function runnerFirst(bookingId: string, door: Door & { cents: number }) {
  const gates = refundGates();
  const inline = gates.hold(door.stripeFragment);
  const doorRun = door.run();
  await inline.reached;

  const { processPaymentRecoveryOperations } = await import("@/lib/payment-recovery");
  await processPaymentRecoveryOperations({ limit: 50 });
  const closed = await doorRow(bookingId, door.rowKey);
  expect(closed).toMatchObject({ status: "SUCCEEDED", amountCents: door.cents });
  expect(everySliceMarked(closed.allocationPlan)).toBe(true);

  inline.release();
  await doorRun;
  expect(await doorRow(bookingId, door.rowKey)).toEqual(closed);
  expect(await prisma.paymentRefund.count({ where: { payment: { bookingId } } })).toBe(1);
  expect(await payment(bookingId)).toMatchObject({ refundedAmountCents: door.cents });
  expect(await refundsOwed(bookingId)).toBe(0);
  expect(await door.epilogues()).toBe(1);
}

/** REFUNDED events on the booking with this reason. */
const refundedEvents = (bookingId: string, reason: string) => prisma.bookingEvent.count({ where: { bookingId, type: "REFUNDED", reason } });

/** The edit financial review's card refund of `cents` on the booking's card charge, from its after-commit step. */
async function editReviewDoor(bookingId: string, cents = DOOR_CENTS, plan: "on the card charge" | "planned by the review" = "on the card charge"): Promise<Door & { cents: number }> {
  const { buildEditFinancialReviewRefundStripeKeyPrefix } = await import("@/lib/payment-recovery-keys");
  const charge = await cardCharge(bookingId);
  const taskId = `${bookingId}-review`;
  // ALP-1033: "planned by the review" freezes the plan as the completion does, under lock(1), by its own planner.
  const allocation = plan === "on the card charge" ? [{ paymentTransactionId: charge.id, amountCents: cents }] : await prisma.$transaction(async (store) => {
    await store.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const { planEditReviewCardRefund } = await import("@/lib/edit-financial-review-card-plan");
    return planEditReviewCardRefund({ bookingId, paymentId: charge.paymentId, refundCents: cents, ownerMemberId: NAMES.memberId, format: CLUB_FORMAT_TEST, store, readOnlyPreview: false });
  });
  return {
    cents,
    paidCents: PAID_CENTS,
    stripeFragment: buildEditFinancialReviewRefundStripeKeyPrefix(taskId),
    rowKey: { startsWith: "edit_financial_review_refund_recovery_" },
    run: async () => {
      const { enqueueEditFinancialReviewRefundRecovery } = await import("@/lib/payment-recovery");
      await enqueueEditFinancialReviewRefundRecovery({ bookingId, paymentId: charge.paymentId, taskId, amountCents: cents, allocationPlan: allocation });
      const { executeEditReviewCardRefund } = await import("@/lib/edit-financial-review-card-refund");
      return executeEditReviewCardRefund({
        bookingId, taskId, actingMemberId: NAMES.officerId, format: CLUB_FORMAT_TEST,
        route: { paymentId: charge.paymentId, allocation, refundCents: cents },
      });
    },
    epilogues: () => refundedEvents(bookingId, "edit_financial_review_completed"),
  };
}

/** A second capture of `cents` on the paid booking: the duplicate the reconciliation refunds. */
async function duplicateCaptureDoor(bookingId: string, cents = DOOR_CENTS): Promise<Door & { cents: number }> {
  const { buildDuplicateCaptureRefundStripeKeyPrefix } = await import("@/lib/payment-recovery-keys");
  const { DUPLICATE_CAPTURE_REFUND_EVENT_KIND } = await import("@/lib/duplicate-capture-refund-event");
  const duplicate = `pi_${bookingId}_duplicate`;
  return {
    cents,
    paidCents: PAID_CENTS + cents,
    stripeFragment: buildDuplicateCaptureRefundStripeKeyPrefix(bookingId, duplicate),
    rowKey: { startsWith: `duplicate_capture_${bookingId}_` },
    run: async () => {
      const { markBookingPaymentSucceeded } = await import("@/lib/payment-reconciliation");
      const settled = await markBookingPaymentSucceeded({ bookingId, paymentIntentId: duplicate, amountCents: cents, paymentMethodId: null, format: CLUB_FORMAT_TEST });
      expect(settled.outcome).toBe("duplicate_capture_refunded");
    },
    epilogues: async () =>
      (await prisma.bookingEvent.findMany({ where: { bookingId, type: "REFUNDED" }, select: { snapshot: true } }))
        .filter(({ snapshot }) => (snapshot as { kind?: string } | null)?.kind === DUPLICATE_CAPTURE_REFUND_EVENT_KIND).length,
  };
}

/** A treasurer-approved late-capture refund of `cents` of the booking's card charge, from its after-commit step. */
async function lateCaptureDoor(bookingId: string, cents = DOOR_CENTS): Promise<Door & { cents: number }> {
  const { buildLateCaptureRefundStripeKeyPrefix } = await import("@/lib/payment-recovery-keys");
  const charge = await cardCharge(bookingId);
  const paymentIntentId = `pi_${bookingId}`;
  const allocation = [{ paymentTransactionId: charge.id, amountCents: cents }];
  return {
    cents,
    paidCents: PAID_CENTS,
    stripeFragment: buildLateCaptureRefundStripeKeyPrefix(bookingId, paymentIntentId),
    rowKey: { startsWith: "late_capture_approval_refund_recovery_" },
    run: async () => {
      const { enqueueLateCaptureApprovalRefundRecovery } = await import("@/lib/payment-recovery");
      await enqueueLateCaptureApprovalRefundRecovery({ bookingId, paymentId: charge.paymentId, paymentIntentId, amountCents: cents, allocationPlan: allocation });
      const { executeLateCaptureApprovalRefund } = await import("@/lib/late-capture-refund-approval");
      return executeLateCaptureApprovalRefund({
        bookingId, taskId: `${bookingId}-late`, actingMemberId: NAMES.officerId, amountCents: cents, format: CLUB_FORMAT_TEST,
        route: { kind: "late-capture-refund", paymentId: charge.paymentId, paymentIntentId, captureKind: "primary", bookingModificationId: null, allocation },
      });
    },
    // The record and the Xero step are one finisher (`finishApprovedLateCaptureRefund`, inline or replayed): its record
    // is the audit entry, written fire-and-forget. So the count is read once it is non-zero and again after a pause,
    // and must not have moved: a second finisher's entry still in flight would show by then.
    epilogues: async () => {
      const count = () => prisma.auditLog.count({ where: { action: "booking.payment.refunded_after_cancellation", entityId: bookingId } });
      await vi.waitFor(async () => expect(await count()).toBeGreaterThan(0), { timeout: 10_000 });
      const first = await count();
      await prisma.$executeRaw`SELECT pg_sleep(1)`;
      expect(await count()).toBe(first);
      return first;
    },
  };
}

/**
 * A $400.00 card payment completing after the dates filled: the booking is not admitted over capacity, at a lodge
 * with no capacity setting, so the final capacity claim fails and the whole charge is refunded.
 */
async function capacityRaceDoor(): Promise<{ bookingId: string; door: Door & { cents: number } }> {
  const bookingId = `${PREFIX}c${++sequence}`;
  const night = { priceCents: 10_000, priceSource: "SOLD" as const };
  await createHistoryBooking(prisma, NAMES, bookingId, { payment: { amountCents: PAID_CENTS, source: "STRIPE", intent: `pi_${bookingId}` }, guests: [[night, night], [night, night]] });
  await prisma.booking.update({ where: { id: bookingId }, data: { capacityOverriddenAt: null, capacityOverriddenByMemberId: null } });
  const { buildCapacityClaimFailedRefundStripeKeyPrefix } = await import("@/lib/payment-recovery-keys");
  const { CAPACITY_RACE_REFUND_EVENT_REASON } = await import("@/lib/cancel-card-refund-event-reason");
  const intent = `pi_${bookingId}`;
  return {
    bookingId,
    door: {
      cents: PAID_CENTS,
      paidCents: PAID_CENTS,
      stripeFragment: buildCapacityClaimFailedRefundStripeKeyPrefix(bookingId, intent),
      rowKey: { startsWith: "capacity_claim_failed_refund_recovery_" },
      run: async () => {
        const { markBookingPaymentSucceeded } = await import("@/lib/payment-reconciliation");
        const settled = await markBookingPaymentSucceeded({ bookingId, paymentIntentId: intent, amountCents: PAID_CENTS, paymentMethodId: null, format: CLUB_FORMAT_TEST });
        expect(settled.outcome).toBe("cancelled_refunded");
      },
      epilogues: () => refundedEvents(bookingId, CAPACITY_RACE_REFUND_EVENT_REASON),
    },
  };
}

(RUN ? describe : describe.skip)("ALP-1012: the edit review's, duplicate capture's, late capture's and capacity race's card refunds stay the door's, against PostgreSQL", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "door card refund attribution (ALP-1012)");
    ({ prisma } = await import("@/lib/prisma"));
    await cleanup();
    await seedHistoryFixtures(prisma, PREFIX);
    await prisma.member.update({ where: { id: NAMES.officerId }, data: { canLogin: true, accessRoles: { create: { role: "ADMIN" } } } });
  }, 300_000);

  afterEach(() => resetStripeRaceHooks());

  afterAll(async () => {
    resetStripeRaceHooks();
    if (prisma) await cleanup();
  }, 120_000);

  async function cleanup() {
    // Audit rows are keyed by booking or request id, which restart at the same `race-alp1012-<n>` each run.
    await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { startsWith: PREFIX } }, { targetId: { startsWith: PREFIX } }] } });
    // Webhook event ids are built from booking ids too (`evt_<bookingId>_saved`): left behind, the next run's event
    // reads as already handled and refunds nothing.
    await prisma.processedWebhookEvent.deleteMany({ where: { eventId: { startsWith: `evt_${PREFIX}` } } });
    await prisma.webhookLog.deleteMany({ where: { eventId: { startsWith: `evt_${PREFIX}` } } });
    await prisma.refundRequest.deleteMany({ where: { bookingId: { startsWith: PREFIX } } });
    await prisma.bookingModification.deleteMany({ where: { bookingId: { startsWith: PREFIX } } });
    await prisma.lodgeSettings.deleteMany({ where: { id: NAMES.lodgeId } });
    await cleanHistories(prisma, PREFIX);
  }

  describe("an equal appeal raised while the door's refund is held: the cap still counts the appeal", () => {
    it("the edit financial review's refund", async () => {
      const bookingId = await cardBooking();
      await doorThenEqualAppeal(bookingId, await editReviewDoor(bookingId));
    }, 300_000);

    // ALP-1024: the appeal is planned on the first charge, not the duplicate the door's row is sending back, and the
    // runner finds nothing left to do.
    it("the duplicate capture's refund: the appeal is planned on the first charge and paid", async () => {
      const bookingId = await cardBooking();
      await doorThenEqualAppeal(bookingId, await duplicateCaptureDoor(bookingId));
      const first = await cardCharge(bookingId);
      const appealRow = () => doorRow(bookingId, { startsWith: `refund_request_refund_${bookingId}-appeal-b` });
      expect(await appealRow()).toMatchObject({ status: "SUCCEEDED", allocationPlan: [{ paymentTransactionId: first.id, amountCents: DOOR_CENTS }] });
      const { processPaymentRecoveryOperations } = await import("@/lib/payment-recovery");
      await processPaymentRecoveryOperations({ limit: 50 });
      expect(await appealRow()).toMatchObject({ status: "SUCCEEDED" });
      expect(await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: first.id }, select: { refundedAmountCents: true } })).toEqual({ refundedAmountCents: DOOR_CENTS });
      expect(await refundsOwed(bookingId)).toBe(0);
    }, 300_000);

    it("the treasurer-approved late capture's refund: the record and the Xero step written once", async () => {
      const bookingId = await cardBooking();
      await doorThenEqualAppeal(bookingId, await lateCaptureDoor(bookingId));
    }, 300_000);
  });

  describe("the door's close lands while the runner holds its row: the runner's mark and close lose, at debug", () => {
    it("the edit financial review", async () => {
      const bookingId = await cardBooking();
      await doorWhileRunnerHolds(bookingId, await editReviewDoor(bookingId));
    }, 300_000);

    it("the duplicate capture", async () => {
      const bookingId = await cardBooking();
      await doorWhileRunnerHolds(bookingId, await duplicateCaptureDoor(bookingId));
    }, 300_000);

    it("the capacity race", async () => {
      const { bookingId, door } = await capacityRaceDoor();
      await doorWhileRunnerHolds(bookingId, door);
    }, 300_000);

    // #4126: the late capture closes only a row no worker has touched, so a held row is the runner's to close.
    it("the late capture: its close leaves the held row to the runner, which marks it, closes it and writes the record once", async () => {
      const bookingId = await cardBooking();
      await doorWhileRunnerHolds(bookingId, { ...(await lateCaptureDoor(bookingId)), closes: "runner" });
    }, 300_000);
  });

  describe("the runner marks and closes the door's row while its inline refund is held: the door's close writes nothing", () => {
    it("the edit financial review", async () => {
      const bookingId = await cardBooking();
      await runnerFirst(bookingId, await editReviewDoor(bookingId));
    }, 300_000);

    it("the duplicate capture", async () => {
      const bookingId = await cardBooking();
      await runnerFirst(bookingId, await duplicateCaptureDoor(bookingId));
    }, 300_000);

    it("the capacity race", async () => {
      const { bookingId, door } = await capacityRaceDoor();
      await runnerFirst(bookingId, door);
    }, 300_000);

    it("the late capture", async () => {
      const bookingId = await cardBooking();
      await runnerFirst(bookingId, await lateCaptureDoor(bookingId));
    }, 300_000);
  });

  /**
   * ALP-1033 (`INV-PAY-150`): the duplicate capture's refund is held at Stripe, so its open row still owes every cent
   * of the duplicate charge, the newest. A door run meanwhile freezes its card plan past that cash, on the first
   * charge, and its refund is made. Planned newest-first onto the duplicate, the member-money journal refused the
   * slice (`C1_source_cap`) and the door's row stayed owed, a stored plan never being re-planned (`INV-PAY-145`).
   *
   * MUTATION: hand a door's planner the superseded hold-back alone (`readSupersededCaptureHeldBack`) and its case
   * fails on the charge its plan names.
   */
  describe("ALP-1033: a door run while the duplicate capture's refund is in flight plans past the cash that refund owes", () => {
    /** Runs `door` on a card booking whose duplicate capture's refund is held at Stripe, then lets that refund finish. */
    async function whileDuplicateRefundHeld(door: (booking: { bookingId: string; paymentId: string; duplicateRowKey: { startsWith: string } }) => Promise<void>) {
      const bookingId = await cardBooking();
      const first = await cardCharge(bookingId);
      const duplicate = await duplicateCaptureDoor(bookingId);
      const held = refundGates().hold(duplicate.stripeFragment);
      const duplicateRun = duplicate.run();
      await held.reached;
      try {
        await door({ bookingId, paymentId: first.paymentId, duplicateRowKey: duplicate.rowKey });
      } finally {
        held.release();
        await duplicateRun;
      }
      return { bookingId, firstChargeId: first.id };
    }

    /** The door's refund was planned whole on the first charge and made, and with the duplicate's finished nothing is owed. */
    async function expectPaidFromFirstCharge({ bookingId, firstChargeId }: { bookingId: string; firstChargeId: string }, rowKey: { startsWith: string }) {
      expect(await doorRow(bookingId, rowKey)).toMatchObject({ status: "SUCCEEDED", allocationPlan: [{ paymentTransactionId: firstChargeId }] });
      expect(await refundsOwed(bookingId)).toBe(0);
    }

    it("a cancellation refunded to the card", async () => {
      const booking = await whileDuplicateRefundHeld(async ({ bookingId }) => {
        const { cancelBooking } = await import("@/lib/booking-cancel");
        expect((await cancelBooking(bookingId, NAMES.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")).status).toBe(200);
      });
      await expectPaidFromFirstCharge(booking, { startsWith: "booking_cancel_refund_recovery_" });
    }, 300_000);

    // ALP-1048 (review): a cancellation refunded as account credit attributes its refund newest charge first
    // (`applyLocalRefundAllocation`), past the same hold-back its card plan reads. At a 100% tier its $400.00 lands on
    // the first charge, and the duplicate keeps the headroom its in-flight refund still owes.
    // MUTATION: hand the credit allocation the superseded hold-back alone (`supersededHeldBack.byTransaction`) and
    // $150.00 of it lands on the duplicate, the charge the duplicate's refund is about to be recorded against.
    it("a cancellation refunded as account credit", async () => {
      await prisma.cancellationPolicy.updateMany({ where: { lodgeId: NAMES.lodgeId }, data: { refundPercentage: 100 } });
      try {
        const booking = await whileDuplicateRefundHeld(async ({ bookingId }) => {
          const { cancelBooking } = await import("@/lib/booking-cancel");
          expect((await cancelBooking(bookingId, NAMES.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "credit")).status).toBe(200);
          const first = await cardCharge(bookingId);
          const charges = await prisma.paymentTransaction.findMany({ where: { payment: { bookingId } }, select: { id: true, refundedAmountCents: true } });
          expect(charges.find(({ id }) => id === first.id)?.refundedAmountCents).toBe(PAID_CENTS);
          expect(charges.filter(({ id }) => id !== first.id).map(({ refundedAmountCents }) => refundedAmountCents)).toEqual([0]);
        });
        expect(await prisma.paymentTransaction.findMany({ where: { payment: { bookingId: booking.bookingId } }, select: { id: true, refundedAmountCents: true }, orderBy: { amountCents: "desc" } }))
          .toMatchObject([{ id: booking.firstChargeId, refundedAmountCents: PAID_CENTS }, { refundedAmountCents: DOOR_CENTS }]);
        expect(await refundsOwed(booking.bookingId)).toBe(0);
      } finally {
        await prisma.cancellationPolicy.updateMany({ where: { lodgeId: NAMES.lodgeId }, data: { refundPercentage: 50 } });
      }
    }, 300_000);

    // ALP-1048 (`INV-PAY-117`, `INV-PAY-131`): the cancel's refund is sized past the cash the duplicate's refund still
    // owes, as the edit's is (ALP-1035), and its preview quotes the same figure. A price rise never paid ($100.00 above
    // what the first charge holds) at a 100% tier asks for $500.00 of a $550.00 payment, $150.00 of it in flight: the
    // cancel refunds the $400.00 beside that refund, all on the first charge, and raises no part to check.
    // MUTATION: net the superseded hold-back alone (`cancelCashHeldBackCents`) and both quote $500.00, the plan carries
    // $400.00 and a $100.00 part to check is raised that only the duplicate's owed cash could pay.
    it("a cancellation sized while that refund is in flight refunds no more than the cash beside it, as its preview quotes", async () => {
      const { cancelCardShortfallOccurrenceKey } = await import("@/lib/manual-refund-task-settlement-rules");
      const { GET } = await import("@/app/api/bookings/[id]/cancel-preview/route");
      const SHORT_CENTS = 10_000;
      await prisma.cancellationPolicy.updateMany({ where: { lodgeId: NAMES.lodgeId }, data: { refundPercentage: 100 } });
      try {
        const booking = await whileDuplicateRefundHeld(async ({ bookingId }) => {
          await prisma.booking.update({ where: { id: bookingId }, data: { finalPriceCents: PAID_CENTS + SHORT_CENTS } });
          // The booking's own member asks, signed in for this request only.
          await prisma.member.update({ where: { id: NAMES.memberId }, data: { canLogin: true } });
          raceSession.current = { user: { id: NAMES.memberId, role: "MEMBER", accessRoles: [], canLogin: true } };
          try {
            const response = await GET(new NextRequest(`http://localhost/api/bookings/${bookingId}/cancel-preview`), { params: Promise.resolve({ id: bookingId }) });
            expect(response.status, JSON.stringify(await response.clone().json().catch(() => null))).toBe(200);
            const quoted = (await response.json()) as { refundAmountCents: number; cardShortfall?: unknown };
            expect(quoted.refundAmountCents).toBe(PAID_CENTS);
            expect(quoted).not.toHaveProperty("cardShortfall");
          } finally {
            raceSession.current = null;
            await prisma.member.update({ where: { id: NAMES.memberId }, data: { canLogin: false } });
          }
          const { cancelBooking } = await import("@/lib/booking-cancel");
          expect((await cancelBooking(bookingId, NAMES.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")).status).toBe(200);
          expect(await prisma.manualRefundTask.count({ where: { bookingId } })).toBe(0);
          expect(await doorRow(bookingId, { startsWith: "booking_cancel_refund_recovery_" })).toMatchObject({ amountCents: PAID_CENTS });
          expect(await prisma.manualRefundTask.findUnique({ where: { occurrenceKey: cancelCardShortfallOccurrenceKey(bookingId, "check") } })).toBeNull();
        });
        await expectPaidFromFirstCharge(booking, { startsWith: "booking_cancel_refund_recovery_" });
        expect(await payment(booking.bookingId)).toMatchObject({ refundedAmountCents: PAID_CENTS + DOOR_CENTS });
      } finally {
        await prisma.cancellationPolicy.updateMany({ where: { lodgeId: NAMES.lodgeId }, data: { refundPercentage: 50 } });
      }
    }, 300_000);

    // A part to check can still be raised beside that refund: the first charge's ledger shows $100.00 refunded that the
    // payment's record does not, so the cancel's $400.00 (sized past the duplicate's owed cash) plans $300.00 on the
    // card. That part is a part to check (`INV-PAY-129`), and paying it leaves the owed cash alone as the plan did.
    // MUTATION: pass `false` as `readHandBackAllocationHeldBack`'s last argument in the completion and the part is paid out of the duplicate charge.
    it("a cancellation's shortfall part raised beside that cash is not paid out of it", async () => {
      const { cancelCardShortfallOccurrenceKey } = await import("@/lib/manual-refund-task-settlement-rules");
      const { CARD_SHORTFALL_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE, CARD_SHORTFALL_CHECK_NOTHING_TO_ALLOCATE_MESSAGE } = await import("@/lib/cancel-card-refund-shortfall-settle");
      const { resolveManualRefundTask } = await import("@/lib/manual-refund-task-resolution");
      const SHORT_CENTS = 10_000;
      const payPart = (taskId: string) =>
        resolveManualRefundTask({ taskId, resolution: "completed", note: null, actingMemberId: NAMES.officerId, confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", recordedNightPrices: null }, CLUB_FORMAT_TEST);
      const refundedByCharge = (bookingId: string) =>
        prisma.paymentTransaction.findMany({ where: { payment: { bookingId } }, select: { id: true, refundedAmountCents: true }, orderBy: { id: "asc" } });
      let partId = "";
      await prisma.cancellationPolicy.updateMany({ where: { lodgeId: NAMES.lodgeId }, data: { refundPercentage: 100 } });
      try {
        const booking = await whileDuplicateRefundHeld(async ({ bookingId }) => {
          const first = await cardCharge(bookingId);
          await prisma.paymentTransaction.update({ where: { id: first.id }, data: { refundedAmountCents: SHORT_CENTS } });
          const { cancelBooking } = await import("@/lib/booking-cancel");
          expect((await cancelBooking(bookingId, NAMES.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card")).status).toBe(200);
          expect(await doorRow(bookingId, { startsWith: "booking_cancel_refund_recovery_" })).toMatchObject({ amountCents: PAID_CENTS - SHORT_CENTS });
          const part = await prisma.manualRefundTask.findUniqueOrThrow({ where: { occurrenceKey: cancelCardShortfallOccurrenceKey(bookingId, "check") }, select: { id: true, amountCents: true } });
          expect(part.amountCents).toBe(SHORT_CENTS);
          partId = part.id;
          const before = await refundedByCharge(bookingId);
          await expect(payPart(part.id)).rejects.toMatchObject({ message: CARD_SHORTFALL_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE, status: 409 });
          expect(await refundedByCharge(bookingId)).toEqual(before);
        });
        // The cancellation took the first charge's rest and the duplicate's refund all of the duplicate: nothing is left to pay.
        await expectPaidFromFirstCharge(booking, { startsWith: "booking_cancel_refund_recovery_" });
        await expect(payPart(partId)).rejects.toMatchObject({ message: CARD_SHORTFALL_CHECK_NOTHING_TO_ALLOCATE_MESSAGE });
      } finally {
        await prisma.cancellationPolicy.updateMany({ where: { lodgeId: NAMES.lodgeId }, data: { refundPercentage: 50 } });
      }
    }, 300_000);

    it("a booking edit that shortens the stay", async () => {
      // The edit's capacity check needs a lodge capacity; the capacity race below needs the lodge to have none.
      await prisma.lodgeSettings.create({ data: { id: NAMES.lodgeId, lodgeId: NAMES.lodgeId, capacity: 20 } });
      try {
        const booking = await whileDuplicateRefundHeld(async ({ bookingId }) => {
          const { modifyBookingDates } = await import("@/lib/booking-date-modification-service");
          await modifyBookingDates({
            bookingId, actor: { id: NAMES.officerId, role: "ADMIN" }, ipAddress: "127.0.0.1",
            input: { checkIn: "2027-08-01", checkOut: "2027-08-02", settlementMethod: "card" },
          });
        });
        await expectPaidFromFirstCharge(booking, { startsWith: "payment_recovery_modification_refund_" });
      } finally {
        await prisma.lodgeSettings.deleteMany({ where: { id: NAMES.lodgeId } });
      }
    }, 300_000);

    it("an edit financial review's refund, planned by the review's own planner", async () => {
      let rowKey = { startsWith: "" };
      const booking = await whileDuplicateRefundHeld(async ({ bookingId }) => {
        const review = await editReviewDoor(bookingId, DOOR_CENTS, "planned by the review");
        rowKey = review.rowKey;
        await review.run();
      });
      await expectPaidFromFirstCharge(booking, rowKey);
    }, 300_000);

    it("the runner's first plan for an edit's refund saved without one", async () => {
      const booking = await whileDuplicateRefundHeld(async ({ bookingId, paymentId, duplicateRowKey }) => {
        const { enqueueBookingModificationRefundRecovery, processPaymentRecoveryOperations } = await import("@/lib/payment-recovery");
        // The duplicate's row is its door's while that call is held: keep the runner off it.
        await prisma.paymentRecoveryOperation.updateMany({ where: { bookingId, idempotencyKey: duplicateRowKey }, data: { nextRetryAt: new Date("2026-07-02T00:00:00.000Z") } });
        await enqueueBookingModificationRefundRecovery({ bookingId, paymentId, bookingModificationId: `${bookingId}-edit`, amountCents: PAID_CENTS });
        await processPaymentRecoveryOperations({ limit: 50 });
      });
      await expectPaidFromFirstCharge(booking, { startsWith: "payment_recovery_modification_refund_" });
    }, 300_000);

    // Why the capacity race's plan is left as it was: it runs only on a booking's FIRST settle. Once any door has a
    // card refund row open the booking is past it, so a capture's replay is judged as one on a paid booking instead.
    it("the capacity race cannot run beside it: the settled capture's replay is answered as already paid", async () => {
      await whileDuplicateRefundHeld(async ({ bookingId }) => {
        // No override and no lodge capacity: a first settle of this booking would fail its capacity claim.
        await prisma.booking.update({ where: { id: bookingId }, data: { capacityOverriddenAt: null, capacityOverriddenByMemberId: null } });
        const { markBookingPaymentSucceeded } = await import("@/lib/payment-reconciliation");
        const replay = await markBookingPaymentSucceeded({ bookingId, paymentIntentId: `pi_${bookingId}`, amountCents: PAID_CENTS, paymentMethodId: null, format: CLUB_FORMAT_TEST });
        expect(replay.outcome).toBe("already_paid");
        expect(await prisma.paymentRecoveryOperation.count({ where: { bookingId, idempotencyKey: { startsWith: "capacity_claim_failed_refund_recovery_" } } })).toBe(0);
        // ALP-1047: nor can the booking be put back to a first settle. The one writer that returns a paid booking to
        // payable is the mark-paid reversal, and it refuses a payment holding a captured card charge - here even with
        // the mark-paid stamp it requires, and whatever refund rows are open on the payment (it does not read them).
        await prisma.payment.update({ where: { bookingId }, data: { manuallyMarkedPaidAt: new Date("2026-07-01T00:00:00.000Z") } });
        const { reverseManualBookingPayment } = await import("@/lib/payment-reconciliation");
        await expect(reverseManualBookingPayment({ bookingId, actingAdminMemberId: NAMES.officerId, note: null }))
          .rejects.toMatchObject({ status: 409, message: expect.stringContaining("A card payment has since settled this booking") });
        expect(await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { status: true } })).toEqual({ status: "PAID" });
        await prisma.payment.update({ where: { bookingId }, data: { manuallyMarkedPaidAt: null } });
      });
    }, 300_000);
  });

  /**
   * ALP-1047 (`INV-PAY-135`, `INV-PAY-150`): the capacity race returns the charge it just captured, whatever else the
   * payment holds.
   *
   * A charge's ledger row keeps the place it was written at (`LEDGER_ROWS_OLDEST_FIRST`), not the time it was captured.
   * An intent's row is written when its checkout attaches the intent (`card-intent-attach.ts`), so a saved-card charge
   * written captured ahead of its own settle (#5240) while that intent was open is NEWER than the capture that settles
   * first. Planned newest-first over every charge, the race refunded the saved-card charge instead: the capture it had
   * just taken stayed on a cancelled booking with no refund row and no task, and the saved-card charge's own arrival
   * was then refused as a refunded intent (#1765).
   *
   * No door was found that leaves a card refund row open on a payment before its booking's first settle (an appeal
   * needs a cancelled booking, a duplicate a paid one; an edit moves the price, so the stale capture is refused on its
   * amount; the mark-paid reversal refuses a captured card charge, above). The owed-cash cases therefore raise the
   * other row through the edit financial review's own enqueue, to prove what the race's plan reads all the same.
   *
   * MUTATION: plan the race over every charge again (drop `onlyTransactionIds`) and each case fails on the charge its
   * slice names; hand it the superseded hold-back alone (`readSupersededCaptureHeldBack`) and the last case fails on
   * the planned amount.
   */
  describe("ALP-1047: the capacity race returns the charge it just captured, not a newer one", () => {
    const OWED_CENTS = 15_000;

    /**
     * A booking awaiting its card payment whose own intent's row was written first, uncaptured, and a saved-card
     * charge then written captured ahead of its settle: the newer row in the ledger's order, on a tie or not.
     */
    async function ownIntentThenNewerCapture(createdAt: "tied" | "distinct") {
      const { bookingId, door } = await capacityRaceDoor();
      const paymentId = `${bookingId}-payment`;
      const own = await prisma.paymentTransaction.create({
        data: {
          paymentId, kind: "PRIMARY", source: "STRIPE", amountCents: PAID_CENTS, status: "PROCESSING", stripePaymentIntentId: `pi_${bookingId}`,
          ...(createdAt === "distinct" ? { createdAt: new Date("2026-06-20T00:00:00.000Z") } : {}),
        },
        select: { id: true },
      });
      const attempt = await prisma.paymentTransaction.create({
        data: { paymentId, kind: "PRIMARY", source: "STRIPE", amountCents: PAID_CENTS, status: "PENDING", reason: "alp_1047_saved_card_attempt" },
        select: { id: true },
      });
      const newerIntent = `pi_${bookingId}_saved`;
      const { settleSavedCardChargeAttempt } = await import("@/lib/saved-card-charge-settle");
      expect(await settleSavedCardChargeAttempt({
        journal: memberMoneyTestContext(), attemptRowId: attempt.id, paymentId,
        paymentIntent: { id: newerIntent, status: "succeeded", amount: PAID_CENTS, payment_method: null },
      })).toMatchObject({ ledgerStatus: "SUCCEEDED", moved: true });
      const ledger = await prisma.paymentTransaction.findMany({ where: { paymentId }, orderBy: [{ createdAt: "asc" }, { insertionSeq: "asc" }], select: { id: true, status: true } });
      expect(ledger).toEqual([{ id: own.id, status: "PROCESSING" }, { id: attempt.id, status: "SUCCEEDED" }]);
      return { bookingId, door, paymentId, ownId: own.id, ownIntent: `pi_${bookingId}`, newerId: attempt.id, newerIntent };
    }

    /** Stripe's refund calls answered at once, each recorded as `<intent>:<cents>`. */
    function refundsAsked() {
      refundGates();
      const answer = stripeRaceHooks.refund!;
      const asked: string[] = [];
      stripeRaceHooks.refund = async (args) => {
        asked.push(`${args.paymentIntentId}:${args.amountCents}`);
        return answer(args);
      };
      return asked;
    }

    /** Another door's card refund row of `OWED_CENTS`, open and unsent, planned on `transactionId`. */
    async function otherRefundOwedOn(bookingId: string, paymentId: string, transactionId: string) {
      const { enqueueEditFinancialReviewRefundRecovery } = await import("@/lib/payment-recovery");
      await enqueueEditFinancialReviewRefundRecovery({ bookingId, paymentId, taskId: `${bookingId}-review`, amountCents: OWED_CENTS, allocationPlan: [{ paymentTransactionId: transactionId, amountCents: OWED_CENTS }] });
      // The row is another door's while its call is out: keep the runner off it.
      await prisma.paymentRecoveryOperation.updateMany({ where: { bookingId, idempotencyKey: { startsWith: "edit_financial_review_refund_recovery_" } }, data: { nextRetryAt: new Date("2026-07-02T00:00:00.000Z") } });
    }

    const charges = (paymentId: string) =>
      prisma.paymentTransaction.findMany({ where: { paymentId }, orderBy: [{ createdAt: "asc" }, { insertionSeq: "asc" }], select: { id: true, status: true, refundedAmountCents: true } });
    const raceTasks = (bookingId: string) => prisma.manualRefundTask.findMany({ where: { bookingId }, select: { kind: true, status: true, amountCents: true } });

    it.each([
      { createdAt: "tied" as const, owedOnNewer: false },
      { createdAt: "distinct" as const, owedOnNewer: false },
      { createdAt: "distinct" as const, owedOnNewer: true },
    ])("a newer saved-card capture ($createdAt creation times, another refund owed on it: $owedOnNewer) is left alone, and its own arrival moves nothing of the race's", async ({ createdAt, owedOnNewer }) => {
      const { bookingId, door, paymentId, ownId, ownIntent, newerId, newerIntent } = await ownIntentThenNewerCapture(createdAt);
      if (owedOnNewer) await otherRefundOwedOn(bookingId, paymentId, newerId);
      const asked = refundsAsked();

      await door.run();

      expect(await doorRow(bookingId, door.rowKey)).toMatchObject({ status: "SUCCEEDED", amountCents: PAID_CENTS, allocationPlan: [{ paymentTransactionId: ownId, amountCents: PAID_CENTS }] });
      expect(asked).toEqual([`${ownIntent}:${PAID_CENTS}`]);
      expect(await charges(paymentId)).toEqual([
        { id: ownId, status: "REFUNDED", refundedAmountCents: PAID_CENTS },
        { id: newerId, status: "SUCCEEDED", refundedAmountCents: 0 },
      ]);
      expect(await raceTasks(bookingId)).toEqual([]);

      // A later attempt on the same payment: the saved-card charge's own success notice, through the real webhook door,
      // on the booking now cancelled. The race plans nothing more and its charge is not touched again. What becomes of
      // the saved-card charge itself is the cancelled-booking notice's rule (`INV-PAY-106`), not this plan's.
      const { processStripeWebhookEvent } = await import("@/lib/stripe-webhook-service");
      const later = await processStripeWebhookEvent({
        id: `evt_${bookingId}_saved`, object: "event", type: "payment_intent.succeeded", request: null,
        data: { object: { id: newerIntent, object: "payment_intent", amount: PAID_CENTS, amount_received: PAID_CENTS, currency: "nzd", status: "succeeded", payment_method: null, latest_charge: `ch_${newerIntent}`, metadata: { bookingId } } },
      } as never);
      expect(later).toEqual({ body: { received: true } });
      expect(await prisma.paymentRecoveryOperation.count({ where: { bookingId, idempotencyKey: { startsWith: "capacity_claim_failed_refund_recovery_" } } })).toBe(1);
      expect((await charges(paymentId))[0]).toEqual({ id: ownId, status: "REFUNDED", refundedAmountCents: PAID_CENTS });
      // ALP-1051 (`INV-PAY-106`, `INV-PAY-150`): the race's cancel decided its own capture alone, so the saved-card
      // charge is no money the cancellation settled. The cancelled-booking notice owns it as a late capture: refunded
      // from its own charge, or, where another open refund row still owes part of it, held for an officer.
      expect(await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { status: true } })).toEqual({ status: "CANCELLED" });
      if (!owedOnNewer) {
        expect(asked).toEqual([`${ownIntent}:${PAID_CENTS}`, `${newerIntent}:${PAID_CENTS}`]);
        expect((await charges(paymentId))[1]).toEqual({ id: newerId, status: "REFUNDED", refundedAmountCents: PAID_CENTS });
        expect(await prisma.paymentRefund.count({ where: { paymentTransactionId: newerId } })).toBe(1);
        expect(await raceTasks(bookingId)).toEqual([{ kind: "AUTOMATIC_LATE_CAPTURE_RECORD", status: "DISMISSED", amountCents: PAID_CENTS }]);
      } else {
        expect(asked).toEqual([`${ownIntent}:${PAID_CENTS}`]);
        expect((await charges(paymentId))[1]).toEqual({ id: newerId, status: "SUCCEEDED", refundedAmountCents: 0 });
        expect(await prisma.paymentRefund.count({ where: { paymentTransactionId: newerId } })).toBe(0);
        expect(await raceTasks(bookingId)).toEqual([{ kind: "DELETED_BOOKING_LATE_CAPTURE", status: "OPEN", amountCents: PAID_CENTS }]);
      }
    }, 300_000);

    it("outside the journal's population a redelivery whose first send went unanswered is held for a treasurer once another row owes on the charge, and is never sent a second time (ALP-1051 replay limit)", async () => {
      const { bookingId, door, paymentId, ownIntent, newerId, newerIntent } = await ownIntentThenNewerCapture("distinct");
      const asked = refundsAsked();
      await door.run();
      expect(asked).toEqual([`${ownIntent}:${PAID_CENTS}`]);

      // The first delivery's Stripe call goes out and its answer is lost (a timeout): the slice's reservation stays.
      const answer = stripeRaceHooks.refund!;
      let timedOut = false;
      stripeRaceHooks.refund = async (args) => {
        if (args.paymentIntentId === newerIntent && !timedOut) {
          timedOut = true;
          asked.push(`${args.paymentIntentId}:${args.amountCents}:lost`);
          throw new Error("Stripe request timed out");
        }
        return answer(args);
      };
      const { processStripeWebhookEvent } = await import("@/lib/stripe-webhook-service");
      const notice = () => processStripeWebhookEvent({
        id: `evt_${bookingId}_saved`, object: "event", type: "payment_intent.succeeded", request: null,
        data: { object: { id: newerIntent, object: "payment_intent", amount: PAID_CENTS, amount_received: PAID_CENTS, currency: "nzd", status: "succeeded", payment_method: null, latest_charge: `ch_${newerIntent}`, metadata: { bookingId } } },
      } as never);
      await notice().catch(() => undefined);
      expect(timedOut).toBe(true);
      expect(await prisma.paymentRefund.count({ where: { paymentTransactionId: newerId } })).toBe(0);

      // Before the redelivery another door commits a row owing on that charge. This booking predates the journal, so
      // no reservation records the first send: the replay cannot be told from a first attempt and is held, never re-sent.
      await otherRefundOwedOn(bookingId, paymentId, newerId);
      await notice();

      expect(asked).toEqual([`${ownIntent}:${PAID_CENTS}`, `${newerIntent}:${PAID_CENTS}:lost`]);
      expect(await raceTasks(bookingId)).toContainEqual(expect.objectContaining({ kind: "DELETED_BOOKING_LATE_CAPTURE", status: "OPEN" }));
    }, 300_000);

    it("a refund another row still owes on the race's own charge is left on it: the race refunds the rest, and the owed cents are its part to check", async () => {
      const { bookingId, door, paymentId, ownId, ownIntent, newerId } = await ownIntentThenNewerCapture("distinct");
      await otherRefundOwedOn(bookingId, paymentId, ownId);
      const asked = refundsAsked();

      await door.run();

      expect(await doorRow(bookingId, door.rowKey)).toMatchObject({ status: "SUCCEEDED", amountCents: PAID_CENTS - OWED_CENTS, allocationPlan: [{ paymentTransactionId: ownId, amountCents: PAID_CENTS - OWED_CENTS }] });
      expect(asked).toEqual([`${ownIntent}:${PAID_CENTS - OWED_CENTS}`]);
      expect(await charges(paymentId)).toEqual([
        { id: ownId, status: "PARTIALLY_REFUNDED", refundedAmountCents: PAID_CENTS - OWED_CENTS },
        { id: newerId, status: "SUCCEEDED", refundedAmountCents: 0 },
      ]);
      expect(await raceTasks(bookingId)).toEqual([{ kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", amountCents: OWED_CENTS }]);
      expect(await doorRow(bookingId, { startsWith: "edit_financial_review_refund_recovery_" })).toMatchObject({ status: "PENDING", amountCents: OWED_CENTS, allocationPlan: [{ paymentTransactionId: ownId, amountCents: OWED_CENTS }] });
    }, 300_000);
  });
});
