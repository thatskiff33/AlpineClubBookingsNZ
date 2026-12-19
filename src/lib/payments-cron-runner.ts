/**
 * The 15-minute payments cron cycle (#3663): the ONE function both the cron
 * leader (`src/instrumentation.node.ts`) and `POST /api/cron/payments` call.
 *
 * Before #3663 the leader ran only Stripe payment recovery, while expired
 * Internet Banking hold release and the waiting-invoice reaper lived only
 * behind the route — which nothing calls in the supported Compose deployment.
 * Two call sites spelling the task list twice is how they drifted, so the list
 * lives here once (INV-SSOT).
 *
 * Each task is error-isolated (one failing never stops the next) and records
 * its OWN `CronJobRun` row under its own job name, each registered in the admin
 * cron registry (`@/lib/admin-cron-health`), so a missing or failing task is
 * visible rather than hidden inside a healthy `payment-recovery` row.
 */
import {
  releaseExpiredInternetBankingHolds,
  type InternetBankingHoldReleaseResult,
} from "@/lib/internet-banking-payment-cron";
import { processPaymentRecoveryOperations } from "@/lib/payment-recovery";
import { reapStaleWaitingPaymentXeroOutboxOperations } from "@/lib/xero-waiting-invoice-reaper";
import { reannounceHeldLateCaptures } from "@/lib/late-capture-refund-hold";
import { runCreditReleaseAskSweep } from "@/lib/credit-release-ask-sweep";
import { drainOwedNewCaptureAlerts } from "@/lib/duplicate-capture-kept-alert-drain";
import { sweepVoidedCombinedGroupInvoiceCover, type CombinedCoverSweepResult } from "@/lib/member-money/doors";
import { sweepOnceEverAlerts, type OnceEverAlertSweepResult } from "@/lib/admin-alert-once-sweep";
import { syncStripeBalanceEvidence, type StripeBalanceEvidenceSweepResult } from "@/lib/stripe-balance-evidence-sync";
import { postStripeProviderFacts, type StripeProviderPostingsResult } from "@/lib/stripe-provider-postings";
import { enqueueStripeXeroPostings, type StripeXeroEnqueueResult } from "@/lib/xero-stripe-provider-postings";
import { runRecordedCronTask } from "@/lib/cron-recorded-task";
import {
  PAYMENTS_CRON_JOB_NAMES,
  type PaymentsCronJobName,
  type PaymentsCronTask,
} from "@/lib/payments-cron-jobs";
import { reportCronError } from "@/lib/observability-bridge";

/** A task's result, or `null` when that task failed (its FAILURE row says why). */
export interface PaymentsCronCycleResult {
  /** #5255: once-ever alert claims with no email given back, and raised-once alerts re-sent. */
  onceEverAlertSweep: OnceEverAlertSweepResult | null;
  recovery: Awaited<ReturnType<typeof processPaymentRecoveryOperations>> | null;
  internetBankingHoldRelease: Awaited<
    ReturnType<typeof releaseExpiredInternetBankingHolds>
  > | null;
  xeroOutboxReap: Awaited<
    ReturnType<typeof reapStaleWaitingPaymentXeroOutboxOperations>
  > | null;
  /** #3635: the held late-capture alert's re-selecting run. */
  lateCaptureHeldAlert: Awaited<ReturnType<typeof reannounceHeldLateCaptures>> | null;
  /** #4253: the sweep that asks for credit released after a Xero offset and records its payment. */
  creditReleaseAsks: Awaited<ReturnType<typeof runCreditReleaseAskSweep>> | null;
  /** #4285 review: the owed new-capture alert's drain. */
  duplicateCaptureKeptAlert: Awaited<ReturnType<typeof drainOwedNewCaptureAlerts>> | null;
  /** #4525 review: the sweep that releases a combined group invoice's cover once its VOID ended it. */
  combinedInvoiceCoverRelease: CombinedCoverSweepResult | null;
  /** #5069: Stripe's balance transactions and payouts, stored as evidence. */
  stripeBalanceEvidence: StripeBalanceEvidenceSweepResult | null;
  /** #4520: Stripe fees (R16) and payouts (R17) from that evidence, posted to the member-money journal. */
  stripeProviderPostings: StripeProviderPostingsResult | null;
  /** #4997: Stripe fees and payouts from that evidence, queued for Xero once the poster is switched on. */
  stripeXeroPostings: StripeXeroEnqueueResult | null;
}

