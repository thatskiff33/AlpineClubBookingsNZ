/**
 * Admin cron health (CT-5, #2869 for the timezone half).
 *
 * A cron schedule here is a CLUB-LOCAL SCHEDULED TIME, so every definition and
 * every "expected local time" sentence names the club's PERSISTED timezone. It
 * used to name `APP_TIME_ZONE` — the container's `TZ` — and to spell the club's
 * own zone into forty literal strings ("02:20 NZT/NZDT daily"), which was both
 * the wrong authority (`INV-CONFIG-002`) and a club hard-coded into the generic
 * product (`INV-CONFIG-001`). The caller resolves the zone and passes it in;
 * this module states no zone of its own.
 */
import { adminMenuPath } from "@/lib/admin-menu-path";
import { BOOKING_MONEY_CENSUS_CRON_SCHEDULE, BOOKING_MONEY_CENSUS_JOB_NAME } from "@/lib/booking-money-census-job";
import { FINANCE_SYNC_CRON_JOB_NAME, FINANCE_SYNC_CRON_SCHEDULE } from "@/lib/finance-sync-cron-config";
import {
  BOOKING_DIETARY_CLEAR_JOB_NAME,
  DEFAULT_PRIVACY_RETENTION_SETTINGS,
  FORMER_MEMBER_ANONYMISATION_JOB_NAME,
  PRIVACY_DATA_PRUNE_JOB_NAME,
} from "@/lib/privacy-retention-shared";
import { PAYMENTS_CRON_JOB_NAMES, type PaymentsCronTask } from "@/lib/payments-cron-jobs";
import { XERO_CASH_CREDIT_REFRESH_CRON_SCHEDULE, XERO_CRON_JOB_NAMES } from "@/lib/xero-cron-jobs";

const DAILY_STALE_AFTER_MINUTES = 36 * 60;
const THREE_HOURLY_STALE_AFTER_MINUTES = 6 * 60 + 30;
const FIFTEEN_MINUTE_STALE_AFTER_MINUTES = 60;
const THIRTY_MINUTE_STALE_AFTER_MINUTES = 90;

/** Each payments-cycle task's Cron Health row label, in row order (#5256). */
const PAYMENTS_CRON_HEALTH_LABELS: Record<PaymentsCronTask, string> = {
  onceEverAlertSweep: "Once-ever admin alert sweep",
  recovery: "Stripe payment recovery",
  internetBankingHoldRelease: "Expired Internet Banking hold release",
  xeroOutboxReap: "Stale waiting Xero invoice reaper",
  lateCaptureHeldAlert: "Held late payment alert",
  duplicateCaptureKeptAlert: "Kept card payment alert",
  combinedInvoiceCoverRelease: "Combined group invoice cover release",
  stripeBalanceEvidence: "Stripe balance evidence", // #5069
  stripeProviderPostings: "Stripe fee and payout postings", // #4520
  stripeXeroPostings: "Stripe fees and payouts queued for Xero", // #4997
  creditReleaseAsks: "Released credit payment requests", // #4253: credit released after a Xero note was spent
};

type CronHealthStatus =
  | "current"
  | "stale"
  | "failed"
  | "skipped"
  | "warning"
  | "missing"
  | "disabled"
  | "untracked"
  | "unknown";

type CronHealthSeverity = "ok" | "warning" | "error" | "info";

export interface AdminCronRun {
  id: string;
  jobName: string;
  startedAt: Date | string;
  completedAt: Date | string | null;
  durationMs: number | null;
  status: string;
  resultSummary: unknown | null;
  error: string | null;
  createdAt?: Date | string;
}

export interface AdminCronJobDefinition {
  jobName: string;
  label: string;
  schedule: string;
  timezone: string;
  expectedLocalTime: string;
  staleAfterMinutes: number | null;
  enabled: boolean;
  disabledReason: string | null;
  recordsRuns: boolean;
  note?: string;
}

