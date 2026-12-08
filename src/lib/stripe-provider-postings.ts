/**
 * The payments cycle's Stripe fee and payout postings (#4520, Ledger M8 PR 2):
 * R16 and R17 from the balance evidence the `stripe-balance-evidence` sweep
 * stored (#5069), into the member-money journal.
 *
 * Reads the candidates (`readStripeProviderFactCandidates`), classifies each with
 * the one classification (`classifyStripeBalanceTransaction`), and posts only:
 *
 * - R16, a fee, for a member capture or refund the journal holds
 *   (`MEMBER_*_JOURNALLED`), in the journal's currency, with a fee;
 * - R17, a payout Stripe says is PAID (`PAYOUT`), manual payouts included;
 * - the return of an R17 (`PAYOUT_FAILURE`), once that payout's R17 is posted.
 *
 * A dispute, a payment the app did not create, an adjustment and a fee charged
 * on its own are left to the clearing report, never posted here. Each fact posts
 * in its own short transaction with no Stripe call and no lock: its event key is
 * the only claim, so a second run, or a racing one, posts nothing twice. A
 * refusal or a conflict is named in the result and the run goes on.
 */
import { prisma } from "@/lib/prisma";
import { requireInstant } from "@/lib/club-time";
import {
  postStripeProviderFact,
  readStripeProviderFactCandidates,
  resolveStripeProviderFactClock,
  type StripeProviderFact,
} from "@/lib/member-money/doors";
import { classifyStripeBalanceTransaction, readStripeClassificationIds, type StripeBalanceClass } from "@/lib/stripe-balance-classification";
import { readStripeProviderPostingSwitch } from "@/lib/stripe-provider-posting-settings";

/** What each candidate kind needs its class to be before it posts. */
const POSTS_AS: Record<StripeProviderFact["kind"], readonly StripeBalanceClass[]> = {
  FEE: ["MEMBER_CAPTURE_JOURNALLED", "MEMBER_REFUND_JOURNALLED"],
  PAYOUT: ["PAYOUT"],
  PAYOUT_RETURN: ["PAYOUT_FAILURE"],
};

export type StripeProviderPostingsResult =
  | { outcome: "journal-inactive"; detail: string }
  | { outcome: "disabled" }
  | {
      outcome: "posted";
      candidates: number;
      /** More candidates than the run's limit: the rest wait for the next run. */
      truncated: boolean;
      posted: { fees: number; payouts: number; payoutReturns: number };
      /** Candidates their class says are not this run's to post (a dispute, a payment the app did not create). */
      skipped: Array<{ id: string; class: StripeBalanceClass }>;
      /** A posting the journal refused or that conflicts with what it holds; retried each run until answered. */
      refused: Array<{ id: string; problem: string }>;
    };

export async function postStripeProviderFacts({ limit = 500 }: { limit?: number } = {}): Promise<StripeProviderPostingsResult> {
  // Off until turned on: sandbox recordings, the whole-payout question and the fee's tax treatment are still open.
  const postingSwitch = await readStripeProviderPostingSwitch(prisma);
  if (!postingSwitch.enabled) return { outcome: "disabled" };

  const clock = await resolveStripeProviderFactClock();
  if (clock.inactive !== null) return { outcome: "journal-inactive", detail: clock.inactive };

  const candidates = await readStripeProviderFactCandidates(prisma, {
    limit, currency: clock.currency, payoutsFrom: postingSwitch.payoutsFrom,
  });
  const ids = candidates.facts.flatMap((fact) => [fact.paymentIntentId, fact.sourceId]).filter((id): id is string => Boolean(id));
  const context = {
    journalledEventKeys: candidates.journalledEventKeys,
    reversedEventKeys: candidates.reversedEventKeys,
    ...(await readStripeClassificationIds(prisma, ids)),
  };

  const posted = { fees: 0, payouts: 0, payoutReturns: 0 };
  const skipped: Array<{ id: string; class: StripeBalanceClass }> = [];
  const refused: Array<{ id: string; problem: string }> = [];
  for (const fact of candidates.facts) {
    const { class: cls } = classifyStripeBalanceTransaction(fact, context);
    if (!POSTS_AS[fact.kind].includes(cls)) {
      skipped.push({ id: fact.id, class: cls });
      continue;
    }
    try {
      const at = requireInstant(fact.stripeCreatedAt);
      await prisma.$transaction((tx) => postStripeProviderFact(tx, clock.contextAt(at), fact));
    } catch (error) {
      // Caught outside the transaction, which has rolled back: one fact's refusal never stops the others.
      refused.push({ id: fact.id, problem: error instanceof Error ? error.message : String(error) });
      continue;
    }
    if (fact.kind === "FEE") posted.fees += 1;
    else if (fact.kind === "PAYOUT") posted.payouts += 1;
    else posted.payoutReturns += 1;
  }
  return { outcome: "posted", candidates: candidates.facts.length, truncated: candidates.truncated, posted, skipped, refused };
}
