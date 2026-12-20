/**
 * The shared harness of the door card refund attribution proofs (Sekreton ALP-1006, ALP-1012): Stripe's refund calls
 * held per key and answered as Stripe replays an idempotent request, an officer's refund appeal approved through the
 * real admin route, and the two figures the proofs read - "Refunds owed" for the payment and the refund cash cap
 * (`refundAppealApprovalCeiling`, `INV-PAY-118`).
 *
 * Used by `door-card-refund-attribution.realdb.test.ts` and `door-card-refund-attribution-more.realdb.test.ts`, which
 * register the shared `@/lib/stripe` double and the race session double themselves (a `vi.mock` is the test file's).
 */
import { NextRequest } from "next/server";
import type { PrismaClient } from "@prisma/client";
import { vi } from "vitest";

import { netCollectedPaymentSelect } from "@/lib/additional-ledger-gap";
import { getNetCollectedCashParts, refundsOwedOfCashParts } from "@/lib/payment-net-collected";
import { createHistoryBooking, historyNames, settleHistoryByCard } from "./booking-ledger-history";
import { raceSession } from "./race-session-double";
import { stripeRaceHooks } from "./stripe-race-double";

type RefundArgs = Parameters<NonNullable<typeof stripeRaceHooks.refund>>[0];

export type Hold = { reached: Promise<void>; release: () => void };

/** What `cardBooking` settles by card: the history booking's four $100.00 nights. */
export const CARD_BOOKING_PAID_CENTS = 40_000;

/**
 * The harness for one test file, on its own `<prefix>` history fixtures: `prisma` is read when called (the file opens
 * its client in `beforeAll`).
 */
export function doorCardRefundRace(prisma: () => PrismaClient, prefix: string, appealReason: string) {
  const names = historyNames(prefix);
  let sequence = 0;

  /** A card booking settled for $400.00, nothing refunded. */
  async function cardBooking(): Promise<string> {
    const id = `${prefix}${++sequence}`;
    const night = { priceCents: 10_000, priceSource: "SOLD" as const };
    await createHistoryBooking(prisma(), names, id, {
      payment: { amountCents: CARD_BOOKING_PAID_CENTS, source: "STRIPE", intent: `pi_${id}` }, guests: [[night, night], [night, night]],
    });
    await settleHistoryByCard(id, CARD_BOOKING_PAID_CENTS);
    return id;
  }

  /** A door's own refund row on the booking, by its key's prefix. */
  const doorRow = (bookingId: string, idempotencyKey: { startsWith: string }) =>
    prisma().paymentRecoveryOperation.findFirstOrThrow({ where: { bookingId, idempotencyKey }, select: { status: true, amountCents: true, allocationPlan: true } });

  /** When Stripe made each key's refund, in whole seconds: a replay of the key is answered with the original. */
  const madeAtByKey = new Map<string, number>();

  /**
   * Stripe's answer for one key: the same refund id and `created` for the same key, as Stripe replays an idempotent
   * request. `created` follows the order the calls are answered in, on the clock the rows' `createdAt` is stamped by,
   * so a refund answered after the appeal's row was raised reads as made after it.
   */
  async function stripeRefund(args: RefundArgs) {
    const key = args.idempotencyKey ?? "";
    if (!madeAtByKey.has(key)) {
      // A whole second after the newest row, so "made after that row was raised" reads true however fast the case ran.
      await prisma().$executeRaw`SELECT pg_sleep(1.05)`;
      const [{ seconds }] = await prisma().$queryRaw<[{ seconds: number }]>`SELECT floor(extract(epoch FROM clock_timestamp()))::int AS seconds`;
      madeAtByKey.set(key, seconds);
    }
    return {
      id: `re_${key}`.slice(0, 200), object: "refund", amount: args.amountCents, currency: "nzd", status: "succeeded",
      created: madeAtByKey.get(key), payment_intent: args.paymentIntentId, charge: `ch_${args.paymentIntentId}`, metadata: args.metadata ?? {},
    };
  }

  /** Stripe's refund calls, each answered at once unless `hold(fragment)` is waiting for the next key containing it. */
  function refundGates() {
    const waiting: Array<{ fragment: string; arrive: () => void; gate: Promise<void> }> = [];
    stripeRaceHooks.refund = async (args) => {
      const key = args.idempotencyKey ?? "";
      const index = waiting.findIndex((each) => key.includes(each.fragment));
      if (index >= 0) {
        const [hold] = waiting.splice(index, 1);
        hold!.arrive();
        await hold!.gate;
      }
      return stripeRefund(args);
    };
    return {
      hold(fragment: string): Hold {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let arrive!: () => void;
        const reached = new Promise<void>((resolve) => { arrive = resolve; });
        waiting.push({ fragment, arrive, gate });
        return { reached, release };
      },
    };
  }

  async function fileAppeal(bookingId: string, tag: string, cents: number): Promise<string> {
    const requestId = `${bookingId}-appeal-${tag}`;
    await prisma().refundRequest.create({ data: { id: requestId, bookingId, memberId: names.memberId, reason: appealReason, requestedAmountCents: cents } });
    return requestId;
  }

  /** An officer approves the appeal through the real admin route. */
  async function putApproval(requestId: string, cents: number): Promise<{ status: number; body: Record<string, unknown> }> {
    const email = await import("@/lib/email");
    const spy = vi.spyOn(email, "sendEmail").mockResolvedValue(undefined as never);
    raceSession.current = { user: { id: names.officerId, role: "ADMIN" } };
    try {
      const { PUT } = await import("@/app/api/admin/refund-requests/[id]/route");
      const response = await PUT(new NextRequest(`http://localhost/api/admin/refund-requests/${requestId}`, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "APPROVED", approvedAmountCents: cents, notifyMember: false }),
      }), { params: Promise.resolve({ id: requestId }) });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    } finally {
      raceSession.current = null;
      spy.mockRestore();
    }
  }

  const payment = (bookingId: string) =>
    prisma().payment.findUniqueOrThrow({ where: { bookingId }, select: { id: true, refundedAmountCents: true } });

  /** The approval cap's ceiling for the payment, read as the next approval would read it (`refundAppealApprovalCeiling`). */
  async function ceiling(bookingId: string): Promise<number> {
    const { refundAppealApprovalCeiling } = await import("@/lib/edit-refund-hand-back");
    const paid = await payment(bookingId);
    return prisma().$transaction(async (tx) => (await refundAppealApprovalCeiling(tx, { id: paid.id, bookingId })).ceilingCents);
  }

  /** "Refunds owed" for the payment: the one per-payment rule the screens read. */
  async function refundsOwed(bookingId: string): Promise<number> {
    return refundsOwedOfCashParts(getNetCollectedCashParts(await prisma().payment.findUniqueOrThrow({ where: { bookingId }, select: netCollectedPaymentSelect })));
  }

  return { cardBooking, doorRow, refundGates, fileAppeal, putApproval, payment, ceiling, refundsOwed };
}
