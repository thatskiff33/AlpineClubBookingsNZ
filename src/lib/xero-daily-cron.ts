import { XERO_CRON_JOB_NAMES, type XeroCronTask } from "@/lib/xero-cron-jobs";

type SentryMonitorConfig = NonNullable<Parameters<typeof import("@sentry/nextjs").captureCheckIn>[1]>;
type DailyXeroTask = Extract<XeroCronTask, "credit-sync" | "cash-credits">;

interface DailyXeroCronDeps {
  cron: typeof import("node-cron");
  Sentry: typeof import("@sentry/nextjs");
  logger: typeof import("@/lib/logger").default;
  reportCronError: typeof import("@/lib/observability-bridge").reportCronError;
  /** The club's persisted zone, resolved at boot. */
  timezone: string;
  monitorConfig: (schedule: string, options: { checkinMargin: number; maxRuntime: number }) => SentryMonitorConfig;
}

interface DailyXeroTaskSpec {
  task: DailyXeroTask;
  schedule: string;
  resultKey: "creditSyncCheck" | "cashCreditRefresh";
  /** Names the job in its log lines, e.g. "Xero credit-sync check". */
  name: string;
  starting: string;
  failure: string;
}

/**
 * #5359: one daily Xero task in its own slot, checked in under its own Sentry
 * monitor (the task's job name), so its failures and run time are never
 * counted against another job's. A tick that finds the previous run still
 * going skips.
 */
export function scheduleDailyXeroTask(deps: DailyXeroCronDeps, spec: DailyXeroTaskSpec) {
  const { cron, Sentry, logger, reportCronError, timezone } = deps;
  const job = XERO_CRON_JOB_NAMES[spec.task];
  let running = false;
  cron.default.schedule(spec.schedule, async () => {
    if (running) {
      logger.info({ job }, "Already running, skipping");
      return;
    }
    running = true;
    logger.info({ job }, spec.starting);
    const checkInId = Sentry.captureCheckIn(
      { monitorSlug: job, status: "in_progress" },
      deps.monitorConfig(spec.schedule, { checkinMargin: 10, maxRuntime: 30 }),
    );
    try {
      const { runXeroCronTasks } = await import("@/lib/xero-cron-runner");
      const result = await runXeroCronTasks(spec.task);
      logger.info({ job, result: result[spec.resultKey] }, `${spec.name} complete`);
      Sentry.captureCheckIn({ checkInId, monitorSlug: job, status: "ok" });
    } catch (err) {
      reportCronError({ tag: job, err, message: spec.failure });
      Sentry.captureCheckIn({ checkInId, monitorSlug: job, status: "error" });
    } finally {
      running = false;
    }
  }, { timezone });
  logger.info({ job }, `Scheduled ${spec.name} (${spec.schedule} in ${timezone})`);
}