export interface PaymentsCronFailure {
  jobName: PaymentsCronJobName;
  message: string;
}

/** Thrown after EVERY task has run, when at least one failed. */
export class PaymentsCronCycleError extends Error {
  result: PaymentsCronCycleResult;
  failures: PaymentsCronFailure[];

  constructor(result: PaymentsCronCycleResult, failures: PaymentsCronFailure[]) {
    const [onlyFailure] = failures;
    super(
      failures.length === 1 && onlyFailure
        ? onlyFailure.message
        : `Payments cron cycle failed for ${failures
            .map((failure) => failure.jobName)
            .join(", ")}`
    );
    this.name = "PaymentsCronCycleError";
    this.result = result;
    this.failures = failures;
  }
}

async function runRecordedTask<K extends PaymentsCronTask>(
  result: PaymentsCronCycleResult,
  failures: PaymentsCronFailure[],
  task: {
    resultKey: K;
    failureMessage: string;
    work: () => Promise<NonNullable<PaymentsCronCycleResult[K]>>;
    summaryFor?: (taskResult: NonNullable<PaymentsCronCycleResult[K]>) => unknown;
  }
): Promise<void> {
  const jobName = PAYMENTS_CRON_JOB_NAMES[task.resultKey];
  const outcome = await runRecordedCronTask({
    jobName,
    work: task.work,
    summaryFor: task.summaryFor,
    onFailure: (error) =>
      reportCronError({
        tag: jobName,
        err: error,
        message: task.failureMessage,
        context: { job: jobName },
      }),
  });
  if (outcome.ok) {
    result[task.resultKey] = outcome.result;
  } else {
    failures.push({ jobName, message: outcome.message });
  }
}

/**
 * A hold that throws is rolled back and retried next run, so the task itself
 * succeeds; the `warning` is what keeps a hold that fails EVERY run from
 * reading as a healthy job on admin cron health.
 */
function holdReleaseSummary(release: InternetBankingHoldReleaseResult) {
  return release.failed > 0
    ? {
        ...release,
        warning: `${release.failed} expired Internet Banking hold(s) could not be released and will be retried next run; see the application logs.`,
      }
    : release;
}

/**
 * The sweep never throws, so a read that failed, a release that failed, or a
 * run that stopped at its cap carries a `warning` that keeps it from reading
 * as a healthy job.
 */
function combinedCoverSweepSummary(sweep: CombinedCoverSweepResult) {
  if (sweep.failed) {
    return { ...sweep, warning: "The combined group invoice cover sweep could not read its manifests and will try again next run; see the application logs." };
  }
  if (sweep.releaseFailures > 0) {
    return { ...sweep, warning: `The combined group invoice cover sweep could not release ${sweep.releaseFailures} voided invoice(s) and will try again next run; see the application logs.` };
  }
  if (sweep.primaryConflictFailures > 0) {
    return { ...sweep, warning: `The combined group invoice cover sweep could not re-plan ${sweep.primaryConflictFailures} primary invoice conflict(s) and will try again next run; see the application logs.` };
  }
  if (sweep.truncated) {
    return { ...sweep, warning: "The combined group invoice cover sweep stopped at its per-run cap; later voided invoices still owed a release, or later primary invoice conflicts, were not read and wait for the next run." };
  }
  return sweep;
}

/** The sweep never throws, so a run whose reads or writes failed says so here (#5255). */
function onceEverAlertSweepSummary(sweep: OnceEverAlertSweepResult) {
  return sweep.failed > 0
    ? {
        ...sweep,
        warning: `${sweep.failed} once-ever alert claim(s), owed alert(s) or spooled alert file(s) could not be swept and will be retried next run; see the application logs.`,
      }
    : sweep;
}

/**
 * #5069: a refused read, a read past its time budget, a transaction Stripe sent that does not add up, or an open
 * payout Stripe no longer has for this key is a warning on Background Jobs, not a failure every 15 minutes. A refused
 * read carries Stripe's own message, which names the resource the key cannot read. `refusedCount` is what the
 * clearing report reads to mark a range incomplete.
 */
