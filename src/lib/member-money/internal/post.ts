import type { MemberMoneyRefundReservationReleaseReason, Prisma } from "@prisma/client";
import type { ClubFormat } from "../../club-format";
import type { ClubTaxSchedule } from "../../club-tax-settings";
import { clubCalendarDateOf, type ClubTimeZone, type Instant } from "../../club-time";
import { clubChargeCurrencyCodeOrThrow } from "../../stripe-charge-currency";
import { DEFAULT_STRIPE_FEE_TAX_TREATMENT, type StripeFeeTaxTreatment } from "../../stripe-fee-tax-treatment";
import {
  MemberMoneyPlanError,
  buildMemberMoneyBatch,
  buildMemberMoneyReversal,
  type MemberMoneyPlan,
  type MemberMoneySource,
  type MemberMoneyPostingContext,
  type MemberMoneyReversalPlan,
  type MemberMoneyTaxContext,
} from "./plan";
import { lockMemberMoneyPayment, readMemberMoneyApplicationState } from "./application-read";
import { appendMemberMoneyReservationRelease, readMemberMoneyJournalToReverse, writeMemberMoneyBatch, type ApplicationCheck, type MemberMoneyPosting } from "./store";

/**
 * Resolve a posting context BEFORE the business transaction opens
 * (`INV-LOCK-004`), and the only way to make one. The club civil date of the
 * instant comes through the club-time kernel (`INV-DATE`, `INV-CONFIG-002`).
 * The currency comes through the rule card charges use
 * (`clubChargeCurrencyCodeOrThrow`), so the journal and the card cannot
 * disagree. A stored currency a card cannot be charged in is refused here, so
 * such a club posts nothing at all, bank and cash events included. The tax
 * schedule is carried whole (#4632): each fresh split takes the treatment in
 * force on its charge's anchor date, not this one (D3). A schedule the caller
 * could not read is "unreadable" (#4627); only a fresh tax split refuses it.
 *
 * `effectiveAt` must be the source fact's own stable instant, never the clock
 * at processing time: the payload hash includes it.
 */
export function resolveMemberMoneyPostingContext(input: {
  effectiveAt: Instant;
  zone: ClubTimeZone;
  format: ClubFormat;
  policyVersion: string;
  codingVersion: string;
  /** The schedule as read, or why it could not be read (#4627): only a fresh split then refuses. */
  taxSchedule: ClubTaxSchedule | { unreadable: string };
  /** Where Stripe's fee tax posts. Omitted by every door but the Stripe fact clock, and then it stays in the fee. */
  stripeFeeTaxTreatment?: StripeFeeTaxTreatment;
}): MemberMoneyPostingContext {
  const effectiveDate = clubCalendarDateOf(input.effectiveAt, input.zone);
  const tax: MemberMoneyTaxContext = "unreadable" in input.taxSchedule
    ? { status: "unreadable", reason: input.taxSchedule.unreadable }
    : { status: "known", schedule: input.taxSchedule };
  return {
    zone: input.zone,
    effectiveAt: input.effectiveAt,
    effectiveDate,
    currency: clubChargeCurrencyCodeOrThrow(input.format),
    policyVersion: input.policyVersion,
    codingVersion: input.codingVersion,
    tax,
    stripeFeeTaxTreatment: input.stripeFeeTaxTreatment ?? DEFAULT_STRIPE_FEE_TAX_TREATMENT,
  } as MemberMoneyPostingContext;
}

/**
 * THE posting command (#4626, Ledger M3a). Builds one complete batch from the
 * plan, refusing an ill-shaped or unbalanced plan before any write, then writes
 * it inside the caller's transaction. An identical replay of the event key
 * returns the batch already posted; different content under the key throws
 * `MemberMoneyPostingConflictError`. A database refusal at commit rolls the
 * caller's business mutation back too: no caller may catch it and commit.
 *
 * PRECONDITION (`INV-LOCK-001`): a plan that corrects a revenue component, or
 * charges a component that already has posted legs, depends on that
 * component's live state until commit, so the caller's transaction must already
 * hold `pg_advisory_xact_lock(1)`. The store checks and refuses with
 * `GlobalLockNotHeldError` otherwise. Every door that will post one (R01-R04,
 * R21) already holds it. Only the first charge of a new component, and a plan
 * with no revenue component at all, need no key.
 */
export async function postMemberMoneyEvent(
  tx: Prisma.TransactionClient,
  context: MemberMoneyPostingContext,
  plan: MemberMoneyPlan,
  check?: ApplicationCheck,
): Promise<MemberMoneyPosting> {
  return writeMemberMoneyBatch(tx, buildMemberMoneyBatch(context, plan), undefined, check);
}

/**
 * Post the exact whole-batch REVERSAL of a posted journal, once: its key is the
 * journal's, so a retry replays and a second, different reversal conflicts. It
 * is refused if a revenue component the journal posted has changed since (a
 * later correction or charge): reverse that with an ADJUSTMENT instead. When the
 * journal posted revenue components, the same `lock(1)` precondition holds.
 */
export async function reverseMemberMoneyJournal(
  tx: Prisma.TransactionClient,
  context: MemberMoneyPostingContext,
  plan: MemberMoneyReversalPlan,
): Promise<MemberMoneyPosting> {
  const original = await readMemberMoneyJournalToReverse(tx, plan.reversesJournalId);
  return writeMemberMoneyBatch(tx, buildMemberMoneyReversal(context, plan, original), original);
}

/** Release and funding reversal commit together. ANSWERED is written only with the matched pay application. */
export async function releaseMemberMoneyRefundReservation(
  tx: Prisma.TransactionClient,
  context: MemberMoneyPostingContext,
  input: { bookingId: string; reservationId: string; reason: Exclude<MemberMoneyRefundReservationReleaseReason, "ANSWERED">; source: MemberMoneySource },
): Promise<void> {
  await lockMemberMoneyPayment(tx, input.bookingId);
  const reservation = await tx.memberMoneyRefundReservation.findUnique({ where: { id: input.reservationId }, include: { release: true } });
  if (!reservation) throw new MemberMoneyPlanError(["reservation does not exist"]);
  const state = await readMemberMoneyApplicationState(tx, input.bookingId);
  if (!state.obligations.some((o) => o.id === reservation.obligationId)) throw new MemberMoneyPlanError(["reservation belongs to another booking"]);
  if (reservation.release) {
    if (reservation.release.reason !== input.reason) throw new MemberMoneyPlanError(["reservation was released differently"]);
    return;
  }
  // Append the release before reversing funding so the cap projection sees no open claim.
  // Both roll back if the reversal refuses.
  await appendMemberMoneyReservationRelease(tx, reservation.id, input.reason);
  await reverseMemberMoneyJournal(tx, context, { reversesJournalId: reservation.fundingJournalId,
    origin: "APP", source: input.source, reason: input.reason });
}
