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
 * plan refusal or a conflict is named in the result and the run goes on. Any other
 * error is raised once the backlog is finished or the limit of successful posts is
 * reached, so the cron row records a failure. A failed fact is not counted as posted.
 */
import { prisma } from "@/lib/prisma";
import { requireInstant } from "@/lib/club-time";
import { MemberMoneyPlanError, MemberMoneyPostingConflictError } from "@/lib/member-money";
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
      /** More candidates than this run finished: they wait for the next run. */
      truncated: boolean;
      /** A full read window was skips or refusals. The run read past them, and the cron row warns. */
      skipsOrRefusalsFilledWindow: boolean;
      posted: { fees: number; payouts: number; payoutReturns: number };
      /** Candidates their class says are not this run's to post (a dispute, a payment the app did not create). */
      skipped: Array<{ id: string; class: StripeBalanceClass }>;
      /** A posting the journal refused or that conflicts with what it holds; retried each run until answered. */
      refused: Array<{ id: string; problem: string }>;
    };

export async function postStripeProviderFacts({ limit = 500 }: { limit?: number } = {}): Promise<StripeProviderPostingsResult> {
  // Off until the owner turns it on. Fee tax is a setting and defaults to staying in the fee. The switch still waits on the sandbox recordings, the whole-payout question, and the owner confirming that choice.
  const postingSwitch = await readStripeProviderPostingSwitch(prisma);
  if (!postingSwitch.enabled) return { outcome: "disabled" };

  const clock = await resolveStripeProviderFactClock();
  if (clock.inactive !== null) return { outcome: "journal-inactive", detail: clock.inactive };

  const posted = { fees: 0, payouts: 0, payoutReturns: 0 };
  const skipped: Array<{ id: string; class: StripeBalanceClass }> = [];
  const refused: Array<{ id: string; problem: string }> = [];
  const excluded: string[] = [];
  const fatal: unknown[] = [];
  let postedCount = 0;
  let examined = 0;
  let truncated = false;
  let skipsOrRefusalsFilledWindow = false;

  while (postedCount < limit) {
    const page = await readStripeProviderFactCandidates(prisma, {
      limit, currency: clock.currency, payoutsFrom: postingSwitch.payoutsFrom, excludeIds: excluded,
    });
    if (page.facts.length === 0) {
      truncated = false;
      break;
    }
    const ids = page.facts.flatMap((fact) => [fact.paymentIntentId, fact.sourceId]).filter((id): id is string => Boolean(id));
    const context = {
      journalledEventKeys: page.journalledEventKeys,
      reversedEventKeys: page.reversedEventKeys,
      ...(await readStripeClassificationIds(prisma, ids)),
    };
    let skipsOrRefusals = 0;
    let processed = 0;
    for (const fact of page.facts) {
      if (postedCount >= limit) break;
      processed += 1;
      examined += 1;
      const { class: cls } = classifyStripeBalanceTransaction(fact, context);
      if (!POSTS_AS[fact.kind].includes(cls)) {
        skipped.push({ id: fact.id, class: cls });
        excluded.push(fact.id);
        skipsOrRefusals += 1;
        continue;
      }
      try {
        const at = requireInstant(fact.stripeCreatedAt);
        const posting = await prisma.$transaction((tx) => postStripeProviderFact(tx, clock.contextAt(at, fact.kind), fact));
        if (posting.replayed) {
          excluded.push(fact.id);
          continue;
        }
      } catch (error) {
        // A plan refusal or a conflict rolls back that fact and the run goes on. Anything else
        // (a timeout, a deadlock, a bug) is kept and the loop carries on: a failed fact does not
        // count against the limit, so later pages are still tried until the backlog ends or the
        // limit of successful posts is reached, and then it is raised so the cron row records a
        // failure. The failed fact is not counted as posted.
        excluded.push(fact.id);
        if (error instanceof MemberMoneyPlanError || error instanceof MemberMoneyPostingConflictError) {
          refused.push({ id: fact.id, problem: error.message });
          skipsOrRefusals += 1;
          continue;
        }
        fatal.push(error);
        continue;
      }
      postedCount += 1;
      if (fact.kind === "FEE") posted.fees += 1;
      else if (fact.kind === "PAYOUT") posted.payouts += 1;
      else posted.payoutReturns += 1;
    }
    if (skipsOrRefusals === page.facts.length && page.facts.length === limit) skipsOrRefusalsFilledWindow = true;
    if (postedCount >= limit) {
      truncated = page.truncated || processed < page.facts.length;
      break;
    }
    if (!page.truncated) {
      truncated = false;
      break;
    }
  }
  if (fatal.length === 1) throw fatal[0];
  if (fatal.length > 1) throw new AggregateError(fatal, `${fatal.length} Stripe fee or payout postings failed`);
  return { outcome: "posted", candidates: examined, truncated, skipsOrRefusalsFilledWindow, posted, skipped, refused };
}