function stripeBalanceEvidenceSummary(sweep: StripeBalanceEvidenceSweepResult) {
  if (sweep.outcome === "permission-denied") {
    return { ...sweep, warning: `Stripe refused the key a read: "${sweep.message}". A restricted key needs read access to balance transactions and payouts, plus the objects they expand (charges, refunds, disputes); see DEPLOYMENT.md. No evidence is stored until then.` };
  }
  if (sweep.outcome === "read-budget-exceeded") {
    return { ...sweep, warning: `Reading Stripe took longer than ${Math.round(sweep.budgetMs / 1000)} seconds, so nothing was stored. Run pnpm run member-money:stripe-evidence --since <a recent day> once from a shell; it has no time limit, and later sweeps then start from what it stored.` };
  }
  if (sweep.outcome !== "swept") return sweep;
  const warnings: string[] = [];
  if (sweep.refused.length > 0) warnings.push(`${sweep.refused.length} Stripe balance transaction(s) or payout(s) were refused and not stored; see the refused list.`);
  if (sweep.payoutsNotFound > 0) warnings.push(`${sweep.payoutsNotFound} stored open payout(s) are not in the Stripe account and mode of the current key; they are left as stored (a changed key, account or mode: see docs/MAINTENANCE.md).`);
  const summary = { ...sweep, refused: sweep.refused.slice(0, 20), refusedCount: sweep.refused.length };
  return warnings.length > 0 ? { ...summary, warning: warnings.join(" ") } : summary;
}

/**
 * #4520: a posting the journal refused, or one that conflicts with what it holds, is retried every run, so it is a
 * warning on Background Jobs, not a failure. A run that stops at its limit says later candidates
 * wait; it does not claim they will post. Skips or refusals that fill a read window are a warning too.
 */
function stripeProviderPostingsSummary(run: StripeProviderPostingsResult) {
  if (run.outcome !== "posted") return run;
  const warnings: string[] = [];
  if (run.refused.length > 0) warnings.push(`${run.refused.length} Stripe fee or payout posting(s) were refused and will be retried next run; see the refused list and docs/MAINTENANCE.md.`);
  if (run.truncated) warnings.push(`The run stopped at its limit of ${run.candidates} candidate(s); later candidates wait for the next run.`);
  if (run.skipsOrRefusalsFilledWindow) warnings.push("Skipped or refused Stripe facts filled a read window. Later facts in this run were still read; a refusal is retried next run.");
  const summary = { ...run, skipped: run.skipped.slice(0, 20), skippedCount: run.skipped.length, refused: run.refused.slice(0, 20), refusedCount: run.refused.length };
  return warnings.length > 0 ? { ...summary, warning: warnings.join(" ") } : summary;
}

/** #4997: a pass that stopped at its limit, met a backlog or lacks a setting says what waits; skipped facts are listed, not warned about. */
function stripeXeroPostingsSummary(run: StripeXeroEnqueueResult) {
  if (run.outcome === "disabled") return run;
  if (run.outcome === "backlogged") return { ...run, warning: `${run.pending} Stripe fee and payout postings already wait in the Xero outbox, so this run queued no more.` };
  const kindName = (kind: "fees" | "transfers") => (kind === "fees" ? "fees" : "payouts and payout returns");
  const warnings = run.waiting.map((wait) => `Stripe ${kindName(wait.kind)} were not queued: ${wait.missing.join(" and ")} not set.`);
  for (const wait of run.backlogged) warnings.push(`${wait.pending} Stripe ${kindName(wait.kind)} already wait in the Xero outbox, so this run queued no more of them.`);
  if (run.truncated) warnings.push("The pass stopped at its limit; later Stripe fees and payouts wait for the next run.");
  if (run.stoppedBySwitch) warnings.push("Stripe fee and payout posting was switched off, or its start date moved later, during the pass, so it stopped queuing.");
  const summary = { ...run, skipped: run.skipped.slice(0, 20), skippedCount: run.skipped.length };
  return warnings.length > 0 ? { ...summary, warning: warnings.join(" ") } : summary;
}