interface CronHealthJob extends AdminCronJobDefinition {
  status: CronHealthStatus;
  severity: CronHealthSeverity;
  summary: string;
  staleThreshold: string | null;
  latestRunAt: string | null;
  latestRunStatus: string | null;
  latestSuccessAt: string | null;
  latestFailureAt: string | null;
}

export interface CronHealthReport {
  generatedAt: string;
  cronEnabled: boolean;
  /**
   * The zone every "expected local time" below is stated in — the zone the jobs
   * are ACTUALLY running on when that is knowable, and the configured one when
   * it is not (CT-5, #2869).
   */
  defaultTimezone: string;
  /** The club's persisted setting, which a running job only adopts on restart. */
  configuredTimezone: string;
  /**
   * The zone the scheduler pinned at boot, or `null` when neither this process
   * nor the cron leader could report one. See `@/lib/cron-runtime-zone`.
   */
  runningTimezone: string | null;
  /**
   * True when the running zone is KNOWN and differs from the configured one:
   * somebody changed the club's timezone and nothing has restarted since, so
   * every time below is the time jobs fire today, not the time they will fire
   * after the next deploy.
   */
  timezoneRestartRequired: boolean;
  jobs: CronHealthJob[];
}

function isExplicitlyEnabled(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "true";
}

function isAdminCronSchedulingEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return (env.CRON_ENABLED ?? "true").trim().toLowerCase() === "true";
}

function formatMinutes(minutes: number): string {
  if (minutes < 60) {
    return `${minutes}m`;
  }

  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;

  return remainder === 0 ? `${hours}h` : `${hours}h ${remainder}m`;
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) {
    return null;
  }

  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function toIso(value: Date | string | null | undefined): string | null {
  return toDate(value)?.toISOString() ?? null;
}

function runTime(run: AdminCronRun): number {
  return (
    toDate(run.startedAt)?.getTime() ??
    toDate(run.createdAt)?.getTime() ??
    0
  );
}

function defineCronJob(
  input: Omit<
    AdminCronJobDefinition,
    "enabled" | "disabledReason" | "recordsRuns"
  > & {
    enabled?: boolean;
    disabledReason?: string;
    recordsRuns?: boolean;
  },
  globalDisabledReason: string | null
): AdminCronJobDefinition {
  const featureEnabled = input.enabled ?? true;
  const enabled = !globalDisabledReason && featureEnabled;
  const disabledReason =
    globalDisabledReason ||
    (!featureEnabled ? input.disabledReason ?? "Cron job is disabled." : null);

  return {
    jobName: input.jobName,
    label: input.label,
    schedule: input.schedule,
    timezone: input.timezone,
    expectedLocalTime: input.expectedLocalTime,
    staleAfterMinutes: input.staleAfterMinutes,
    enabled,
    disabledReason,
    recordsRuns: input.recordsRuns ?? true,
    note: input.note,
  };
}

