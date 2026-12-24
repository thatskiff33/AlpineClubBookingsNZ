/**
 * Real-PostgreSQL proof of an organiser-settled child's refund out of the
 * group's COMBINED card payment (#3653, `INV-PAY-114`).
 *
 * Driven through the real reservation, planner and executor against the
 * migrated schema, with Stripe replaced by an in-memory double handed to the
 * executor's seam (no live provider, no `vi.mock` that could leak into the other
 * suites this harness imports). It proves, across modification -> cancellation
 * -> recovery with two joiners and partial refunds:
 *
 *  - a reduction's refund is recorded against the child by Stripe's own refund
 *    id before its mirror, Xero note and settlement status move, exactly once,
 *    and a replay records nothing again;
 *  - an ambiguous Stripe answer (refund made, response lost) converges on the
 *    one refund Stripe holds, found by its key, never a second;
 *  - two reductions racing for the same captured cents cannot both reserve them
 *    (the headroom read and the insert are one decision under `lock(1)`);
 *  - a later cancellation sizes each child from what remains after refunds made
 *    AND owed, freezes its plan, and a re-plan changes nothing; and (ALP-1060)
 *    past a live superseded capture on the child's payment;
 *  - total refunds never exceed the combined capture;
 *  - the read-only audit tells a mirror Stripe backs from one it does not;
 *  - an edit door's Xero dispatch raises no modification note for a reduction
 *    the executor's refund note covers, so ONE note credits the joiner's issued
 *    invoice across both link roles (fix round);
 *  - a mirror a reconcile or a stale Xero repair zeroed cannot re-promise
 *    refunded money to a reduction or a cancellation (fix round);
 *  - a refund Stripe accepted as pending and then failed is taken back out and
 *    owed again, and still spoken for against the combined capture (fix round);
 *  - an approved refund appeal on a joiner's booking (#3956, `INV-PAY-123`) is
 *    sized from the room the combined payment and the child still have after
 *    the group cancel's refund, refused past it, never reserved twice for one
 *    request, and once Stripe answers is recorded with its own Xero note and no
 *    booking event; two approvals racing for the last cents cannot both win;
 *  - a refund Stripe fails after it was recorded `succeeded` is taken back out
 *    and owed again by the refund-failed webhook, once, its ledger line
 *    reversed, and that webhook racing the cron's read-back for a pending one
 *    takes it back out once (ALP-889);
 *  - a reopened debt whose retried refund fails late too is raised dead, once,
 *    with one finance alert, and listed as a dead per-joiner row;
 *  - a refusal that arrives before the refund's own row is written refused, so
 *    Stripe's replayed first answer records nothing as paid;
 *  - a failed refund that names no debt is taken back out once and nothing is
 *    owed again;
 *  - one that fails beside a "Paid another way" close is taken back out and its
 *    debt left closed, never sent again (`INV-PAY-142`);
 *  - a refusal the webhook first sees with no row, whose row the executor's
 *    record writes while the webhook waits on `lock(1)`, is taken back out and
 *    its debt reopened once, not left counted;
 *  - an officer's "no credit note is needed" about a joiner's refund that fails
 *    later holds back nothing of the one sent again (#6010, `INV-ADDPAY-069`).
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions, which
 * imports this file so CI reaches it; it owns and cleans its own `race-3653-`
 * fixtures.
 */
import type Stripe from "stripe";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";
import { moneyOutsideLedgerSnapshot } from "./support/money-outside-ledger-snapshot";