export async function runPaymentsCronCycle(): Promise<PaymentsCronCycleResult> {
  const result: PaymentsCronCycleResult = {
    onceEverAlertSweep: null,
    recovery: null,
    internetBankingHoldRelease: null,
    xeroOutboxReap: null,
    lateCaptureHeldAlert: null,
    creditReleaseAsks: null,
    duplicateCaptureKeptAlert: null,
    combinedInvoiceCoverRelease: null,
    stripeBalanceEvidence: null,
    stripeProviderPostings: null,
    stripeXeroPostings: null,
  } satisfies Record<PaymentsCronTask, null>;
  const failures: PaymentsCronFailure[] = [];

  // #5255: first, so a claim it gives back is sent by this cycle's own tasks.
  await runRecordedTask(result, failures, {
    resultKey: "onceEverAlertSweep",
    failureMessage: "Failed to sweep once-ever admin alerts",
    work: () => sweepOnceEverAlerts(),
    summaryFor: onceEverAlertSweepSummary,
  });
  await runRecordedTask(result, failures, {
    resultKey: "recovery",
    failureMessage: "Error in payment recovery cron",
    // #3653: the cron's run also reads pending organiser child refunds back.
    work: () => processPaymentRecoveryOperations({ reconcilePendingChildRefunds: true }),
  });
  await runRecordedTask(result, failures, {
    resultKey: "internetBankingHoldRelease",
    failureMessage: "Failed to release expired Internet Banking payment holds",
    work: () => releaseExpiredInternetBankingHolds(),
    summaryFor: holdReleaseSummary,
  });
  await runRecordedTask(result, failures, {
    resultKey: "xeroOutboxReap",
    failureMessage: "Failed to reap stale WAITING_PAYMENT Xero outbox operations",
    work: () => reapStaleWaitingPaymentXeroOutboxOperations(),
  });
  await runRecordedTask(result, failures, {
    resultKey: "lateCaptureHeldAlert",
    failureMessage: "Failed to re-announce held late-capture payments",
    work: () => reannounceHeldLateCaptures(),
  });
  await runRecordedTask(result, failures, {
    resultKey: "creditReleaseAsks",
    failureMessage: "Failed to run the credit-release payment sweep",
    work: () => runCreditReleaseAskSweep(),
  });
  await runRecordedTask(result, failures, {
    resultKey: "duplicateCaptureKeptAlert",
    failureMessage: "Failed to deliver owed kept-capture alerts",
    work: () => drainOwedNewCaptureAlerts(),
  });
  await runRecordedTask(result, failures, {
    resultKey: "combinedInvoiceCoverRelease",
    failureMessage: "Failed to sweep the combined group invoices' cover on void invoices",
    work: () => sweepVoidedCombinedGroupInvoiceCover(),
    summaryFor: combinedCoverSweepSummary,
  });
  // #5069: only reads Stripe and inserts evidence; it changes nothing the tasks above read.
  await runRecordedTask(result, failures, {
    resultKey: "stripeBalanceEvidence",
    failureMessage: "Failed to sweep Stripe balance evidence",
    work: () => syncStripeBalanceEvidence(),
    summaryFor: stripeBalanceEvidenceSummary,
  });
  // #4520: after the sweep, so this cycle's evidence posts in it; its own row, so a refused posting never marks the
  // sweep's record (which the clearing report reads) as anything but what the sweep did.
  await runRecordedTask(result, failures, {
    resultKey: "stripeProviderPostings",
    failureMessage: "Failed to post Stripe fees and payouts to the member-money journal",
    work: () => postStripeProviderFacts(),
    summaryFor: stripeProviderPostingsSummary,
  });
  // #4997: after the sweep, on its own row; it only queues outbox operations, which the Xero outbox sends.
  await runRecordedTask(result, failures, {
    resultKey: "stripeXeroPostings",
    failureMessage: "Failed to queue Stripe fees and payouts for Xero",
    work: () => enqueueStripeXeroPostings(),
    summaryFor: stripeXeroPostingsSummary,
  });

  if (failures.length > 0) {
    throw new PaymentsCronCycleError(result, failures);
  }

  return result;
}