export function getAdminCronJobDefinitions(
  clubTimeZone: string,
  env: NodeJS.ProcessEnv = process.env
): AdminCronJobDefinition[] {
  const cronEnabled = isAdminCronSchedulingEnabled(env);
  const globalDisabledReason = cronEnabled
    ? null
    : "CRON_ENABLED is not true for this app instance.";
  const backupSchedule = env.BACKUP_CRON_SCHEDULE?.trim() || "0 3 * * *";
  const xeroMembershipRefreshEnabled = isExplicitlyEnabled(
    env.XERO_ENABLE_DAILY_MEMBERSHIP_REFRESH
  );
  return [
    defineCronJob(
      {
        // Epic #2992. The mirror's polling backstop. It appears here because
        // the push path failing is designed to be SILENT (polling covers it),
        // and this entry going stale is the one signal an operator gets that
        // the covering poll itself has stopped.
        jobName: "club-post-mirror-sync",
        label: "Club message board mirror sync",
        schedule: "0 */3 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `Every 3 hours at minute 0 in ${clubTimeZone}`,
        staleAfterMinutes: THREE_HOURLY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        // #2999. Rides the shared general cron cycle, so it carries that
        // cycle's schedule rather than one of its own. It appears here because
        // it DELETES member content: an operator needs to see that it is still
        // running, and a stale entry is how they find out it is not.
        jobName: "club-post-retention",
        label: "Club message board retention",
        schedule: "0 */3 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `Every 3 hours at minute 0 in ${clubTimeZone}`,
        staleAfterMinutes: THREE_HOURLY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        // Epic #2992. Rides the shared general cron cycle. It appears here
        // because a member can tick "share with all clubs" and reasonably
        // believe it happened: if this stops running, shares queue silently and
        // a stale entry is how an operator finds out.
        jobName: "club-post-share-retry",
        label: "Club message board share retry",
        schedule: "0 */3 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `Every 3 hours at minute 0 in ${clubTimeZone}`,
        staleAfterMinutes: THREE_HOURLY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "confirm-pending",
        label: "Pending booking confirmation",
        schedule: "0 */3 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `Every 3 hours at minute 0 in ${clubTimeZone}`,
        staleAfterMinutes: THREE_HOURLY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "group-settlement-reaper",
        label: "Stale group settlement reaper",
        schedule: "0 */3 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `Every 3 hours at minute 0 in ${clubTimeZone}`,
        staleAfterMinutes: THREE_HOURLY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        // #2553: releases the beds an abandoned HOLD-mode policy-exception
        // request reserved once its hold deadline passes, and marks the request
        // EXPIRED. An operator seeing this row is how they know abandoned holds
        // are (or are not) being returned to the pool.
        jobName: "policy-exception-hold-reaper",
        label: "Policy-exception hold reaper",
        schedule: "0 */3 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `Every 3 hours at minute 0 in ${clubTimeZone}`,
        staleAfterMinutes: THREE_HOURLY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "additional-payment-reminders",
        label: "Outstanding additional payment reminders",
        schedule: "0 */3 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `Every 3 hours at minute 0 in ${clubTimeZone}`,
        staleAfterMinutes: THREE_HOURLY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "pre-arrival-reminders",
        label: "Pre-arrival reminders",
        schedule: "0 */3 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `Every 3 hours at minute 0 in ${clubTimeZone}`,
        staleAfterMinutes: THREE_HOURLY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        // #2550: chases the unnamed "Guest 1..N" party on a member whole-lodge
        // booking before check-in. Visibility only — it never withholds a stay.
        jobName: "placeholder-guest-name-reminders",
        label: "Placeholder guest-name reminders",
        schedule: "0 */3 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `Every 3 hours at minute 0 in ${clubTimeZone}`,
        staleAfterMinutes: THREE_HOURLY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        // #2576: the backstop for the same-owner hosting-coverage queue. Escalating
        // change paths drain it inline after their own commit; this sweep is the
        // authority on completion, so a process that died mid-drain, a redeployment
        // or a transient email failure cannot leave a confirmed booking without the
        // adult-member cover its club requires and nobody told. A silent failure
        // here is therefore invisible unless it is tracked, which is what this
        // definition is for.
        jobName: "hosting-coverage-reevaluation",
        label: "Hosting coverage re-evaluation",
        schedule: "0 */3 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `Every 3 hours at minute 0 in ${clubTimeZone}`,
        staleAfterMinutes: THREE_HOURLY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "school-attendee-confirmations",
        label: "School attendee confirmations",
        schedule: "0 */3 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `Every 3 hours at minute 0 in ${clubTimeZone}`,
        staleAfterMinutes: THREE_HOURLY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "quote-expiry-reminders",
        label: "Quote expiry reminders",
        schedule: "0 */3 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `Every 3 hours at minute 0 in ${clubTimeZone}`,
        staleAfterMinutes: THREE_HOURLY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "purge-booking-requests",
        label: "Booking request retention purge",
        schedule: "0 */3 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `Every 3 hours at minute 0 in ${clubTimeZone}`,
        staleAfterMinutes: THREE_HOURLY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    // The 15-minute payments cycle (`payments-cron-runner`, #3663), each task under its own name.
    ...Object.entries(PAYMENTS_CRON_HEALTH_LABELS).map(([task, label]) =>
      defineCronJob(
        {
          jobName: PAYMENTS_CRON_JOB_NAMES[task as PaymentsCronTask],
          label,
          schedule: "*/15 * * * *",
          timezone: clubTimeZone,
          expectedLocalTime: `Every 15 minutes in ${clubTimeZone}`,
          staleAfterMinutes: FIFTEEN_MINUTE_STALE_AFTER_MINUTES,
        },
        globalDisabledReason
      )
    ),
    defineCronJob(
      {
        jobName: XERO_CRON_JOB_NAMES.memberships,
        label: "Xero membership refresh",
        schedule: "0 2 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `02:00 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
        enabled: xeroMembershipRefreshEnabled,
        disabledReason:
          "Optional safety-net disabled by XERO_ENABLE_DAILY_MEMBERSHIP_REFRESH=false; leave disabled when the 15-minute Xero reconciliation jobs are healthy, or set it to true to run a full daily membership refresh.",
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: XERO_CRON_JOB_NAMES.backfill,
        label: "Xero link backfill",
        schedule: "20 2 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `02:20 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: XERO_CRON_JOB_NAMES["link-cleanup"],
        label: "Xero stale link cleanup",
        schedule: "25 2 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `02:25 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        // #4162: runs in the link cleanup's slot, right after it.
        jobName: XERO_CRON_JOB_NAMES["bank-refund-voids"],
        label: "Voided bank-transfer refund notes",
        schedule: "25 2 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `02:25 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: XERO_CRON_JOB_NAMES.report,
        label: "Xero reconciliation report",
        schedule: "35 2 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `02:35 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: XERO_CRON_JOB_NAMES["credit-sync"],
        label: "Xero credit-sync check",
        schedule: "45 2 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `02:45 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        // #5204, #5359: its own slot, five minutes after the credit-sync check.
        jobName: XERO_CRON_JOB_NAMES["cash-credits"],
        label: "Xero overpayments and prepayments",
        schedule: XERO_CASH_CREDIT_REFRESH_CRON_SCHEDULE,
        timezone: clubTimeZone,
        expectedLocalTime: `02:50 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: XERO_CRON_JOB_NAMES.outbox,
        label: "Xero outbox processing",
        schedule: "*/15 * * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `Every 15 minutes in ${clubTimeZone}`,
        staleAfterMinutes: FIFTEEN_MINUTE_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: XERO_CRON_JOB_NAMES.retries,
        label: "Xero operation replay",
        schedule: "*/15 * * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `Every 15 minutes in ${clubTimeZone}`,
        staleAfterMinutes: FIFTEEN_MINUTE_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        // #4270: runs in the inbound reconcile's slot, right after it.
        jobName: XERO_CRON_JOB_NAMES["credit-note-mirror"],
        label: "Credit notes used in Xero",
        schedule: "*/15 * * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `Every 15 minutes in ${clubTimeZone}`,
        staleAfterMinutes: FIFTEEN_MINUTE_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: XERO_CRON_JOB_NAMES.inbound,
        label: "Xero inbound reconcile",
        schedule: "*/15 * * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `Every 15 minutes in ${clubTimeZone}`,
        staleAfterMinutes: FIFTEEN_MINUTE_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: FINANCE_SYNC_CRON_JOB_NAME,
        label: "Finance daily sync",
        schedule: FINANCE_SYNC_CRON_SCHEDULE,
        timezone: clubTimeZone,
        expectedLocalTime: `10:15 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
        note: `Runs at 10:15 in the club's own time (${clubTimeZone}). A UTC dashboard shows it at a different hour, and at a different hour again either side of a daylight-saving change.`,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "backup",
        label: "Database backup",
        schedule: backupSchedule,
        timezone: clubTimeZone,
        expectedLocalTime:
          backupSchedule === "0 3 * * *"
            ? `03:00 daily in ${clubTimeZone}`
            : `Custom BACKUP_CRON_SCHEDULE in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        // Bidirectional Other Clubs sync with the Alpine Central Server. Listed
        // unconditionally like every other optional-module cron: the job reports
        // SKIPPED while Other Clubs sync is disabled or the server is not
        // configured, and an operator seeing the row is how they know the daily
        // reconciliation is (or is not) running.
        jobName: "alpine-server-other-lodges-sync",
        label: "Alpine Central Server Other Clubs sync",
        schedule: "0 3 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `03:00 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "data-pruning",
        label: "Data pruning",
        schedule: "30 3 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `03:30 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    ...([ [PRIVACY_DATA_PRUNE_JOB_NAME, "Email and rejected-application retention"],
      [FORMER_MEMBER_ANONYMISATION_JOB_NAME, "Former member anonymisation"],
      [BOOKING_DIETARY_CLEAR_JOB_NAME, "Expired stay dietary clearing"] ] as const).map(([jobName, label]) =>
      defineCronJob({ jobName, label, schedule: "30 3 * * *", timezone: clubTimeZone,
        expectedLocalTime: `03:30 daily in ${clubTimeZone}`, staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
        note: jobName === BOOKING_DIETARY_CLEAR_JOB_NAME
          ? `Ships on: clears stay dietary notes ${DEFAULT_PRIVACY_RETENTION_SETTINGS.bookingDietaryRetentionDays} days after the stay by default. Configure in ${adminMenuPath("privacy-retention")}; switched off it records SKIPPED.`
          : `Ships off. Review ${adminMenuPath("privacy-retention")} before enabling; disabled jobs record SKIPPED.`,
      }, globalDisabledReason)),
    defineCronJob(
      {
        jobName: "draft-cleanup",
        label: "Draft cleanup",
        schedule: "0 4 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `04:00 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        // "+ Add Member Guest" (#2307, epic #2305). Listed unconditionally, like
        // every other optional-module cron: the job itself reports SKIPPED while
        // the memberGuests module is off, and an operator seeing the row is how
        // they know the pending-hold expiry is (or is not) running.
        jobName: "member-guest-consent-expiry",
        label: "Member-guest consent expiry",
        schedule: "30 4 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `04:30 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "pending-deadline-alerts",
        label: "Pending deadline alerts",
        schedule: "0 8 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `08:00 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "nomination-reminders",
        label: "Membership nomination reminders",
        schedule: "15 8 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `08:15 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "checkin-reminders",
        label: "Check-in reminders",
        schedule: "0 9 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `09:00 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "capacity-warnings",
        label: "Capacity warnings",
        schedule: "0 7 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `07:00 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "admin-digest",
        label: "Admin digest",
        schedule: "30 7 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `07:30 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "email-retry",
        label: "Email retry",
        schedule: "*/30 * * * *",
        timezone: "Server local timezone",
        expectedLocalTime: "Every 30 minutes on the app server timezone",
        staleAfterMinutes: THIRTY_MINUTE_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        // #5517: records SKIPPED until a Full Admin names a bounce mailbox on
        // Admin → System → Email deliverability, and always on a copy of the
        // live site (INV-INT-057).
        jobName: "bounce-mailbox",
        label: "Bounce mailbox",
        schedule: "10,40 * * * *",
        timezone: "Server local timezone",
        expectedLocalTime: "Every 30 minutes, at :10 and :40, on the app server timezone",
        staleAfterMinutes: THIRTY_MINUTE_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "complete-bookings",
        label: "Complete bookings",
        schedule: "0 1 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `01:00 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "hut-leader-auto-assign",
        label: "Hut leader auto-assign",
        schedule: "0 6 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `06:00 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "age-up",
        label: "Age-up member access",
        schedule: "30 6 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `06:30 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "email-inheritance-reconcile",
        label: "Email inheritance reconciliation",
        schedule: "45 6 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `06:45 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "credit-reconciliation",
        label: "Credit reconciliation",
        schedule: "0 5 * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `05:00 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: BOOKING_MONEY_CENSUS_JOB_NAME,
        label: "Booking money check",
        schedule: BOOKING_MONEY_CENSUS_CRON_SCHEDULE,
        timezone: clubTimeZone,
        expectedLocalTime: `05:30 daily in ${clubTimeZone}`,
        staleAfterMinutes: DAILY_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
    defineCronJob(
      {
        jobName: "waitlist-processor",
        label: "Waitlist processor",
        schedule: "*/30 * * * *",
        timezone: clubTimeZone,
        expectedLocalTime: `Every 30 minutes in ${clubTimeZone}`,
        staleAfterMinutes: THIRTY_MINUTE_STALE_AFTER_MINUTES,
      },
      globalDisabledReason
    ),
  ];
}

export function groupCronRunsByJob(
  runs: AdminCronRun[],
  perJobLimit = 5
): Record<string, AdminCronRun[]> {
  const grouped: Record<string, AdminCronRun[]> = {};
  const sortedRuns = [...runs].sort((a, b) => runTime(b) - runTime(a));

  for (const run of sortedRuns) {
    const bucket = (grouped[run.jobName] ??= []);
    if (bucket.length < perJobLimit) {
      bucket.push(run);
    }
  }

  return grouped;
}

function groupAllCronRunsByJob(
  runs: AdminCronRun[]
): Record<string, AdminCronRun[]> {
  const grouped: Record<string, AdminCronRun[]> = {};
  const sortedRuns = [...runs].sort((a, b) => runTime(b) - runTime(a));

  for (const run of sortedRuns) {
    (grouped[run.jobName] ??= []).push(run);
  }

  return grouped;
}

function createUnknownJobDefinition(jobName: string): AdminCronJobDefinition {
  return {
    jobName,
    label: jobName,
    schedule: "Unregistered",
    timezone: "Unknown",
    expectedLocalTime: "Not registered in admin cron health metadata",
    staleAfterMinutes: null,
    enabled: true,
    disabledReason: null,
    recordsRuns: true,
    note:
      "This job has CronJobRun history but is not listed in the admin cron metadata.",
  };
}

function runWarning(run: AdminCronRun): string | null {
  const summary = run.resultSummary;
  if (!summary || typeof summary !== "object") return null;
  const warning = (summary as { warning?: unknown }).warning;
  return typeof warning === "string" && warning ? warning : null;
}

function classifyCronJob(
  definition: AdminCronJobDefinition,
  runs: AdminCronRun[],
  now: Date
): CronHealthJob {
  const latestRun = runs[0] ?? null;
  const latestSuccess = runs.find((run) => run.status === "SUCCESS") ?? null;
  const latestFailure = runs.find((run) => run.status === "FAILURE") ?? null;
  const latestRunAt = toIso(latestRun?.completedAt ?? latestRun?.startedAt);
  const latestSuccessAt = toIso(
    latestSuccess?.completedAt ?? latestSuccess?.startedAt
  );
  const latestFailureAt = toIso(
    latestFailure?.completedAt ?? latestFailure?.startedAt
  );
  const staleThreshold =
    definition.staleAfterMinutes === null
      ? null
      : formatMinutes(definition.staleAfterMinutes);
  const base = {
    ...definition,
    staleThreshold,
    latestRunAt,
    latestRunStatus: latestRun?.status ?? null,
    latestSuccessAt,
    latestFailureAt,
  };

  if (!definition.enabled) {
    return {
      ...base,
      status: "disabled",
      severity: "info",
      summary: definition.disabledReason ?? "Cron scheduling is disabled.",
    };
  }

  if (!definition.recordsRuns) {
    return {
      ...base,
      status: "untracked",
      severity: "info",
      summary: "This scheduled job does not write CronJobRun history.",
    };
  }

  if (!latestRun) {
    return {
      ...base,
      status: "missing",
      severity: "warning",
      summary: "No CronJobRun history has been recorded for this job yet.",
    };
  }

  if (latestRun.status === "FAILURE") {
    return {
      ...base,
      status: "failed",
      severity: "error",
      summary: latestRun.error
        ? `Latest run failed: ${latestRun.error}`
        : "Latest run failed.",
    };
  }

  if (definition.staleAfterMinutes !== null && latestSuccess) {
    const latestSuccessDate = toDate(
      latestSuccess.completedAt ?? latestSuccess.startedAt
    );
    if (
      latestSuccessDate &&
      now.getTime() - latestSuccessDate.getTime() >
        definition.staleAfterMinutes * 60 * 1000
    ) {
      return {
        ...base,
        status: "stale",
        severity: "warning",
        summary: `Latest successful run is older than the ${staleThreshold} freshness threshold.`,
      };
    }
  }

  if (latestRun.status === "SKIPPED") {
    return {
      ...base,
      status: "skipped",
      severity: "warning",
      summary: latestSuccess
        ? "Latest run was skipped; the most recent successful run is still within the freshness threshold."
        : "Latest run was skipped and no successful run has been recorded yet.",
    };
  }

  // #3663: a SUCCESS row whose task attached a `warning` (item failures it
  // will retry) — the task ran, so freshness holds, but it is not healthy.
  const warning = runWarning(latestRun);
  if (latestRun.status === "SUCCESS" && warning) {
    return {
      ...base,
      status: "warning",
      severity: "warning",
      summary: `Latest run completed with a warning: ${warning}`,
    };
  }

  if (latestRun.status === "SUCCESS") {
    return {
      ...base,
      status: "current",
      severity: "ok",
      summary: staleThreshold
        ? `Latest successful run is within the ${staleThreshold} freshness threshold.`
        : "Latest successful run is current.",
    };
  }

  return {
    ...base,
    status: "unknown",
    severity: "warning",
    summary: `Latest run used unrecognised status ${latestRun.status}.`,
  };
}

export function buildCronHealthReport({
  runs,
  clubTimeZone,
  runningTimeZone = null,
  now = new Date(),
  definitions,
}: {
  runs: AdminCronRun[];
  /**
   * The club's PERSISTED civil-time zone — see the module doc (CT-5, #2869).
   * This is the setting, which a job already registered with `node-cron` only
   * adopts when the process restarts.
   */
  clubTimeZone: string;
  /**
   * The zone the scheduler is actually running on, when it can be established.
   * `null` means unknown, not "the same": the report then states the configured
   * zone and says so, rather than asserting an hour no job will fire at.
   */
  runningTimeZone?: string | null;
  now?: Date;
  definitions: AdminCronJobDefinition[];
}): CronHealthReport {
  const runsByJob = groupAllCronRunsByJob(runs);
  const knownJobNames = new Set(definitions.map((definition) => definition.jobName));
  const unknownDefinitions = Object.keys(runsByJob)
    .filter((jobName) => !knownJobNames.has(jobName))
    .sort()
    .map(createUnknownJobDefinition);

  return {
    generatedAt: now.toISOString(),
    cronEnabled: definitions.some((definition) => definition.enabled),
    defaultTimezone: runningTimeZone ?? clubTimeZone,
    configuredTimezone: clubTimeZone,
    runningTimezone: runningTimeZone,
    timezoneRestartRequired:
      runningTimeZone !== null && runningTimeZone !== clubTimeZone,
    jobs: [...definitions, ...unknownDefinitions].map((definition) =>
      classifyCronJob(definition, runsByJob[definition.jobName] ?? [], now)
    ),
  };
}