import { realElapsedMs } from "@/lib/__tests__/helpers/clock";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { cardRefundPaidAnotherWayOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { RESTORED_CREDIT_PREFIX } from "@/lib/member-credit-booking-rows";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const P = "race-3653";
const MEMBER_ID = `${P}-member`;
const LODGE_ID = `${P}-lodge`;
const ORGANISER_BOOKING = `${P}-organiser`;
const GROUP_ID = `${P}-group`;
const SETTLEMENT_ID = `${P}-settlement`;
const PI = "pi_race_3653";
const CHILDREN = [`${P}-child-1`, `${P}-child-2`, `${P}-child-3`];
const PAYMENTS = [`${P}-pay-1`, `${P}-pay-2`, `${P}-pay-3`];
const CHECK_IN = new Date("2027-08-01T00:00:00.000Z");
const CHECK_OUT = new Date("2027-08-03T00:00:00.000Z");
const CHILD_CENTS = 4_500;
const COMBINED_CENTS = 9_000; // children 1 and 2; child 3 is the legacy fixture
// Fix round: two more groups of one child each, so their arithmetic is their own.
const B = { organiser: `${P}-b-organiser`, group: `${P}-b-group`, settlement: `${P}-b-settlement`, child: `${P}-b-child`, payment: `${P}-b-pay`, pi: "pi_race_3653_b" };
const C = { organiser: `${P}-c-organiser`, group: `${P}-c-group`, settlement: `${P}-c-settlement`, child: `${P}-c-child`, payment: `${P}-c-pay`, pi: "pi_race_3653_c" };
// Fix round 2: a joiner's own cancel after a reduction (D), behind the group's
// cancel (E), and against a combined payment that holds less than it owes (F).
const D = { organiser: `${P}-d-organiser`, group: `${P}-d-group`, settlement: `${P}-d-settlement`, child: `${P}-d-child`, payment: `${P}-d-pay`, pi: "pi_race_3653_d" };
const E = { organiser: `${P}-e-organiser`, group: `${P}-e-group`, settlement: `${P}-e-settlement`, child: `${P}-e-child`, payment: `${P}-e-pay`, pi: "pi_race_3653_e" };
const F = { organiser: `${P}-f-organiser`, group: `${P}-f-group`, settlement: `${P}-f-settlement`, child: `${P}-f-child`, payment: `${P}-f-pay`, pi: "pi_race_3653_f" };
// Final fix round: a refund Stripe failed after it was recorded, made good on a
// later attempt of the reopened debt (G).
const G = { organiser: `${P}-g-organiser`, group: `${P}-g-group`, settlement: `${P}-g-settlement`, child: `${P}-g-child`, payment: `${P}-g-pay`, pi: "pi_race_3653_g" };
// #3956: refund appeals on a joiner's booking after the organiser cancelled (H).
const H = { organiser: `${P}-h-organiser`, group: `${P}-h-group`, settlement: `${P}-h-settlement`, child: `${P}-h-child`, payment: `${P}-h-pay`, pi: "pi_race_3653_h" };
// ALP-889: a refund Stripe failed after it was recorded `succeeded`, seen by
// the refund-failed webhook (I); and that webhook racing the cron's read-back
// for one recorded `pending` (J).
const I = { organiser: `${P}-i-organiser`, group: `${P}-i-group`, settlement: `${P}-i-settlement`, child: `${P}-i-child`, payment: `${P}-i-pay`, pi: "pi_race_3653_i" };
const J = { organiser: `${P}-j-organiser`, group: `${P}-j-group`, settlement: `${P}-j-settlement`, child: `${P}-j-child`, payment: `${P}-j-pay`, pi: "pi_race_3653_j" };
// ALP-889 review: a refund recorded beside a "Paid another way" close, then failed (K).
const K = { organiser: `${P}-k-organiser`, group: `${P}-k-group`, settlement: `${P}-k-settlement`, child: `${P}-k-child`, payment: `${P}-k-pay`, pi: "pi_race_3653_k" };
// ALP-889 fix round: a reopened debt whose retried refund fails late too (L),
// a refusal that arrives before the refund's own row (M), and a failed refund
// that names no debt (N).
const L = { organiser: `${P}-l-organiser`, group: `${P}-l-group`, settlement: `${P}-l-settlement`, child: `${P}-l-child`, payment: `${P}-l-pay`, pi: "pi_race_3653_l" };
const M = { organiser: `${P}-m-organiser`, group: `${P}-m-group`, settlement: `${P}-m-settlement`, child: `${P}-m-child`, payment: `${P}-m-pay`, pi: "pi_race_3653_m" };
const N = { organiser: `${P}-n-organiser`, group: `${P}-n-group`, settlement: `${P}-n-settlement`, child: `${P}-n-child`, payment: `${P}-n-pay`, pi: "pi_race_3653_n" };
// ALP-889 final round: a refusal the webhook first sees with no row, whose
// row the executor's record writes while the webhook waits on the lock (O).
const O = { organiser: `${P}-o-organiser`, group: `${P}-o-group`, settlement: `${P}-o-settlement`, child: `${P}-o-child`, payment: `${P}-o-pay`, pi: "pi_race_3653_o" };
// ALP-1060: a joiner's payment holding a live superseded capture beside the organiser's share (Q).
const Q = { organiser: `${P}-q-organiser`, group: `${P}-q-group`, settlement: `${P}-q-settlement`, child: `${P}-q-child`, payment: `${P}-q-pay`, pi: "pi_race_3653_q" };
// #6010: a joiner's refund answered "no credit note is needed", then failed (R).
const R = { organiser: `${P}-r-organiser`, group: `${P}-r-group`, settlement: `${P}-r-settlement`, child: `${P}-r-child`, payment: `${P}-r-pay`, pi: "pi_race_3653_r" };
const EXTRA = [D, E, F, G, H, I, J, K, L, M, N, O, Q, R];
/** An appeal cap's hand-back parts with nothing promised back another way (`RefundAppealHandedBack`). */
const NOTHING_HANDED_BACK = { handBackCents: 0, lateCashCreditCents: 0, cardRefundOwedCents: 0 };

/** Standalone fail-closed copy: importing this file must not register another suite. */
export function assertSafeOrganiserChildRefundDbUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Organiser child refund proofs need a valid CONCURRENCY_RACE_DATABASE_URL.");
  }
  const port = Number.parseInt(parsed.port, 10);
  if (!Number.isFinite(port) || port === 5432 || port < 55442) {
    throw new Error(`Refusing to run organiser child refund proofs against port ${parsed.port || "(none)"}.`);
  }
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(parsed.hostname.toLowerCase())) {
    throw new Error("Organiser child refund proof DB must be loopback-only.");
  }
  if (!decodeURIComponent(parsed.pathname.replace(/^\//, "")).includes("concurrency_race_1881")) {
    throw new Error("Organiser child refund proof DB name must contain 'concurrency_race_1881'.");
  }
}

/**
 * An in-memory Stripe: refunds by idempotency key, listable by intent. A
 * repeated key answers with the ORIGINAL response, as Stripe does for 24 hours;
 * reading a refund back (retrieve, list) sees its live status.
 */
function fakeStripe() {
  const byKey = new Map<string, Stripe.Refund>();
  const liveStatus = new Map<string, string>();
  const live = (refund: Stripe.Refund) =>
    ({ ...refund, status: liveStatus.get(refund.id) ?? refund.status }) as Stripe.Refund;
  let seq = 0;
  let loseNextResponse = false;
  let failNextCall = false;
  let pendNextRefund = false;
  const stripe = {
    calls: 0,
    byKey,
    /** The next NEW refund is answered `pending`, as a bank-debit refund can be. */
    pendNextRefund() {
      pendNextRefund = true;
    },
    /** Stripe later moves a refund on - how a pending refund fails. */
    setStatus(refundId: string, status: string) {
      if (![...byKey.values()].some((candidate) => candidate.id === refundId)) throw new Error(`No refund ${refundId}`);
      liveStatus.set(refundId, status);
    },
    async retrieveRefund(refundId: string) {
      const refund = [...byKey.values()].find((candidate) => candidate.id === refundId);
      if (!refund) throw new Error(`No such refund: ${refundId}`);
      return live(refund);
    },
    loseNextResponse() {
      loseNextResponse = true;
    },
    failNextCall() {
      failNextCall = true;
    },
    async processRefund(input: {
      paymentIntentId: string;
      amountCents: number;
      metadata?: Record<string, string>;
      idempotencyKey?: string;
    }): Promise<Stripe.Refund> {
      stripe.calls += 1;
      if (failNextCall) {
        failNextCall = false;
        throw new Error("Stripe is unavailable");
      }
      const key = input.idempotencyKey ?? `nokey-${seq}`;
      let refund = byKey.get(key);
      if (!refund) {
        seq += 1;
        refund = {
          id: `re_race_3653_${seq}`,
          amount: input.amountCents,
          currency: "nzd",
          status: pendNextRefund ? "pending" : "succeeded",
          reason: null,
          created: Math.floor(Date.now() / 1000),
          charge: "ch_race_3653",
          payment_intent: input.paymentIntentId,
          metadata: input.metadata ?? {},
        } as unknown as Stripe.Refund;
        byKey.set(key, refund);
        pendNextRefund = false;
      }
      if (loseNextResponse) {
        loseNextResponse = false;
        throw new Error("Stripe timed out after making the refund");
      }
      return refund;
    },
    async listRefundsForPaymentIntent(paymentIntentId: string) {
      return [...byKey.values()].filter((refund) => refund.payment_intent === paymentIntentId).map(live);
    },
  };
  return stripe;
}

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let core: typeof import("@/lib/organiser-child-refund");
let executor: typeof import("@/lib/organiser-child-refund-executor");
let readBack: typeof import("@/lib/organiser-child-refund-read-back");
let audit: typeof import("@/lib/organiser-child-refund-audit");
let xeroEdit: typeof import("@/lib/xero-booking-edit-settlement");
let statusSync: typeof import("@/lib/card-refund-status-sync");

(RUN ? describe : describe.skip)(
  "an organiser child's refund out of the combined card payment — real PostgreSQL (#3653)",
  { timeout: 60_000 },
  () => {
    const stripe = fakeStripe();

    async function deleteFixtures() {
      const bookingIds = [
        ORGANISER_BOOKING, ...CHILDREN, B.organiser, B.child, C.organiser, C.child,
        ...EXTRA.flatMap((group) => [group.organiser, group.child]),
      ];
      const paymentIds = [...PAYMENTS, B.payment, C.payment, ...EXTRA.map((group) => group.payment)];
      await prisma.xeroSyncOperation.deleteMany({ where: { localModel: "Payment", localId: { in: paymentIds } } });
      await prisma.xeroSyncOperation.deleteMany({ where: { localModel: "BookingModification", localId: { startsWith: P } } });
      await prisma.xeroObjectLink.deleteMany({ where: { localModel: "Payment", localId: { in: paymentIds } } });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: { in: bookingIds } } });
      // #4627: the doors post journal batches bridged to these lines; release them first.
      await releaseBookingJournalForTeardown(prisma, bookingIds);
      await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await prisma.auditLog.deleteMany({ where: { targetId: { in: bookingIds } } });
      await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await prisma.manualRefundTask.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await prisma.paymentRefund.deleteMany({ where: { paymentId: { in: paymentIds } } });
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: { in: paymentIds } } }); // ALP-1060's superseded capture
      await prisma.payment.deleteMany({ where: { id: { in: paymentIds } } });
      await prisma.groupBookingSettlement.deleteMany({
        where: { id: { in: [SETTLEMENT_ID, B.settlement, C.settlement, ...EXTRA.map((group) => group.settlement)] } },
      });
      await prisma.groupBooking.deleteMany({ where: { id: { in: [GROUP_ID, B.group, C.group, ...EXTRA.map((group) => group.group)] } } });
      await prisma.booking.deleteMany({ where: { id: { in: [...CHILDREN, B.child, C.child, ...EXTRA.map((group) => group.child)] } } });
      await prisma.booking.deleteMany({
        where: { id: { in: [ORGANISER_BOOKING, B.organiser, C.organiser, ...EXTRA.map((group) => group.organiser)] } },
      });
      await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE_ID } });
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: MEMBER_ID } });
    }

    async function settlement() {
      return prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: SETTLEMENT_ID } });
    }

    /** Write an edit's debt the way an edit door does: under lock(1), in its transaction. */
    async function reserveReduction(child: number, modificationId: string, amountCents: number) {
      return reserveFor(
        { settlementId: SETTLEMENT_ID, pi: PI, childId: CHILDREN[child]!, paymentId: PAYMENTS[child]! },
        modificationId,
        amountCents,
      );
    }

    async function reserveFor(
      target: { settlementId: string; pi: string; childId: string; paymentId: string },
      modificationId: string,
      amountCents: number,
    ) {
      const row = await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: target.settlementId } });
      const plan = { settlement: { id: row.id, stripePaymentIntentId: target.pi, amountCents: row.amountCents }, amountCents };
      return prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        const payment = await tx.payment.findUniqueOrThrow({ where: { id: target.paymentId } });
        return core.reserveOrganiserChildModificationRefund(tx, {
          plan,
          bookingId: target.childId,
          payment,
          bookingModificationId: modificationId,
        });
      });
    }

    /** A one-child organiser-pays group, settled by card. */
    async function createOneChildGroup(
      group: typeof B,
      settlementCents: number,
      childCents: number,
      base: Record<string, unknown>,
    ) {
      await prisma.booking.create({ data: { ...base, id: group.organiser, status: "PAID" } as never });
      await prisma.groupBooking.create({
        data: { id: group.group, organiserBookingId: group.organiser, organiserMemberId: MEMBER_ID, joinCode: group.group, paymentMode: "ORGANISER_PAYS" },
      });
      await prisma.groupBookingSettlement.create({
        data: { id: group.settlement, groupBookingId: group.group, stripePaymentIntentId: group.pi, source: "STRIPE", amountCents: settlementCents, status: "SUCCEEDED" },
      });
      await prisma.booking.create({
        data: { ...base, id: group.child, status: "PAID", parentBookingId: group.organiser, organiserSettled: true, totalPriceCents: childCents, finalPriceCents: childCents } as never,
      });
      await prisma.payment.create({
        data: { id: group.payment, bookingId: group.child, amountCents: childCents, source: "STRIPE", status: "SUCCEEDED" },
      });
    }

    /**
     * The audit writer is fire-and-forget, so a count is read only once it has
     * stopped moving: at least 300ms in, and unchanged across three reads.
     */
    async function settledAuditCount(where: { action: string; targetId: string }) {
      const started = process.hrtime.bigint();
      let last = -1;
      let stable = 0;
      for (;;) {
        const count = await prisma.auditLog.count({ where });
        stable = count === last ? stable + 1 : 0;
        last = count;
        if (stable >= 3 && realElapsedMs(started) >= 300) return count;
        if (realElapsedMs(started) > 10_000) throw new Error("The audit count never settled");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }

    /** The joiner cancels their own booking, as the member cancel route does. */
    async function joinerCancels(bookingId: string) {
      const { cancelBooking } = await import("@/lib/booking-cancel");
      const result = await cancelBooking(bookingId, MEMBER_ID, "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");
      if (!("data" in result)) throw new Error(`The cancel was refused: ${JSON.stringify(result)}`);
      expect(result.status).toBe(200);
      return result.data as { refundAmountCents: number; refundPercentage: number; refundMethod: string; message: string };
    }

    async function cancelledSnapshot(bookingId: string) {
      const event = await prisma.bookingEvent.findFirstOrThrow({ where: { bookingId, type: "CANCELLED" } });
      return event.snapshot as Record<string, unknown> & { ledger: Record<string, number> };
    }

    /** Stripe forgets an idempotency key once its 24-hour window has passed. */
    function forgetKey(key: string) {
      stripe.byKey.delete(key);
    }

    /** Claim the row as the recovery runner does, then run it. */
    async function run(operationId: string) {
      const claimed = await prisma.paymentRecoveryOperation.update({
        where: { id: operationId },
        data: { status: "PROCESSING", attempts: { increment: 1 } },
      });
      return executor.processOrganiserChildRefundOperation(claimed, CLUB_FORMAT_TEST, stripe);
    }

    beforeAll(async () => {
      assertSafeOrganiserChildRefundDbUrl(RACE_DB_URL);
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      core = await import("@/lib/organiser-child-refund");
      executor = await import("@/lib/organiser-child-refund-executor");
      readBack = await import("@/lib/organiser-child-refund-read-back");
      audit = await import("@/lib/organiser-child-refund-audit");
      xeroEdit = await import("@/lib/xero-booking-edit-settlement");
      statusSync = await import("@/lib/card-refund-status-sync");

      await deleteFixtures();
      await prisma.member.create({
        data: { id: MEMBER_ID, email: `${MEMBER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Group", lastName: "Proof", ageTier: "ADULT" },
      });
      await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 3653 Lodge", slug: P } });
      await prisma.cancellationPolicy.create({ data: { lodgeId: LODGE_ID, daysBeforeStay: 0, refundPercentage: 100, fixedFeeCents: 0 } });
      const booking = { memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, totalPriceCents: CHILD_CENTS, finalPriceCents: CHILD_CENTS };
      await prisma.booking.create({ data: { ...booking, id: ORGANISER_BOOKING, status: "PAID" } });
      await prisma.groupBooking.create({
        data: { id: GROUP_ID, organiserBookingId: ORGANISER_BOOKING, organiserMemberId: MEMBER_ID, joinCode: P, paymentMode: "ORGANISER_PAYS" },
      });
      await prisma.groupBookingSettlement.create({
        data: { id: SETTLEMENT_ID, groupBookingId: GROUP_ID, stripePaymentIntentId: PI, source: "STRIPE", amountCents: COMBINED_CENTS, status: "SUCCEEDED" },
      });
      for (const [index, id] of CHILDREN.entries()) {
        await prisma.booking.create({ data: { ...booking, id, status: "PAID", parentBookingId: ORGANISER_BOOKING, organiserSettled: true } });
        await prisma.payment.create({
          data: { id: PAYMENTS[index]!, bookingId: id, amountCents: CHILD_CENTS, source: "STRIPE", status: "SUCCEEDED" },
        });
      }
      // Child 1 has an ISSUED invoice, so both credit-note roles can fire for it.
      await prisma.payment.update({ where: { id: PAYMENTS[0] }, data: { xeroInvoiceId: `${P}-inv-1` } });
      // Group B: 20000 captured, one 10000 child. Group C: 5000 and 5000.
      await createOneChildGroup(B, 20_000, 10_000, booking);
      await createOneChildGroup(C, 5_000, 5_000, booking);
      await createOneChildGroup(D, 10_000, 10_000, booking);
      await createOneChildGroup(E, 5_000, 5_000, booking);
      // F's combined payment holds less than its child's tier would return.
      await createOneChildGroup(F, 3_000, 5_000, booking);
      await createOneChildGroup(G, 5_000, 5_000, booking);
      await createOneChildGroup(H, 10_000, 10_000, booking);
      await createOneChildGroup(I, 5_000, 5_000, booking);
      await createOneChildGroup(J, 5_000, 5_000, booking);
      await createOneChildGroup(K, 5_000, 5_000, booking);
      await createOneChildGroup(L, 5_000, 5_000, booking);
      await createOneChildGroup(M, 5_000, 5_000, booking);
      await createOneChildGroup(N, 5_000, 5_000, booking);
      await createOneChildGroup(O, 5_000, 5_000, booking);
      await createOneChildGroup(R, 5_000, 5_000, booking);
      await createOneChildGroup(Q, 10_000, 7_000, booking);
      // Child 3: a pre-#3653 phantom - a mirror nothing backs.
      await prisma.payment.update({ where: { id: PAYMENTS[2] }, data: { refundedAmountCents: 1_000, status: "PARTIALLY_REFUNDED" } });
    });

    afterAll(async () => {
      if (!prisma) return;
      await deleteFixtures();
    });

    it("records a reduction's refund against the child before its mirror, note and settlement move - once", async () => {
      const debt = await reserveReduction(0, `${P}-mod-1`, 1_500);
      expect(debt?.amountCents).toBe(1_500);

      // The edit door's own Xero dispatch, with exactly what the batch door
      // passes for this reduction against an ISSUED invoice. It raises no
      // modification note: the executor's refund note is the one.
      await xeroEdit.queueXeroBookingEditSettlement({
        bookingId: CHILDREN[0]!,
        bookingModificationId: `${P}-mod-1`,
        hasIssuedXeroInvoice: true,
        originalPaymentStatus: "SUCCEEDED",
        priceDiffCents: -1_500,
        changeFeeCents: 0,
        datesChanged: false,
        guestIdentityChanged: false,
        settlementMethod: "card",
        refundedThroughStripe: true,
        organiserChildRefundOwnsCreditNote: true,
        settlementAmountCents: 1_500,
        createPrimaryInvoiceWhenMissing: false,
        requiresAdditionalStripePayment: false,
        additionalPaymentIntentId: null,
      });

      await run(debt!.id);

      const refunds = await prisma.paymentRefund.findMany({ where: { paymentId: PAYMENTS[0] } });
      expect(refunds).toHaveLength(1);
      expect(refunds[0]).toMatchObject({ amountCents: 1_500, stripePaymentIntentId: PI, paymentTransactionId: null });
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENTS[0] } })).toMatchObject({
        refundedAmountCents: 1_500,
        status: "PARTIALLY_REFUNDED",
      });
      expect((await settlement()).status).toBe("PARTIALLY_REFUNDED");
      expect((await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } })).status).toBe("SUCCEEDED");
      // ONE credit note for this refund, across BOTH link roles: the refund
      // note on the payment, and none on the modification.
      const notes = await prisma.xeroSyncOperation.findMany({
        where: {
          entityType: "CREDIT_NOTE",
          OR: [
            { localModel: "Payment", localId: PAYMENTS[0] },
            { localModel: "BookingModification", localId: `${P}-mod-1` },
          ],
        },
      });
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({ localModel: "Payment" });

      // A replay (a second worker, a re-delivered claim) records nothing again.
      const callsBefore = stripe.calls;
      await run(debt!.id);
      expect(stripe.calls).toBe(callsBefore); // attempt 2 found Stripe's refund by its key
      expect(await prisma.paymentRefund.count({ where: { paymentId: PAYMENTS[0] } })).toBe(1);
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENTS[0] } })).refundedAmountCents).toBe(1_500);
      expect(await prisma.xeroSyncOperation.count({ where: { localModel: "Payment", localId: PAYMENTS[0], entityType: "CREDIT_NOTE" } })).toBe(1);

      // Made on its first attempt, so nothing was recovered and nothing says so.
      expect(await settledAuditCount({ action: "booking.payment.refund_recovered", targetId: CHILDREN[0]! })).toBe(0);
    });

    it("converges an ambiguous Stripe answer on the one refund Stripe made, and keeps a failed call owed", async () => {
      const debt = await reserveReduction(0, `${P}-mod-2`, 3_000);

      stripe.failNextCall();
      await expect(run(debt!.id)).rejects.toThrow("Stripe is unavailable");
      expect(await prisma.paymentRefund.count({ where: { paymentId: PAYMENTS[0] } })).toBe(1);
      expect((await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } })).status).toBe("PROCESSING");

      stripe.loseNextResponse();
      await expect(run(debt!.id)).rejects.toThrow("timed out");
      expect(await prisma.paymentRefund.count({ where: { paymentId: PAYMENTS[0] } })).toBe(1);

      const callsBefore = stripe.calls;
      await run(debt!.id);
      expect(stripe.calls).toBe(callsBefore);
      expect([...stripe.byKey.keys()].filter((key) => key.endsWith(`${P}-mod-2`))).toHaveLength(1);
      expect(await prisma.paymentRefund.count({ where: { paymentId: PAYMENTS[0] } })).toBe(2);
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENTS[0] } })).toMatchObject({
        refundedAmountCents: 4_500,
        status: "REFUNDED",
      });

      // Fix round: the refund an earlier attempt failed to make is audited as
      // recovered - once, and only for the refund that needed recovering (the
      // first test's refund was made on its first attempt). The writer is
      // fire-and-forget, so the count is read once it has settled.
      const recovered = { action: "booking.payment.refund_recovered", targetId: CHILDREN[0]! };
      expect(await settledAuditCount(recovered)).toBe(1);
      const rows = await prisma.auditLog.findMany({ where: recovered });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ category: "booking", entityType: "Booking", entityId: CHILDREN[0] });
    });

    it("refuses a reduction the child's payment can no longer cover, before the edit commits", async () => {
      await expect(reserveReduction(0, `${P}-mod-3`, 1)).rejects.toBeInstanceOf(core.OrganiserChildRefundRefusedError);
      expect(await prisma.paymentRecoveryOperation.count({ where: { idempotencyKey: { endsWith: `${P}-mod-3` } } })).toBe(0);
    });

    it("lets only one of two racing reductions reserve the same captured cents", async () => {
      const results = await Promise.allSettled([
        reserveReduction(1, `${P}-race-a`, 3_000),
        reserveReduction(1, `${P}-race-b`, 3_000),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const refused = results.find((result) => result.status === "rejected");
      expect((refused as PromiseRejectedResult).reason).toBeInstanceOf(core.OrganiserChildRefundRefusedError);
      // The winner stays owed - not executed yet - for the cancellation below.
    });

    it("plans a cancellation from what remains after refunds made AND owed, and freezes it", async () => {
      const plan = await core.planOrganiserCancelChildRefunds({
        settlementId: SETTLEMENT_ID,
        organiserBookingId: ORGANISER_BOOKING,
        activeChildStatuses: ["PAYMENT_PENDING", "CONFIRMED", "PAID"],
        daysUntilCheckIn: 300,
        policy: [{ daysBeforeStay: 0, refundPercentage: 50, creditRefundPercentage: 50, fixedFeeCents: 0, creditFixedFeeCents: 0 }],
      });
      // A 50% tier. Child 1 is fully refunded, so it gets nothing. Child 2 has
      // 3000 owed of 4500: 50% of the 1500 that remains is 750 (never 50% of
      // the 4500 paid). Child 3 is the phantom - 1000 already off its mirror -
      // so 50% of 3500 is 1750, clamped to the 750 the combined payment still
      // holds (9000 - 4500 refunded - 3000 owed - 750 just reserved).
      expect(Object.fromEntries(plan)).toEqual({ [CHILDREN[1]!]: 750, [CHILDREN[2]!]: 750 });
      expect((await settlement()).refundPlan).toEqual({
        perChildRefunds: { [CHILDREN[1]!]: 750, [CHILDREN[2]!]: 750 },
      });

      const again = await core.planOrganiserCancelChildRefunds({
        settlementId: SETTLEMENT_ID,
        organiserBookingId: ORGANISER_BOOKING,
        activeChildStatuses: ["PAYMENT_PENDING", "CONFIRMED", "PAID"],
        daysUntilCheckIn: 1,
        policy: [{ daysBeforeStay: 0, refundPercentage: 0, creditRefundPercentage: 0, fixedFeeCents: 0, creditFixedFeeCents: 0 }],
      });
      expect(Object.fromEntries(again)).toEqual({ [CHILDREN[1]!]: 750, [CHILDREN[2]!]: 750 });
    });

    /**
     * ALP-1060 (`INV-PAY-117`, `INV-PAY-150`): $20 of the joiner's $70 payment is a capture on an intent it
     * superseded, still owned by its own refund row. The organiser's cancel plans the child's refund past it, read
     * under its lock(1) (`readCardPlanHeldBack`, the superseded part alone: `cancelCashHeldBackCents`), so 100% of the
     * $50 that is the booking's, never of $70.
     *
     * MUTATION: drop `heldBackCents` from the base in `planOrganiserCancelChildRefunds` and the debt is 7000.
     */
    it("ALP-1060: plans a child's cancellation past a live superseded capture on its payment", async () => {
      const supersededTxn = `${P}-q-txn-superseded`;
      const supersededIntent = "pi_race_3653_q_superseded";
      await prisma.paymentTransaction.create({
        data: { id: supersededTxn, paymentId: Q.payment, kind: "PRIMARY", source: "STRIPE", stripePaymentIntentId: supersededIntent, amountCents: 2_000, status: "SUCCEEDED" },
      });
      const { buildOrganiserChildCancellationRefundKey, buildSupersededPaymentRefundRecoveryIdempotencyKey } = await import("@/lib/payment-recovery-keys");
      await prisma.paymentRecoveryOperation.create({
        data: {
          type: "REFUND_SUPERSEDED_PAYMENT", status: "PENDING", bookingId: Q.child, paymentId: Q.payment, paymentTransactionId: supersededTxn, paymentIntentId: supersededIntent,
          amountCents: 2_000, idempotencyKey: buildSupersededPaymentRefundRecoveryIdempotencyKey(supersededTxn, supersededIntent), nextRetryAt: new Date("2099-01-01T00:00:00.000Z"),
        },
      });

      const plan = await core.planOrganiserCancelChildRefunds({
        settlementId: Q.settlement,
        organiserBookingId: Q.organiser,
        activeChildStatuses: ["PAYMENT_PENDING", "CONFIRMED", "PAID"],
        daysUntilCheckIn: 300,
        policy: [{ daysBeforeStay: 0, refundPercentage: 100, creditRefundPercentage: 100, fixedFeeCents: 0, creditFixedFeeCents: 0 }],
      });

      expect(Object.fromEntries(plan)).toEqual({ [Q.child]: 5_000 });
      const debt = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { idempotencyKey: buildOrganiserChildCancellationRefundKey(Q.settlement, Q.child) } });
      expect(debt.amountCents).toBe(5_000);
    });

    it("runs every owed debt to completion without exceeding the combined capture", async () => {
      const owed = await prisma.paymentRecoveryOperation.findMany({
        where: { bookingId: { in: CHILDREN }, status: { not: "SUCCEEDED" } },
      });
      for (const debt of owed) await run(debt.id);

      const total = await prisma.paymentRefund.aggregate({ where: { stripePaymentIntentId: PI }, _sum: { amountCents: true } });
      expect(total._sum.amountCents).toBe(COMBINED_CENTS);
      expect((await settlement()).status).toBe("REFUNDED");
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: PAYMENTS[1] } })).toMatchObject({
        refundedAmountCents: 3_750,
        status: "PARTIALLY_REFUNDED",
      });
    });

    it("lists the mirror Stripe does not back, and only that one", async () => {
      const findings = (await audit.findUnbackedOrganiserChildRefundMirrors(prisma)).filter((row) =>
        CHILDREN.includes(row.bookingId),
      );
      expect(findings).toEqual([
        expect.objectContaining({ bookingId: CHILDREN[2], classification: "unbacked", unexplainedCents: 1_000 }),
      ]);
    });

    it("a cancellation's restore is never joiner account credit, written before the marker (8 Jul 2026) or after; credit minted beside it still is", async () => {
      const { child, payment } = B;
      // The suite's clock is frozen at 1 Jul 2026: a restore dated now is one from before the marker.
      const restore = { memberId: MEMBER_ID, sourceBookingId: child, type: "CANCELLATION_REFUND" as const, amountCents: 1_000, createdAt: new Date(), description: `${RESTORED_CREDIT_PREFIX} ${child}` };
      const found = async () => {
        const before = await moneyOutsideLedgerSnapshot(prisma, MEMBER_ID, child);
        const finding = (await audit.findUnbackedOrganiserChildRefundMirrors(prisma)).find((row) => row.bookingId === child);
        // A report: it moved no credit, payment, refund or Xero row.
        expect(await moneyOutsideLedgerSnapshot(prisma, MEMBER_ID, child)).toEqual(before);
        return finding;
      };
      await prisma.payment.update({ where: { id: payment }, data: { refundedAmountCents: 1_000 } });
      try {
        const unmarked = await prisma.memberCredit.create({ data: restore });
        expect(unmarked.restoredFromBookingId).toBeNull();
        expect(await found()).toMatchObject({ classification: "unbacked", accountCreditCents: 0, unexplainedCents: 1_000 });

        await prisma.memberCredit.update({ where: { id: unmarked.id }, data: { restoredFromBookingId: child } });
        expect(await found()).toMatchObject({ classification: "unbacked", accountCreditCents: 0, unexplainedCents: 1_000 });

        // The same booking, type and marker-less shape, but not a restore: it explains the mirror.
        await prisma.memberCredit.update({ where: { id: unmarked.id }, data: { restoredFromBookingId: null } });
        await prisma.memberCredit.create({ data: { ...restore, description: "Cancellation refund to account" } });
        expect(await found()).toMatchObject({ classification: "joiner-account-credit", accountCreditCents: 1_000, unexplainedCents: 0 });
      } finally {
        await prisma.memberCredit.deleteMany({ where: { sourceBookingId: child } });
        await prisma.payment.update({ where: { id: payment }, data: { refundedAmountCents: 0 } });
      }
    });

    it("never re-promises refunded money once a reconcile or a stale Xero repair zeroes the mirror (10000 / 4000 / -> 0)", async () => {
      const target = { settlementId: B.settlement, pi: B.pi, childId: B.child, paymentId: B.payment };
      const first = await reserveFor(target, `${P}-b-mod-1`, 4_000);
      await run(first!.id);
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: B.payment } })).refundedAmountCents).toBe(4_000);

      // What `reconcilePaymentAggregates` writes for a child once an ask gave it
      // a transaction row (the +1000 the edit door now refuses), and what a
      // stale inbound Xero repair can write as an absolute figure: a mirror
      // that forgot the 4000.
      await prisma.payment.update({ where: { id: B.payment }, data: { refundedAmountCents: 0, status: "SUCCEEDED" } });

      // 6000 remains of the child's payment, whatever the mirror says.
      await expect(reserveFor(target, `${P}-b-mod-2`, 7_000)).rejects.toBeInstanceOf(core.OrganiserChildRefundRefusedError);

      const plan = await core.planOrganiserCancelChildRefunds({
        settlementId: B.settlement,
        organiserBookingId: B.organiser,
        activeChildStatuses: ["PAYMENT_PENDING", "CONFIRMED", "PAID"],
        daysUntilCheckIn: 300,
        policy: [{ daysBeforeStay: 0, refundPercentage: 100, creditRefundPercentage: 100, fixedFeeCents: 0, creditFixedFeeCents: 0 }],
      });
      expect(Object.fromEntries(plan)).toEqual({ [B.child]: 6_000 });

      const owed = await prisma.paymentRecoveryOperation.findMany({ where: { bookingId: B.child, status: { not: "SUCCEEDED" } } });
      for (const debt of owed) await run(debt.id);
      const total = await prisma.paymentRefund.aggregate({ where: { stripePaymentIntentId: B.pi }, _sum: { amountCents: true } });
      expect(total._sum.amountCents).toBe(10_000); // the child's whole payment, never more
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: B.payment } })).toMatchObject({
        refundedAmountCents: 10_000,
        status: "REFUNDED",
      });
    });

    it("takes back a refund Stripe accepted as pending and then failed, and keeps it owed", async () => {
      const target = { settlementId: C.settlement, pi: C.pi, childId: C.child, paymentId: C.payment };
      stripe.pendNextRefund();
      const debt = await reserveFor(target, `${P}-c-mod-1`, 2_000);
      const refundId = await run(debt!.id);

      expect(await prisma.paymentRefund.findUniqueOrThrow({ where: { stripeRefundId: refundId } })).toMatchObject({ status: "pending" });
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: C.payment } })).refundedAmountCents).toBe(2_000);
      expect((await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: C.settlement } })).status).toBe("PARTIALLY_REFUNDED");

      // Nothing has changed at Stripe yet: the sweep leaves it alone.
      await readBack.reconcilePendingOrganiserChildRefunds(stripe);
      expect((await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } })).status).toBe("SUCCEEDED");

      stripe.setStatus(refundId, "failed");
      const swept = await readBack.reconcilePendingOrganiserChildRefunds(stripe);
      expect(swept.reversed).toBe(1);

      expect(await prisma.paymentRefund.findUniqueOrThrow({ where: { stripeRefundId: refundId } })).toMatchObject({ status: "failed" });
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: C.payment } })).toMatchObject({
        refundedAmountCents: 0,
        status: "SUCCEEDED",
      });
      expect((await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: C.settlement } })).status).toBe("SUCCEEDED");
      const reopened = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } });
      expect(reopened).toMatchObject({ status: "PENDING", attempts: 0, succeededAt: null });
      // Fix round 2 (F2): not due again until Stripe has forgotten the key, so
      // no retry is spent on the original response inside its window.
      const refundCreatedMs = (await stripe.retrieveRefund(refundId)).created * 1000;
      expect(reopened.nextRetryAt!.getTime()).toBeGreaterThan(refundCreatedMs + 24 * 60 * 60 * 1000);

      // Still spoken for: 5000 captured, 2000 owed again, so 4000 cannot fit.
      await expect(reserveFor(target, `${P}-c-mod-2`, 4_000)).rejects.toBeInstanceOf(core.OrganiserChildRefundRefusedError);

      // A replay inside Stripe's key window is answered with the ORIGINAL
      // `pending` response; the refund row knows it failed, so the debt stays
      // owed and nothing is recorded twice. A second sweep finds nothing left
      // to take back.
      await expect(run(debt!.id)).rejects.toThrow("is recorded as failed");
      expect(await prisma.paymentRefund.count({ where: { paymentId: C.payment } })).toBe(1);
      expect((await readBack.reconcilePendingOrganiserChildRefunds(stripe)).reversed).toBe(0);
    });

    it("audits a reopened refund as recovered when a later attempt makes it, though the reopen restarted its attempts (final fix round)", async () => {
      const target = { settlementId: G.settlement, pi: G.pi, childId: G.child, paymentId: G.payment };
      stripe.pendNextRefund();
      const debt = await reserveFor(target, `${P}-g-mod-1`, 2_000);
      const failedRefundId = await run(debt!.id);
      stripe.setStatus(failedRefundId, "failed");
      expect((await readBack.reconcilePendingOrganiserChildRefunds(stripe)).reversed).toBe(1);

      // The reopen restarts the retry budget, and says durably that it reopened.
      const reopened = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } });
      expect(reopened).toMatchObject({ status: "PENDING", attempts: 0 });
      expect(core.organiserChildRefundWasReopened(reopened.allocationPlan)).toBe(true);
      expect(reopened.allocationPlan).toEqual([
        { paymentTransactionId: reopened.idempotencyKey, amountCents: 2_000, reopenedAfterRefundId: failedRefundId },
      ]);

      // Past Stripe's key window, the first attempt after the reopen makes the
      // refund: attempt 1, so only the marker can say an earlier one failed.
      forgetKey(reopened.idempotencyKey);
      const madeRefundId = await run(debt!.id);
      expect(madeRefundId).not.toBe(failedRefundId);
      expect(await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } })).toMatchObject({
        status: "SUCCEEDED",
        attempts: 1,
      });
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: G.payment } })).refundedAmountCents).toBe(2_000);

      const recovered = { action: "booking.payment.refund_recovered", targetId: G.child };
      expect(await settledAuditCount(recovered)).toBe(1);
      const [row] = await prisma.auditLog.findMany({ where: recovered });
      expect(row!.metadata).toMatchObject({ attempts: 1, reopened: true, stripeRefundId: madeRefundId });
    });

    describe("a refund Stripe failed after it was recorded, seen by the refund-failed webhook (ALP-889)", () => {
      /** What a failure's record touches, to prove a replay or a losing writer adds nothing. */
      async function moneyState(group: typeof I, debtId: string) {
        return {
          payment: await prisma.payment.findUniqueOrThrow({ where: { id: group.payment } }),
          settlement: await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: group.settlement } }),
          debt: await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debtId } }),
          refunds: await prisma.paymentRefund.findMany({ where: { paymentId: group.payment }, orderBy: { stripeRefundId: "asc" } }),
          ledgerLines: await prisma.bookingLedgerLine.count({ where: { bookingId: group.child } }),
        };
      }

      /** The amounts of the ledger lines anchored on one refund's row, lowest first. */
      async function refundLedgerAmounts(stripeRefundId: string) {
        const refundRow = await prisma.paymentRefund.findUniqueOrThrow({ where: { stripeRefundId }, select: { id: true } });
        const lines = await prisma.bookingLedgerLine.findMany({ where: { anchorId: refundRow.id }, select: { amountCents: true } });
        return lines.map((line) => line.amountCents).sort((a, b) => a - b);
      }

      /** Until `count` sessions wait on a lock `pid` holds. */
      async function untilQueuedBehind(pid: number, count: number) {
        const started = process.hrtime.bigint();
        for (;;) {
          const rows = await prisma.$queryRaw<Array<{ queued: number }>>`
            SELECT COUNT(*)::int AS "queued" FROM pg_stat_activity
            WHERE datname = current_database() AND ${pid}::int = ANY(pg_blocking_pids(pid))`;
          if ((rows[0]?.queued ?? 0) >= count) return;
          if (realElapsedMs(started) > 10_000) throw new Error(`Only ${rows[0]?.queued ?? 0} sessions queued behind lock(1)`);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }

      it("takes a refund recorded succeeded back out and reopens its debt, once, and a replay writes nothing more", async () => {
        const target = { settlementId: I.settlement, pi: I.pi, childId: I.child, paymentId: I.payment };
        const debt = await reserveFor(target, `${P}-i-mod-1`, 2_000);
        const refundId = await run(debt!.id);
        expect(await prisma.paymentRefund.findUniqueOrThrow({ where: { stripeRefundId: refundId } })).toMatchObject({ status: "succeeded" });
        expect((await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } })).status).toBe("SUCCEEDED");
        // The refund's own ledger line, posted with its row.
        const posted = await refundLedgerAmounts(refundId);
        expect(posted).toHaveLength(1);
        expect(Math.abs(posted[0]!)).toBe(2_000);

        // Stripe fails it later. The cron reads back only a pending refund, so
        // it is the webhook's alone.
        stripe.setStatus(refundId, "failed");
        await readBack.reconcilePendingOrganiserChildRefunds(stripe);
        expect((await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } })).status).toBe("SUCCEEDED");
        const event = await stripe.retrieveRefund(refundId);
        expect(await statusSync.recordRefusedCardRefund(event)).toBe("recorded");

        expect(await prisma.paymentRefund.findUniqueOrThrow({ where: { stripeRefundId: refundId } })).toMatchObject({ status: "failed" });
        expect(await prisma.payment.findUniqueOrThrow({ where: { id: I.payment } })).toMatchObject({ refundedAmountCents: 0, status: "SUCCEEDED" });
        expect((await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: I.settlement } })).status).toBe("SUCCEEDED");
        // The ledger line is reversed with the row, not only the mirror: the
        // posted line and its equal and opposite reversal.
        expect(await refundLedgerAmounts(refundId)).toEqual([-2_000, 2_000]);
        const reopened = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } });
        expect(reopened).toMatchObject({ status: "PENDING", attempts: 0, succeededAt: null });
        expect(core.organiserChildRefundWasReopened(reopened.allocationPlan)).toBe(true);
        // Not due until Stripe has forgotten the key (INV-PAY-114).
        expect(reopened.nextRetryAt!.getTime()).toBeGreaterThan(event.created * 1000 + 24 * 60 * 60 * 1000);
        // Owed again, so spoken for: 5000 captured, 2000 owed, 4000 cannot fit.
        await expect(reserveFor(target, `${P}-i-mod-2`, 4_000)).rejects.toBeInstanceOf(core.OrganiserChildRefundRefusedError);

        // Stripe sends the event again: the row already holds the failure.
        const before = await moneyState(I, debt!.id);
        expect(await statusSync.recordRefusedCardRefund(event)).toBe("recorded");
        expect(await moneyState(I, debt!.id)).toEqual(before);
      });

      it("the webhook and the cron's read-back at once take a failed refund back out once: the first through the lock wins the claim, the other's claim loses and writes nothing", async () => {
        const target = { settlementId: J.settlement, pi: J.pi, childId: J.child, paymentId: J.payment };
        // 1000 made, then 2000 answered pending: a mirror of 3000, so a second
        // reversal of the 2000 would show as 0 rather than 1000.
        const made = await reserveFor(target, `${P}-j-mod-1`, 1_000);
        await run(made!.id);
        stripe.pendNextRefund();
        const debt = await reserveFor(target, `${P}-j-mod-2`, 2_000);
        const refundId = await run(debt!.id);
        expect((await prisma.payment.findUniqueOrThrow({ where: { id: J.payment } })).refundedAmountCents).toBe(3_000);
        stripe.setStatus(refundId, "failed");
        const event = await stripe.retrieveRefund(refundId);
        // J's is the only refund the cron reads back, so the two sessions the
        // barrier counts are this failure's webhook and cron, nothing earlier's.
        expect(
          await prisma.paymentRefund.findMany({
            where: { paymentTransactionId: null, status: { notIn: ["failed", "canceled", "succeeded"] }, payment: { booking: { organiserSettled: true } } },
            select: { stripeRefundId: true },
          }),
        ).toEqual([{ stripeRefundId: refundId }]);

        // The barrier: a session holds lock(1), and signals once it does, until
        // both writers queue behind it, so they contend rather than run in turn.
        let holderPid = 0;
        let releaseHolder!: () => void;
        const held = new Promise<void>((resolve) => {
          releaseHolder = resolve;
        });
        let signalLocked!: () => void;
        const locked = new Promise<void>((resolve) => {
          signalLocked = resolve;
        });
        const holder = prisma.$transaction(
          async (tx) => {
            const rows = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
            holderPid = rows[0]?.pid ?? 0;
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
            signalLocked();
            await held;
          },
          { timeout: 20_000 },
        );
        await locked;
        const both = Promise.all([readBack.reconcilePendingOrganiserChildRefunds(stripe), statusSync.recordRefusedCardRefund(event)]);
        try {
          await untilQueuedBehind(holderPid, 2);
        } finally {
          // Released even when the queue never forms, so no later proof waits on it.
          releaseHolder();
          await holder;
        }
        const [swept, webhook] = await both;
        expect(webhook).toBe("recorded");
        expect(swept.reversed).toBeLessThanOrEqual(1);

        expect(await prisma.paymentRefund.findUniqueOrThrow({ where: { stripeRefundId: refundId } })).toMatchObject({ status: "failed" });
        expect(await prisma.payment.findUniqueOrThrow({ where: { id: J.payment } })).toMatchObject({ refundedAmountCents: 1_000, status: "PARTIALLY_REFUNDED" });
        expect((await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: J.settlement } })).status).toBe("PARTIALLY_REFUNDED");
        expect(await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } })).toMatchObject({ status: "PENDING", attempts: 0 });
        expect((await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: made!.id } })).status).toBe("SUCCEEDED");

        // Nothing is left for either to take back out.
        const after = await moneyState(J, debt!.id);
        expect((await readBack.reconcilePendingOrganiserChildRefunds(stripe)).reversed).toBe(0);
        expect(await statusSync.recordRefusedCardRefund(event)).toBe("recorded");
        expect(await moneyState(J, debt!.id)).toEqual(after);
      });

      it("a refusal first seen with no row, whose row the executor's record writes while the webhook waits on lock(1), is taken back out and its debt reopened once (ALP-889 final round, L2)", async () => {
        const target = { settlementId: O.settlement, pi: O.pi, childId: O.child, paymentId: O.payment };
        const debt = await reserveFor(target, `${P}-o-mod-1`, 2_000);

        // The barrier, as in the race above: a session holds lock(1) until
        // both writers queue behind it.
        let holderPid = 0;
        let releaseHolder!: () => void;
        const held = new Promise<void>((resolve) => {
          releaseHolder = resolve;
        });
        let signalLocked!: () => void;
        const locked = new Promise<void>((resolve) => {
          signalLocked = resolve;
        });
        const holder = prisma.$transaction(
          async (tx) => {
            const rows = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
            holderPid = rows[0]?.pid ?? 0;
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
            signalLocked();
            await held;
          },
          { timeout: 20_000 },
        );
        await locked;
        let recorded: Promise<string> | undefined;
        let webhook: Promise<string> | undefined;
        try {
          // The executor has Stripe's `succeeded` answer and waits to record it.
          recorded = run(debt!.id);
          await untilQueuedBehind(holderPid, 1);
          const refundId = stripe.byKey.get(debt!.idempotencyKey)!.id;
          // Stripe then fails it, and the webhook sees no row yet: it takes the
          // first-seen route and queues second.
          expect(await prisma.paymentRefund.count({ where: { stripeRefundId: refundId } })).toBe(0);
          stripe.setStatus(refundId, "failed");
          webhook = statusSync.recordRefusedCardRefund(await stripe.retrieveRefund(refundId));
          await untilQueuedBehind(holderPid, 2);
        } finally {
          // Released even when the queue never forms, so no later proof waits on it.
          releaseHolder();
          await holder;
        }
        const refundId = await recorded!;
        expect(await webhook!).toBe("recorded");

        // The record went first, so under the lock the webhook found the row
        // counted: taken back out once, and the debt owed again.
        expect(await prisma.paymentRefund.findUniqueOrThrow({ where: { stripeRefundId: refundId } })).toMatchObject({ status: "failed" });
        expect(await prisma.payment.findUniqueOrThrow({ where: { id: O.payment } })).toMatchObject({ refundedAmountCents: 0, status: "SUCCEEDED" });
        expect((await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: O.settlement } })).status).toBe("SUCCEEDED");
        expect(await refundLedgerAmounts(refundId)).toEqual([-2_000, 2_000]);
        const reopened = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } });
        expect(reopened).toMatchObject({ status: "PENDING", attempts: 0, succeededAt: null });
        expect(core.organiserChildRefundWasReopened(reopened.allocationPlan)).toBe(true);

        // Once: the event again changes nothing.
        const after = await moneyState(O, debt!.id);
        expect(await statusSync.recordRefusedCardRefund(await stripe.retrieveRefund(refundId))).toBe("recorded");
        expect(await moneyState(O, debt!.id)).toEqual(after);
      });
    });

    it("a reopened debt whose retried refund Stripe also fails late is raised dead, once, with one finance alert, and listed as a dead per-joiner row (ALP-889, INV-PAY-114)", async () => {
      const target = { settlementId: L.settlement, pi: L.pi, childId: L.child, paymentId: L.payment };
      const debt = await reserveFor(target, `${P}-l-mod-1`, 2_000);
      const firstRefundId = await run(debt!.id);
      // The first late failure reopens the debt, with a fresh budget.
      stripe.setStatus(firstRefundId, "failed");
      expect(await statusSync.recordRefusedCardRefund(await stripe.retrieveRefund(firstRefundId))).toBe("recorded");
      const reopened = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } });
      expect(reopened).toMatchObject({ status: "PENDING", attempts: 0 });
      expect(core.organiserChildRefundWasReopened(reopened.allocationPlan)).toBe(true);

      // Past Stripe's key window the retry is accepted: the debt reads as made.
      forgetKey(reopened.idempotencyKey);
      const secondRefundId = await run(debt!.id);
      expect(secondRefundId).not.toBe(firstRefundId);
      expect(await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } })).toMatchObject({ status: "SUCCEEDED", attempts: 1 });
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: L.payment } })).refundedAmountCents).toBe(2_000);

      // Stripe fails that one late too. Not reopened again: dead, for an officer.
      const paymentRecovery = await import("@/lib/payment-recovery");
      const alert = vi.spyOn(paymentRecovery, "alertExhaustedPaymentRecoveryOperation").mockResolvedValue(undefined);
      try {
        stripe.setStatus(secondRefundId, "failed");
        const event = await stripe.retrieveRefund(secondRefundId);
        expect(await statusSync.recordRefusedCardRefund(event)).toBe("recorded");

        // Taken back out, as any failed refund is.
        expect(await prisma.paymentRefund.findUniqueOrThrow({ where: { stripeRefundId: secondRefundId } })).toMatchObject({ status: "failed" });
        expect(await prisma.payment.findUniqueOrThrow({ where: { id: L.payment } })).toMatchObject({ refundedAmountCents: 0, status: "SUCCEEDED" });
        expect((await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: L.settlement } })).status).toBe("SUCCEEDED");

        // Dead by the one route to FAILED: at the ceiling, never claimable again.
        const dead = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } });
        const { MAX_PAYMENT_RECOVERY_ATTEMPTS } = await import("@/lib/payment-recovery-constants");
        expect(dead).toMatchObject({ status: "FAILED", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null, succeededAt: null, processingStartedAt: null });
        expect(dead.lastError).toContain(`Stripe accepted retried refund ${secondRefundId}`);
        expect(dead.lastError).toContain("later reported it failed too");
        // The reopen's marker still names the FIRST failed refund.
        expect(dead.allocationPlan).toEqual(reopened.allocationPlan);
        // The finance alert the route gives, once, for the debt as it was read.
        expect(alert).toHaveBeenCalledTimes(1);
        expect(alert.mock.calls[0]![0]).toMatchObject({ id: debt!.id });
        expect(alert.mock.calls[0]![1]).toBe(dead.lastError);

        // Listed on Stuck States as a dead per-joiner row, for its full amount.
        const { listDeadCardRefunds } = await import("@/lib/card-refund-paid-another-way");
        const listed = (await listDeadCardRefunds()).filter((entry) => entry.operationId === debt!.id);
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({ settleKind: "organiser-child", bookingId: L.child });
        // Still owed, so still spoken for: 5000 captured, 2000 dead, 4000 cannot fit.
        await expect(reserveFor(target, `${P}-l-mod-2`, 4_000)).rejects.toBeInstanceOf(core.OrganiserChildRefundRefusedError);

        // Once: the event again, and the cron's read-back, change nothing and alert nobody.
        const before = {
          debt: dead,
          payment: await prisma.payment.findUniqueOrThrow({ where: { id: L.payment } }),
          refunds: await prisma.paymentRefund.findMany({ where: { paymentId: L.payment }, orderBy: { stripeRefundId: "asc" } }),
          ledgerLines: await prisma.bookingLedgerLine.count({ where: { bookingId: L.child } }),
        };
        expect(await statusSync.recordRefusedCardRefund(event)).toBe("recorded");
        expect((await readBack.reconcilePendingOrganiserChildRefunds(stripe)).reversed).toBe(0);
        expect({
          debt: await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } }),
          payment: await prisma.payment.findUniqueOrThrow({ where: { id: L.payment } }),
          refunds: await prisma.paymentRefund.findMany({ where: { paymentId: L.payment }, orderBy: { stripeRefundId: "asc" } }),
          ledgerLines: await prisma.bookingLedgerLine.count({ where: { bookingId: L.child } }),
        }).toEqual(before);
        expect(alert).toHaveBeenCalledTimes(1);

        // Stuck States' "Try the card again" keeps the reopen's mark: its plan
        // helper copies every slice's fields, so the next late failure is dead
        // at once too. Written as `tryOrganiserChildCardRefundAgain` writes it.
        const { organiserChildRefundRearmedPlan, organiserChildRefundWasRearmed } = await import("@/lib/organiser-child-refund-rearm");
        const { rearmedPaymentRecoveryOperationData } = await import("@/lib/payment-recovery-constants");
        const rearmedAt = new Date();
        await prisma.paymentRecoveryOperation.update({
          where: { id: debt!.id },
          data: { ...rearmedPaymentRecoveryOperationData(rearmedAt), allocationPlan: organiserChildRefundRearmedPlan(dead.allocationPlan, rearmedAt) },
        });
        const rearmed = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } });
        expect(rearmed).toMatchObject({ status: "PENDING", attempts: 0 });
        expect(organiserChildRefundWasRearmed(rearmed.allocationPlan)).toBe(true);
        expect(core.organiserChildRefundWasReopened(rearmed.allocationPlan)).toBe(true);

        // The other order: a re-armed debt never reopened, whose refund Stripe
        // makes and then fails late. The reopen adds its mark to the re-armed
        // slice rather than writing a fresh one, so the recovery audit for the
        // retry still says an officer re-armed it. A second debt, as the first
        // is reopened already and would go dead (5000 captured, 2000 dead).
        const second = await reserveFor(target, `${P}-l-mod-3`, 1_000);
        const secondRearmedAt = new Date();
        await prisma.paymentRecoveryOperation.update({
          where: { id: second!.id },
          data: { ...rearmedPaymentRecoveryOperationData(secondRearmedAt), allocationPlan: organiserChildRefundRearmedPlan(second!.allocationPlan, secondRearmedAt) },
        });
        const rearmedRefundId = await run(second!.id);
        stripe.setStatus(rearmedRefundId, "failed");
        expect(await statusSync.recordRefusedCardRefund(await stripe.retrieveRefund(rearmedRefundId))).toBe("recorded");
        const reopenedRearmed = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: second!.id } });
        expect(reopenedRearmed).toMatchObject({ status: "PENDING", attempts: 0 });
        expect(core.organiserChildRefundWasReopened(reopenedRearmed.allocationPlan)).toBe(true);
        expect(organiserChildRefundWasRearmed(reopenedRearmed.allocationPlan)).toBe(true);

        forgetKey(reopenedRearmed.idempotencyKey);
        const recoveredRefundId = await run(second!.id);
        expect(recoveredRefundId).not.toBe(rearmedRefundId);
        const recovered = { action: "booking.payment.refund_recovered", targetId: L.child };
        await settledAuditCount(recovered);
        const audit = (await prisma.auditLog.findMany({ where: recovered })).find(
          (row) => (row.metadata as { stripeRefundId?: string } | null)?.stripeRefundId === recoveredRefundId,
        );
        expect(audit?.metadata).toMatchObject({ attempts: 1, reopened: true, rearmed: true });
        // A reopen is not a dead debt: no further alert.
        expect(alert).toHaveBeenCalledTimes(1);
      } finally {
        alert.mockRestore();
      }
    });

    it("a refusal that arrives before the refund's own row is written refused against its debt's payment, so Stripe's replayed first answer records nothing as paid (ALP-889)", async () => {
      const target = { settlementId: M.settlement, pi: M.pi, childId: M.child, paymentId: M.payment };
      const debt = await reserveFor(target, `${P}-m-mod-1`, 2_000);
      // Stripe makes the refund and answers `succeeded`; the worker dies
      // before recording it. Stripe then fails it, and says so first.
      stripe.loseNextResponse();
      await expect(run(debt!.id)).rejects.toThrow("timed out");
      const refundId = stripe.byKey.get(debt!.idempotencyKey)!.id;
      expect(await prisma.paymentRefund.count({ where: { paymentId: M.payment } })).toBe(0);
      stripe.setStatus(refundId, "failed");
      const event = await stripe.retrieveRefund(refundId);
      expect(event.metadata?.organiserChildRefundKey).toBe(debt!.idempotencyKey);
      const owedBefore = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } });

      // One whose key names a debt on a different card payment is not written.
      const elsewhere = { ...event, id: "re_race_3653_elsewhere", payment_intent: "pi_race_3653_not_this_one" } as Stripe.Refund;
      expect(await statusSync.recordRefusedCardRefund(elsewhere)).toBe("not-a-card-payment");
      expect(await prisma.paymentRefund.count({ where: { stripeRefundId: elsewhere.id } })).toBe(0);

      // The writer's own re-read under the locks: a key with no debt on this
      // payment writes nothing, whoever handed it the refund.
      const nobodys = { ...event, id: "re_race_3653_nobodys", metadata: { organiserChildRefundKey: `organiser_child_refund_mod_${P}-m-nobody` } } as Stripe.Refund;
      expect(await executor.recordOrganiserChildRefundStatus({ paymentId: M.payment, stripePaymentIntentId: M.pi }, nobodys, { refusedBeforeItsRow: true })).toBe(0);
      expect(await prisma.paymentRefund.count({ where: { paymentId: M.payment } })).toBe(0);

      expect(await statusSync.recordRefusedCardRefund(event)).toBe("recorded");
      // Written refused, against the debt's payment and the combined intent.
      expect(await prisma.paymentRefund.findUniqueOrThrow({ where: { stripeRefundId: refundId } })).toMatchObject({
        status: "failed",
        paymentId: M.payment,
        paymentTransactionId: null,
        stripePaymentIntentId: M.pi,
        amountCents: 2_000,
      });
      // Nothing was counted, so nothing is taken back out, and the debt is untouched.
      const untouched = async () => ({
        payment: await prisma.payment.findUniqueOrThrow({ where: { id: M.payment } }),
        settlement: await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: M.settlement } }),
        ledgerLines: await prisma.bookingLedgerLine.count({ where: { bookingId: M.child } }),
        notes: await prisma.xeroSyncOperation.count({ where: { localModel: "Payment", localId: M.payment } }),
        refundedEvents: await prisma.bookingEvent.count({ where: { bookingId: M.child, type: "REFUNDED" } }),
      });
      const nothingPaid = await untouched();
      expect(nothingPaid).toMatchObject({
        payment: { refundedAmountCents: 0, status: "SUCCEEDED" },
        settlement: { status: "SUCCEEDED" },
        ledgerLines: 0,
        notes: 0,
        refundedEvents: 0,
      });
      expect(await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } })).toEqual(owedBefore);

      // The retry inside Stripe's key window is answered with the ORIGINAL
      // `succeeded` response. The row already says refused: nothing is recorded
      // as paid, the debt stays owed, and the attempt is spent.
      const refundsAtStripe = stripe.byKey.size;
      await expect(run(debt!.id)).rejects.toThrow("is recorded as failed");
      expect(stripe.byKey.size).toBe(refundsAtStripe);
      expect(await untouched()).toEqual(nothingPaid);
      expect(await prisma.paymentRefund.findMany({ where: { paymentId: M.payment }, select: { stripeRefundId: true, status: true } })).toEqual([
        { stripeRefundId: refundId, status: "failed" },
      ]);
      expect(await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } })).toMatchObject({ status: "PROCESSING", attempts: 2, succeededAt: null });
      // Stripe sends the event again: the row already holds the refusal.
      expect(await statusSync.recordRefusedCardRefund(event)).toBe("recorded");
      expect(await untouched()).toEqual(nothingPaid);

      // Past the key window the debt asks again, and that refund is the one recorded.
      forgetKey(debt!.idempotencyKey);
      const madeRefundId = await run(debt!.id);
      expect(madeRefundId).not.toBe(refundId);
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: M.payment } })).toMatchObject({ refundedAmountCents: 2_000, status: "PARTIALLY_REFUNDED" });
      expect((await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } })).status).toBe("SUCCEEDED");
      expect((await prisma.paymentRefund.findUniqueOrThrow({ where: { stripeRefundId: refundId } })).status).toBe("failed");
    });

    it("a failed refund that names no debt is taken back out once by the webhook, and nothing is owed again (ALP-889)", async () => {
      const target = { settlementId: N.settlement, pi: N.pi, childId: N.child, paymentId: N.payment };
      // A keyed refund of 1000, made: the debt that must not move.
      const made = await reserveFor(target, `${P}-n-mod-1`, 1_000);
      await run(made!.id);
      // A refund of 1500 out of the combined payment that carries no debt's
      // key (the old whole-group refund's shape), recorded succeeded.
      const unkeyedId = "re_race_3653_unkeyed";
      await prisma.paymentRefund.create({
        data: { paymentId: N.payment, stripeRefundId: unkeyedId, stripePaymentIntentId: N.pi, stripeChargeId: "ch_race_3653", amountCents: 1_500, currency: "nzd", status: "succeeded" },
      });
      await prisma.payment.update({ where: { id: N.payment }, data: { refundedAmountCents: 2_500 } });
      const debtsBefore = await prisma.paymentRecoveryOperation.findMany({ where: { bookingId: N.child } });
      expect(debtsBefore).toHaveLength(1);

      const event = {
        id: unkeyedId,
        amount: 1_500,
        currency: "nzd",
        status: "failed",
        reason: null,
        created: 1_782_864_000,
        charge: "ch_race_3653",
        payment_intent: N.pi,
        metadata: {},
      } as unknown as Stripe.Refund;
      expect(await statusSync.recordRefusedCardRefund(event)).toBe("recorded");

      // Reversed: the row, the mirror, and the settlement still part refunded by the 1000.
      expect(await prisma.paymentRefund.findUniqueOrThrow({ where: { stripeRefundId: unkeyedId } })).toMatchObject({ status: "failed" });
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: N.payment } })).toMatchObject({ refundedAmountCents: 1_000, status: "PARTIALLY_REFUNDED" });
      expect((await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: N.settlement } })).status).toBe("PARTIALLY_REFUNDED");
      // Not owed again: no debt moved, and none was written.
      expect(await prisma.paymentRecoveryOperation.findMany({ where: { bookingId: N.child } })).toEqual(debtsBefore);

      // Once: the event again takes nothing more back out.
      expect(await statusSync.recordRefusedCardRefund(event)).toBe("recorded");
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: N.payment } })).refundedAmountCents).toBe(1_000);
      expect(await prisma.paymentRecoveryOperation.findMany({ where: { bookingId: N.child } })).toEqual(debtsBefore);
    });

    it("a joiner's refund answered \"none needed\" then failed by Stripe holds nothing back of the one sent again, and none needed is refused while it is owed (#6010, INV-ADDPAY-069)", async () => {
      const { readRefundCreditNoteGap } = await import("@/lib/xero-refund-credit-note-gap");
      const { answerVoidedCardRefundNote } = await import("@/lib/card-refund-void-answer");
      const target = { settlementId: R.settlement, pi: R.pi, childId: R.child, paymentId: R.payment };
      const refundNote = (id: string, amountCents: number, live = false) =>
        prisma.xeroObjectLink.create({
          data: {
            localModel: "Payment", localId: R.payment, xeroObjectType: "CREDIT_NOTE", xeroObjectId: id, xeroObjectNumber: `CN-${id}`, role: "REFUND_CREDIT_NOTE",
            active: live, metadata: { amountCents, status: live ? "AUTHORISED" : "VOIDED" },
          },
        });
      const gap = async () => {
        const { awaitingOfficerCents, noneNeededCents, cardNoteRaisableCents } = await readRefundCreditNoteGap(
          await prisma.payment.findUniqueOrThrow({ where: { id: R.payment }, select: { id: true, bookingId: true, refundedAmountCents: true } }),
        );
        return { awaitingOfficerCents, noneNeededCents, cardNoteRaisableCents };
      };
      const noneNeeded = (linkId: string, expectedHeldCents: number) =>
        answerVoidedCardRefundNote({ linkId, expectedHeldCents, actingMemberId: MEMBER_ID, answer: "none-needed", reason: "Settled by hand in Xero" });

      const first = await reserveFor(target, `${P}-r-mod-1`, 2_000);
      const firstRefundId = await run(first!.id);
      const link = await refundNote(`${P}-r-note-1`, 2_000);
      await noneNeeded(link.id, 2_000);
      expect(await gap()).toEqual({ awaitingOfficerCents: 0, noneNeededCents: 2_000, cardNoteRaisableCents: 0 });

      // Its only refund fails, so the answer covers nothing now.
      stripe.setStatus(firstRefundId, "failed");
      expect(await statusSync.recordRefusedCardRefund(await stripe.retrieveRefund(firstRefundId))).toBe("recorded");

      // A second refund, part noted and part on a voided note, while the first is still owed.
      await run((await reserveFor(target, `${P}-r-mod-2`, 3_000))!.id);
      await refundNote(`${P}-r-note-2`, 1_000, true);
      const second = await refundNote(`${P}-r-note-3`, 2_000);
      expect(await gap()).toEqual({ awaitingOfficerCents: 2_000, noneNeededCents: 0, cardNoteRaisableCents: 0 });
      await expect(noneNeeded(second.id, 2_000)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("A card refund on this payment failed, so the amount waiting on this credit note can still change") });

      // Sent again, it is raised a note of its own, and the second may be answered.
      forgetKey(first!.idempotencyKey);
      await run(first!.id);
      expect(await gap()).toEqual({ awaitingOfficerCents: 2_000, noneNeededCents: 0, cardNoteRaisableCents: 2_000 });
      await noneNeeded(second.id, 2_000);
      expect(await gap()).toEqual({ awaitingOfficerCents: 0, noneNeededCents: 2_000, cardNoteRaisableCents: 2_000 });
    });

    it("a refund that fails beside a \"Paid another way\" close is taken back out but its debt stays closed, never sent again (ALP-889 review, INV-PAY-142)", async () => {
      const target = { settlementId: K.settlement, pi: K.pi, childId: K.child, paymentId: K.payment };
      const debt = await reserveFor(target, `${P}-k-mod-1`, 2_000);
      const refundId = await run(debt!.id);
      // The bank close's record, keyed on the debt as the close keys it: the
      // close's stated limit is a refund a stale worker records beside it.
      await prisma.manualRefundTask.create({
        data: {
          bookingId: K.child,
          paymentId: K.payment,
          kind: "CANCELLED_BOOKING_HAND_BACK",
          occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey(debt!.id, { xeroRefundNote: "none" }),
          amountCents: 2_000,
          raisedAmountCents: 2_000,
          status: "COMPLETED",
          completedAt: new Date("2026-07-01T00:00:00.000Z"),
          reason: "Paid back by bank transfer.",
        },
      });
      const closed = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } });
      expect(closed.status).toBe("SUCCEEDED");

      stripe.setStatus(refundId, "failed");
      expect(await statusSync.recordRefusedCardRefund(await stripe.retrieveRefund(refundId))).toBe("recorded");

      // The card refund never arrived, so it is no longer counted...
      expect(await prisma.paymentRefund.findUniqueOrThrow({ where: { stripeRefundId: refundId } })).toMatchObject({ status: "failed" });
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: K.payment } })).toMatchObject({ refundedAmountCents: 0, status: "SUCCEEDED" });
      // ...and the bank transfer paid the debt, so the runner is not asked again.
      expect(await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt!.id } })).toEqual(closed);

      // The same for a debt reopened once already: the close is read ahead of
      // the dead route as well, so it is not raised dead and nobody is alerted.
      const marked = await reserveFor(target, `${P}-k-mod-2`, 1_000);
      const markedRefundId = await run(marked!.id);
      await prisma.paymentRecoveryOperation.update({
        where: { id: marked!.id },
        data: { allocationPlan: core.organiserChildRefundAllocationPlan(marked!.idempotencyKey, 1_000, "re_race_3653_failed_earlier") },
      });
      await prisma.manualRefundTask.create({
        data: {
          bookingId: K.child,
          paymentId: K.payment,
          kind: "CANCELLED_BOOKING_HAND_BACK",
          occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey(marked!.id, { xeroRefundNote: "none" }),
          amountCents: 1_000,
          raisedAmountCents: 1_000,
          status: "COMPLETED",
          completedAt: new Date("2026-07-01T00:00:00.000Z"),
          reason: "Paid back by bank transfer.",
        },
      });
      const markedClosed = await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: marked!.id } });
      expect(markedClosed.status).toBe("SUCCEEDED");
      expect(core.organiserChildRefundWasReopened(markedClosed.allocationPlan)).toBe(true);
      const paymentRecovery = await import("@/lib/payment-recovery");
      const alert = vi.spyOn(paymentRecovery, "alertExhaustedPaymentRecoveryOperation").mockResolvedValue(undefined);
      try {
        stripe.setStatus(markedRefundId, "failed");
        expect(await statusSync.recordRefusedCardRefund(await stripe.retrieveRefund(markedRefundId))).toBe("recorded");
        expect(await prisma.paymentRefund.findUniqueOrThrow({ where: { stripeRefundId: markedRefundId } })).toMatchObject({ status: "failed" });
        expect((await prisma.payment.findUniqueOrThrow({ where: { id: K.payment } })).refundedAmountCents).toBe(0);
        expect(await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: marked!.id } })).toEqual(markedClosed);
        expect(alert).not.toHaveBeenCalled();
      } finally {
        alert.mockRestore();
      }
    });

    it("refunds a joiner's own cancel after a reduction: the tiered remainder, to the organiser's card (fix round 2, F1)", async () => {
      const target = { settlementId: D.settlement, pi: D.pi, childId: D.child, paymentId: D.payment };
      const reduction = await reserveFor(target, `${P}-d-mod-1`, 4_000);
      await run(reduction!.id);
      await prisma.booking.update({ where: { id: D.child }, data: { totalPriceCents: 6_000, finalPriceCents: 6_000 } });
      // The shape that used to refund nothing: PARTIALLY_REFUNDED with no
      // transaction row, because the organiser's payment holds the money.
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: D.payment } })).toMatchObject({
        status: "PARTIALLY_REFUNDED",
        refundedAmountCents: 4_000,
      });
      expect(await prisma.paymentTransaction.count({ where: { paymentId: D.payment } })).toBe(0);

      const result = await joinerCancels(D.child);
      expect(result).toMatchObject({ refundAmountCents: 6_000, refundPercentage: 100, refundMethod: "card" });
      expect((await prisma.booking.findUniqueOrThrow({ where: { id: D.child } })).status).toBe("CANCELLED");

      // Owed under the cancellation key; the inline attempt had no Stripe here,
      // so the runner makes it.
      const debt = await prisma.paymentRecoveryOperation.findFirstOrThrow({
        where: { bookingId: D.child, idempotencyKey: { not: { endsWith: `${P}-d-mod-1` } } },
      });
      expect(debt.amountCents).toBe(6_000);
      if (debt.status !== "SUCCEEDED") await run(debt.id);
      const total = await prisma.paymentRefund.aggregate({ where: { stripePaymentIntentId: D.pi }, _sum: { amountCents: true } });
      expect(total._sum.amountCents).toBe(10_000);
      expect(await prisma.payment.findUniqueOrThrow({ where: { id: D.payment } })).toMatchObject({
        status: "REFUNDED",
        refundedAmountCents: 10_000,
      });
    });

    it("reports a joiner's cancel behind the group's cancel as the group's refund, with no refund of its own (fix round 2, F4)", async () => {
      const plan = await core.planOrganiserCancelChildRefunds({
        settlementId: E.settlement,
        organiserBookingId: E.organiser,
        activeChildStatuses: ["PAYMENT_PENDING", "CONFIRMED", "PAID"],
        daysUntilCheckIn: 300,
        policy: [{ daysBeforeStay: 0, refundPercentage: 50, creditRefundPercentage: 50, fixedFeeCents: 0, creditFixedFeeCents: 0 }],
      });
      expect(Object.fromEntries(plan)).toEqual({ [E.child]: 2_500 });

      // The joiner cancels before the group's cancel reaches this child.
      const result = await joinerCancels(E.child);
      expect(result).toMatchObject({ refundAmountCents: 0, refundPercentage: 0 });
      expect(result.message).toContain("group organiser's cancellation is already refunding");
      expect(await prisma.paymentRecoveryOperation.count({ where: { bookingId: E.child } })).toBe(1);

      const snapshot = await cancelledSnapshot(E.child);
      // 5000 paid, the group's 2500 owed: the joiner's cancel returns none of
      // the 2500 left, and records it as kept rather than as refunded.
      expect(snapshot).toMatchObject({ paidAmountCents: 2_500, settledAmountCents: 0, retainedAmountCents: 2_500, refundPercentage: 0 });
      expect(snapshot.ledger.keptCents).toBe(2_500);
    });

    it("records a clamped cancel refund from the final amount, not the policy's first answer (fix round 2, F4)", async () => {
      const result = await joinerCancels(F.child);
      // 100% of 5000 asked; the combined payment holds 3000.
      expect(result).toMatchObject({ refundAmountCents: 3_000, refundPercentage: 60 });
      const snapshot = await cancelledSnapshot(F.child);
      expect(snapshot).toMatchObject({ paidAmountCents: 5_000, settledAmountCents: 3_000, retainedAmountCents: 2_000, refundPercentage: 60 });
      expect(snapshot.ledger.keptCents).toBe(2_000);
    });

    describe("an approved refund appeal on a joiner's booking, out of the combined payment (#3956)", () => {
      const childPayment = () => prisma.payment.findUniqueOrThrow({ where: { id: H.payment } });
      const hBooking = { organiserSettled: true, parentBookingId: H.organiser, payment: { source: "STRIPE" } };

      /**
       * The approval's transaction as the route runs it: `lock(1)`, the locked
       * payment, the room, a refusal past it, then the reservation keyed by the
       * request (the route claims the request between the two).
       */
      async function approveAppeal(refundRequestId: string, amountCents: number) {
        return prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
          const payment = await tx.payment.findUniqueOrThrow({ where: { id: H.payment } });
          const cap = (await core.organiserCardAppealCap(tx, hBooking, payment, NOTHING_HANDED_BACK))!;
          if (!cap.settlement || amountCents > cap.maxRefundableCents) {
            return { kind: "refused" as const, maxRefundableCents: cap.maxRefundableCents };
          }
          const debt = await core.reserveOrganiserChildAppealRefund(tx, {
            settlement: cap.settlement,
            refundRequestId,
            childBookingId: H.child,
            childPayment: payment,
            amountCents,
          });
          return { kind: "reserved" as const, debt };
        });
      }

      async function room() {
        return prisma.$transaction(async (tx) => (await core.organiserCardAppealCap(tx, hBooking, await childPayment(), NOTHING_HANDED_BACK))!);
      }

      it("sizes an appeal from what is left after the group cancel's refund, and refuses past it", async () => {
        // The organiser cancels at 50%: a 5000 debt for the 10000 joiner, made.
        const plan = await core.planOrganiserCancelChildRefunds({
          settlementId: H.settlement,
          organiserBookingId: H.organiser,
          activeChildStatuses: ["PAYMENT_PENDING", "CONFIRMED", "PAID"],
          daysUntilCheckIn: 300,
          policy: [{ daysBeforeStay: 0, refundPercentage: 50, creditRefundPercentage: 50, fixedFeeCents: 0, creditFixedFeeCents: 0 }],
        });
        expect(Object.fromEntries(plan)).toEqual({ [H.child]: 5_000 });
        const cancelDebt = await prisma.paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId: H.child } });
        await run(cancelDebt.id);
        await prisma.booking.update({ where: { id: H.child }, data: { status: "CANCELLED" } });

        expect(await room()).toMatchObject({ settlement: { id: H.settlement, stripePaymentIntentId: H.pi }, maxRefundableCents: 5_000 });
        // What is already promised back another way comes off it.
        expect((await prisma.$transaction(async (tx) => core.organiserCardAppealCap(tx, hBooking, await childPayment(), { ...NOTHING_HANDED_BACK, handBackCents: 1_500 })))?.maxRefundableCents).toBe(3_500);
        // The stored mirror zeroed (a reconcile of a payment with no transaction
        // rows) cannot raise the room: the refund row still counts.
        await prisma.payment.update({ where: { id: H.payment }, data: { refundedAmountCents: 0 } });
        expect((await room()).maxRefundableCents).toBe(5_000);
        await prisma.payment.update({ where: { id: H.payment }, data: { refundedAmountCents: 5_000 } });

        expect(await approveAppeal(`${P}-h-rr-over`, 5_001)).toEqual({ kind: "refused", maxRefundableCents: 5_000 });
        // The reservation refuses on its own too, rather than clamping.
        await expect(
          prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
            const found = (await core.organiserCardAppealCap(tx, hBooking, await tx.payment.findUniqueOrThrow({ where: { id: H.payment } }), NOTHING_HANDED_BACK))!;
            return core.reserveOrganiserChildAppealRefund(tx, {
              settlement: found.settlement!,
              refundRequestId: `${P}-h-rr-over`,
              childBookingId: H.child,
              childPayment: await tx.payment.findUniqueOrThrow({ where: { id: H.payment } }),
              amountCents: 5_001,
            });
          }),
        ).rejects.toBeInstanceOf(core.OrganiserChildRefundRefusedError);
        expect(await prisma.paymentRecoveryOperation.count({ where: { idempotencyKey: { endsWith: `${P}-h-rr-over` } } })).toBe(0);
      });

      it("lets only one of two approvals racing for the same cents reserve them", async () => {
        const results = await Promise.all([approveAppeal(`${P}-h-rr-a`, 3_000), approveAppeal(`${P}-h-rr-b`, 3_000)]);
        expect(results.filter((result) => result.kind === "reserved")).toHaveLength(1);
        // The loser read the winner's debt as owed: 5000 - 3000 left.
        expect(results.find((result) => result.kind === "refused")).toEqual({ kind: "refused", maxRefundableCents: 2_000 });
      });

      it("records the refund once Stripe answers - its own Xero note, no booking event - and a replay records nothing", async () => {
        const debt = await prisma.paymentRecoveryOperation.findFirstOrThrow({
          where: { bookingId: H.child, idempotencyKey: { startsWith: "organiser_card_appeal_refund_" } },
        });
        expect(debt).toMatchObject({ amountCents: 3_000, status: "PENDING", paymentIntentId: H.pi });
        const notesBefore = await prisma.xeroSyncOperation.count({ where: { localModel: "Payment", localId: H.payment, entityType: "CREDIT_NOTE" } });
        const eventsBefore = await prisma.bookingEvent.count({ where: { bookingId: H.child, type: "REFUNDED" } });

        await run(debt.id);

        const refunds = await prisma.paymentRefund.findMany({ where: { paymentId: H.payment }, orderBy: { createdAt: "asc" } });
        // Both rows can share a createdAt under the frozen clock, so the order is
        // not evidence: pick the appeal's refund by its amount (#4458).
        expect(refunds.map((refund) => refund.amountCents).sort((a, b) => a - b)).toEqual([3_000, 5_000]);
        expect(refunds.find((refund) => refund.amountCents === 3_000)).toMatchObject({ stripePaymentIntentId: H.pi, paymentTransactionId: null });
        expect(stripe.byKey.get(debt.idempotencyKey)?.metadata).toMatchObject({ reason: "organiser_child_appeal", bookingId: H.child });
        expect(await childPayment()).toMatchObject({ refundedAmountCents: 8_000, status: "PARTIALLY_REFUNDED" });
        expect((await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: H.settlement } })).status).toBe("PARTIALLY_REFUNDED");
        expect((await prisma.paymentRecoveryOperation.findUniqueOrThrow({ where: { id: debt.id } })).status).toBe("SUCCEEDED");
        expect(await prisma.xeroSyncOperation.count({ where: { localModel: "Payment", localId: H.payment, entityType: "CREDIT_NOTE" } })).toBe(notesBefore + 1);
        // An appeal's refund is not the cancellation's settlement: no event.
        expect(await prisma.bookingEvent.count({ where: { bookingId: H.child, type: "REFUNDED" } })).toBe(eventsBefore);

        const callsBefore = stripe.calls;
        await run(debt.id);
        expect(stripe.calls).toBe(callsBefore);
        expect(await prisma.paymentRefund.count({ where: { paymentId: H.payment } })).toBe(2);
        expect((await childPayment()).refundedAmountCents).toBe(8_000);
      });

      it("never reserves twice for one request, and the room shrinks by what was refunded", async () => {
        const reserved = await prisma.paymentRecoveryOperation.findFirstOrThrow({
          where: { bookingId: H.child, idempotencyKey: { startsWith: "organiser_card_appeal_refund_" } },
        });
        const requestId = reserved.idempotencyKey.slice("organiser_card_appeal_refund_".length);
        await expect(approveAppeal(requestId, 1_000)).rejects.toBeInstanceOf(core.OrganiserChildRefundRefusedError);
        expect(await prisma.paymentRecoveryOperation.count({ where: { idempotencyKey: reserved.idempotencyKey } })).toBe(1);
        expect((await room()).maxRefundableCents).toBe(2_000);
      });

      it("offers nothing while the group cancel's own combined refund is not made: a pre-#3653 plan on a SUCCEEDED settlement, or its retry owed (review F1)", async () => {
        const before = await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: H.settlement }, select: { status: true, refundPlan: true } });
        const pending = { settlement: null, maxRefundableCents: 0, combinedRefundPending: true };
        const retryKey = `group_settlement_refund_recovery_${H.settlement}`;
        try {
          // A plan frozen before #3653 whose one combined refund is still to be made: the replay
          // (`executeGroupSettlementRefundPlan`) would record it without the room the cap reads.
          await prisma.groupBookingSettlement.update({ where: { id: H.settlement }, data: { status: "SUCCEEDED", refundPlan: { [H.child]: 1_000 } } });
          expect(await room()).toEqual(pending);
          expect(await approveAppeal(`${P}-h-rr-f1-plan`, 500)).toEqual({ kind: "refused", maxRefundableCents: 0 });
          // CONTROL: a pre-#3653 plan that refunds nothing has no refund to wait for.
          await prisma.groupBookingSettlement.update({ where: { id: H.settlement }, data: { refundPlan: { [H.child]: 0 } } });
          expect(await room()).toMatchObject({ combinedRefundPending: false, maxRefundableCents: 2_000 });

          // Its durable retry still owed, whatever the settlement and plan read.
          await prisma.groupBookingSettlement.update({ where: { id: H.settlement }, data: { status: before.status, refundPlan: before.refundPlan ?? undefined } });
          const retry = await prisma.paymentRecoveryOperation.create({
            data: {
              type: "REFUND_BOOKING_MODIFICATION",
              status: "FAILED",
              bookingId: H.child,
              paymentId: H.payment,
              paymentIntentId: H.pi,
              amountCents: 1_000,
              idempotencyKey: retryKey,
              nextRetryAt: new Date(),
            },
          });
          expect(await room()).toEqual(pending);
          expect(await approveAppeal(`${P}-h-rr-f1-retry`, 500)).toEqual({ kind: "refused", maxRefundableCents: 0 });
          // CONTROL: once the retry has succeeded, the room is back.
          await prisma.paymentRecoveryOperation.update({ where: { id: retry.id }, data: { status: "SUCCEEDED" } });
          expect(await room()).toMatchObject({ combinedRefundPending: false, maxRefundableCents: 2_000 });
          expect(await prisma.paymentRecoveryOperation.count({ where: { idempotencyKey: { endsWith: "-h-rr-f1-plan" } } })).toBe(0);
          expect(await prisma.paymentRecoveryOperation.count({ where: { idempotencyKey: { endsWith: "-h-rr-f1-retry" } } })).toBe(0);
        } finally {
          await prisma.paymentRecoveryOperation.deleteMany({ where: { idempotencyKey: retryKey } });
          await prisma.groupBookingSettlement.update({ where: { id: H.settlement }, data: { status: before.status, refundPlan: before.refundPlan ?? undefined } });
        }
      });
    });
  },
);
