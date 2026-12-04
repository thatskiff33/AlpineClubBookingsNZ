import { PAYMENTS_CRON_SENTRY_MONITOR_SLUG } from "@/lib/payments-cron-jobs";
import { XERO_CASH_CREDIT_REFRESH_CRON_SCHEDULE, XERO_CRON_JOB_NAMES } from "@/lib/xero-cron-jobs";

/**
 * THE CLUB'S CIVIL-TIME ZONE FOR EVERY SCHEDULED JOB (CT-5, #2869; epic #2988).
 *
 * A cron expression like `0 1 * * *` is a CLUB-LOCAL SCHEDULED TIME — "one in
 * the morning, where the club is" — and `node-cron` needs a named zone to turn
 * it into an instant. That zone used to be `APP_TIME_ZONE`, which is
 * `process.env.TZ || NEXT_PUBLIC_TZ || "Pacific/Auckland"`: the CONTAINER's
 * zone. Moving the deployment to another region therefore moved every job, and
 * the epic's rule is the opposite — machine timezone is irrelevant and the
 * club's persisted zone is the sole civil-time authority (`INV-CONFIG-002`).
 *
 * It is resolved ONCE, at boot, before any job is registered. `node-cron` reads
 * the `timezone` option when a job is scheduled and nothing re-reads it
 * afterwards, so a club that changes its timezone through the guarded admin
 * maintenance page keeps the old schedule until the next restart. That is stated
 * here rather than left to be discovered, and it is the same restart-scoped
 * contract the Sentry monitor definitions below already have.
 */
let clubCronTimeZone: string | null = null;

/**
 * The resolved club zone. Throws rather than falling back, because a fallback
 * here would be the environment authority this change exists to remove — and
 * every caller runs after the boot resolution below has assigned it.
 */
function cronTimeZone(): string {
  if (clubCronTimeZone === null) {
    throw new Error(
      "Cron timezone requested before the club's persisted timezone was resolved at boot.",
    );
  }
  return clubCronTimeZone;
}

function sentryCronMonitorConfig(
  schedule: string,
  options: { checkinMargin?: number; maxRuntime?: number } = {}
) {
  return {
    schedule: { type: "crontab" as const, value: schedule },
    timezone: cronTimeZone(),
    ...options,
  };
}

/**
 * Next.js instrumentation hook.
 * Runs once when the server starts.
 * Initializes Sentry and schedules cron jobs.
 */
export async function register() {
  // OBS-01: Initialize Sentry for the Node.js runtime
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("../sentry.server.config");

    // #1912: warm the HTML-email brand palette from the persisted Site Style
    // theme so the first email after a cold start uses the configured colours,
    // not the built-in default. Best-effort and runs regardless of cron config;
    // it never blocks or fails startup. Since #2900 it is an optimisation, not
    // the guarantee: if it fails, the render gate (`renderEmailHtml`) loads the
    // palette before any themed HTML is built, so a failed prime costs the
    // first email a bounded wait rather than the wrong brand.
    try {
      const { primeEmailPalette } = await import("./lib/email-theme");
      await primeEmailPalette();
    } catch {
      // Ignore — the email palette self-warms in the background on first use.
    }

    // CT-5 (#2869): the same warm point for the club's civil TIME. Email
    // templates are synchronous, so they read the club's timezone from a
    // module-level cache (`email-templates/club-time.ts`); priming it here means
    // the first email after a cold start is dated in the club's PERSISTED zone
    // rather than in whatever `TZ` this container carries. Best-effort and
    // never fatal: the accessor falls back to the environment seed — which is
    // the zone those emails used before this change — and self-warms on a TTL.
    try {
      const { primeEmailClubTimeZone } = await import(
        "./lib/email-templates-club-time"
      );
      await primeEmailClubTimeZone();
    } catch {
      // Ignore — the email club-time cache self-warms in the background.
    }

    // #1943 (C2): boot-time config self-heal. Copies each registered setting's
    // current EFFECTIVE config value into its DB row IFF that row is absent, so
    // later epic-#1943 collapse children can drop their file/env fallback
    // without stranding a live deploy (`prisma migrate deploy` runs, but the
    // seed never does and a SQL migration cannot read config/club.json).
    // Create-if-absent, idempotent, and blue/green-safe. Best-effort: it runs
    // on every Node boot regardless of cron config and can never block or fail
    // startup. `runConfigSelfHeal` already swallows per-step errors; the outer
    // try/catch guards the dynamic imports themselves.
    try {
      const { prisma } = await import("./lib/prisma");
      const { runConfigSelfHeal } = await import("./lib/config-self-heal");
      await runConfigSelfHeal({ db: prisma });
    } catch (err) {
      const { default: logger } = await import("./lib/logger");
      logger.warn(
        { err, scope: "config-self-heal" },
        "Boot-time config self-heal did not run (non-fatal)",
      );
    }

    // #2021 (residual of #1986 / #2015): the email-identity env vars removed in
    // #1986 (EMAIL_FROM_NAME / SUPPORT_EMAIL / CONTACT_EMAIL /
    // NEXT_PUBLIC_CONTACT_EMAIL) are no longer read. If a deployment still sets
    // one, warn ONCE at boot that its value is ignored and email identity is
    // admin-managed (Admin → Email Messages). Best-effort: its own try/catch,
    // greppable scope, and it can never block or fail startup.
    try {
      const { getIgnoredEmailEnvWarning } = await import("./lib/ignored-email-env");
      const ignoredEmailEnv = getIgnoredEmailEnvWarning(process.env);
      if (ignoredEmailEnv) {
        const { default: logger } = await import("./lib/logger");
        logger.warn(
          { scope: "ignored-email-env", vars: ignoredEmailEnv.vars },
          ignoredEmailEnv.message,
        );
      }
    } catch {
      // Ignore — a boot-time advisory warning must never block startup.
    }

    // #1988 (C9): boot-time config-bundle auto-import (ADR-003, DR / clone).
    // Runs AFTER the self-heal. When CONFIG_BUNDLE_IMPORT_PATH names a readable
    // bundle AND the database is empty of non-seed configuration (the six
    // "no operator footprint" signals — see bootstrap-import.ts), it applies
    // the bundle non-interactively through the same validated import pipeline
    // the admin route uses (untrusted-input validation, allowlist, DMMF
    // type-checks, atomic upsert-only transaction, audit). It fails CLOSED — a
    // non-empty target, a malformed/oversized bundle, or any I/O/apply failure
    // refuses and writes nothing; the emptiness probe is re-run inside the
    // apply advisory lock, so on a multi-replica boot exactly one replica
    // applies and the others log a calm INFO refusal. Best-effort:
    // `runConfigBootstrapImport` never throws, and this outer try/catch
    // additionally guards the dynamic imports so a bootstrap bundle can never
    // block or fail startup. A successful apply re-warms the identity/email
    // caches primed earlier this boot so the imported values take effect
    // immediately.
    try {
      const { prisma } = await import("./lib/prisma");
      const { runConfigBootstrapImport } = await import(
        "./lib/config-transfer/bootstrap-import"
      );
      const bootstrap = await runConfigBootstrapImport({ db: prisma });
      if (bootstrap.outcome === "applied") {
        try {
          const { primeEmailPalette } = await import("./lib/email-theme");
          const { primeClubIdentitySync } = await import(
            "./lib/club-identity-settings"
          );
          await primeEmailPalette();
          await primeClubIdentitySync();
        } catch {
          // Non-fatal: both caches self-warm on first use.
        }
      }
    } catch (err) {
      const { default: logger } = await import("./lib/logger");
      logger.warn(
        { err, scope: "config-bootstrap-import" },
        "Boot-time config bundle auto-import did not run (non-fatal)",
      );
    }

    // ENV-SAFETY 1 (#3034, epic #2986): say at boot what this installation IS,
    // whenever that is not the ordinary answer — UNKNOWN at error level because
    // it is a fault, and a confirmed COPY at info level because it is not (the
    // else-branch below carries the measurement behind that choice). From this
    // release on, an UNKNOWN role fails closed — member email and Xero writes are
    // held back — and an operator who upgraded without setting
    // APP_ENVIRONMENT_ROLE needs to learn that from the log they are already
    // watching, not from a member asking why they stopped getting confirmations.
    //
    // IT LIVES IN THIS BLOCK, NOT AT THE END OF `register()`, and that is
    // load-bearing rather than tidy. The second `NEXT_RUNTIME === "nodejs"` block
    // below `return`s early when CRON_ENABLED is false — which is exactly what
    // app_blue and app_green set — so the end of this function is never reached on
    // the containers that serve traffic. Here it runs on every Node boot,
    // alongside the palette prime and the config self-heal.
    //
    // THE SENTENCE COMES FROM THE RESOLVER, not from here, and that is the whole
    // of this block's care (#3034 review). UNKNOWN has THREE causes and only two
    // of them are "the variable is not set": the third is a perfectly valid
    // `production` declaration whose safer override could not be READ, which is
    // what happens when somebody starts the app before running
    // `prisma migrate deploy` — the table does not exist, the read throws, and the
    // resolver correctly answers UNKNOWN. A fixed sentence naming
    // APP_ENVIRONMENT_ROLE would then send that operator to fix a variable that
    // is already right, and never mention the repair that works. `resolution.notes`
    // exists precisely so each case explains itself, so the notes ARE the message.
    //
    // Best-effort, in its own try/catch, and it can never block or fail startup:
    // a configuration advisory that stops the site coming up would be a worse
    // fault than the one it reports. The structured fields carry the two source
    // KINDS and nothing else — never `declaration.raw`, which is operator text,
    // and nothing from the database.
    try {
      const { resolveEnvironmentRole } = await import("./lib/environment-role");
      const resolution = await resolveEnvironmentRole();
      if (resolution.role === "UNKNOWN") {
        const { default: logger } = await import("./lib/logger");
        logger.error(
          {
            scope: "environment-role",
            declaration: resolution.declaration.kind,
            override: resolution.databaseOverride.kind,
          },
          `This installation's environment role is UNKNOWN, so anything whose safety depends on knowing whether these are the club's real members — sending email to members, writing to the club's Xero organisation — is held back until it is resolved. ${resolution.notes.join(" ")} See docs/guides/environment-role.md.`,
        );
      } else if (resolution.role === "NON_PRODUCTION") {
        /*
          A CONFIRMED COPY SAYS SO TOO, once, at boot.

          This is the one hole the deploy cannot close. The production deploy
          refuses a `.env` that says non-production and re-reads each container's
          own declaration before the cutover — but a site brought up by hand with
          `docker compose up` runs none of that, comes up as a copy, and holds back
          mail its members are waiting for. Nothing about the DATA can tell that
          case from a legitimate copy: a copy is restored FROM production, so it
          contains exactly the same real members. What can tell them apart is
          somebody reading this line and knowing it is wrong — which is why it
          names the source that decided it, so they know whether to look at the
          `.env` or at /admin/environment rather than guessing between two
          settings whose names differ by one word.

          INFO, NOT WARN, AND THAT WAS MEASURED RATHER THAN PREFERRED. It is not
          a fault — a copy declaring itself a copy is the system working — so
          `warn` would be the wrong volume on its own. It was also the wrong
          LEVEL at the time, for a concrete reason: the now-removed
          `measurement/current-main-refresh/run-log-noise.sh` (MC-09, harness
          deleted by #3382) failed any warning-or-error signature repeated
          three times across the producer logs, and eight of its eleven
          producers `--force-recreate app`d inside their own `docker logs
          --since` window, so one line per boot was one line per producer. It
          also text-classified any line by WORDS regardless of level, which is
          why the sentence below still deliberately says "held back" and not
          "failed" — worth keeping even with the analyser gone, since it is
          the more accurate word for what a copy does to outbound mail.

          Same best-effort try/catch as the UNKNOWN branch above, and the same
          rule about the structured fields: the two source KINDS and the decision,
          never `declaration.raw`, which is operator text.
        */
        const { default: logger } = await import("./lib/logger");
        logger.info(
          {
            scope: "environment-role",
            role: resolution.role,
            decidedBy: resolution.decidedBy,
            declaration: resolution.declaration.kind,
            override: resolution.databaseOverride.kind,
          },
          `This installation is running as a COPY: its environment role is NON_PRODUCTION, decided by ${
            resolution.decidedBy === "database-safer-override"
              ? "the safer override in this database, which an administrator switched on — it can be switched off again at /admin/environment"
              : "this deployment's own APP_ENVIRONMENT_ROLE=non-production setting"
          }. Application email to members and writes to the club's real Xero organisation are held back on a copy rather than sent. If this IS the club's live site then that answer is wrong: ${
            resolution.decidedBy === "database-safer-override"
              ? "switch the safer override off at /admin/environment"
              : "set APP_ENVIRONMENT_ROLE=production in this deployment's environment and restart"
          }. See docs/guides/environment-role.md.`,
        );
      }
    } catch {
      // Ignore — a boot-time advisory must never block startup. The setup
      // checklist and /admin/environment report the same state on demand.
    }
  }

  if (process.env.NEXT_RUNTIME === "edge") {
    await import("../sentry.edge.config");
  }

  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { default: logger } = await import("./lib/logger");
    const cronEnabled = (process.env.CRON_ENABLED ?? "true").toLowerCase() === "true";

    if (!cronEnabled) {
      logger.info(
        { cronEnabled: process.env.CRON_ENABLED ?? "true" },
        "Cron scheduling disabled for this app instance"
      );
      return;
    }

    const cron = await import("node-cron");
    const Sentry = await import("@sentry/nextjs");
    const { prisma } = await import("./lib/prisma");
    const { deleteDraftBookingDependents } = await import("./lib/draft-booking-cleanup");
    const { isXeroDailyMembershipRefreshEnabled } = await import("./lib/xero-feature-flags");
    const { isEffectiveModuleEnabled } = await import("./lib/admin-modules");
    const { reportCronError } = await import("./lib/observability-bridge");

    // Verify Prisma client is ready before starting cron jobs
    let databaseReady = true;
    try {
      await prisma.$queryRawUnsafe("SELECT 1");
      logger.info("Prisma client verified — database connection OK");
    } catch (err) {
      databaseReady = false;
      logger.error({ err }, "Prisma client startup check failed — cron jobs may be unreliable");
      Sentry.captureException(err);
    }

    /*
      THE CLUB'S PERSISTED CIVIL-TIME ZONE, resolved before the first
      `cron.schedule(...)` so every job below is registered against it rather
      than against the container's `TZ` (CT-5, #2869; INV-CONFIG-002).

      IT RUNS AFTER THE READINESS PROBE ABOVE, deliberately (#2869 review). It
      used to run before it, and `readClubTimeZoneOutsideRequest()` never
      throws — so a database that was not up yet pinned all 25 jobs to the
      environment seed for the life of the process while the log line beside it
      read "Resolved the club timezone for scheduled jobs", which is
      indistinguishable from success.

      SO THE OUTCOME IS NAMED. `resolveClubTimeZoneOutsideRequest()` reports
      whether the answer is the club's own persisted setting or a fallback, and
      a fallback is logged as a WARNING that says which and why. Note the
      tension it exposes, which is real and not resolved here: CT-1's self-heal
      refuses to GUESS a location when `TZ` is unset or names no place, and this
      resolver then schedules 25 jobs against `Pacific/Auckland` anyway, because
      `node-cron` must be handed some named zone. The honest form of that is a
      warning naming the guess, which is what this writes.
    */
    const { resolveClubTimeZoneOutsideRequest } = await import(
      "./lib/club-time-zone-runtime"
    );
    const { publishCronRuntimeZone } = await import("./lib/cron-runtime-zone");
    const clubZoneResolution = await resolveClubTimeZoneOutsideRequest();
    clubCronTimeZone = clubZoneResolution.zone;
    publishCronRuntimeZone(clubCronTimeZone);
    if (clubZoneResolution.source === "persisted") {
      logger.info(
        { clubTimeZone: clubCronTimeZone, source: clubZoneResolution.source },
        "Scheduled jobs will run on the club's persisted timezone",
      );
    } else {
      logger.warn(
        {
          clubTimeZone: clubCronTimeZone,
          source: clubZoneResolution.source,
          readFailed: clubZoneResolution.readFailed,
          databaseReady,
        },
        clubZoneResolution.readFailed
          ? "The club's persisted timezone could not be read at boot; every scheduled job below is pinned to a fallback zone until this process is restarted"
          : "No club timezone is configured; every scheduled job below is pinned to a fallback zone. Set it on Admin → Club Time Zone and restart",
      );
    }

    // Overlap guards: prevent concurrent execution of the same cron job
    let isGeneralCronRunning = false;
    let isXeroCronRunning = false;
    let isXeroBackfillCronRunning = false;
    let isXeroLinkCleanupCronRunning = false;
    let isXeroReportCronRunning = false;
    let isXeroReplayCronRunning = false;
    let isXeroCreditSyncCronRunning = false;
    let isXeroCashCreditRefreshCronRunning = false;
    let isPaymentsCronRunning = false;
    let isWaitlistCronRunning = false;

    // Helper: record a cron job run
    async function recordCronRun(
      jobName: string,
      startedAt: Date,
      status: string,
      resultSummary?: Record<string, unknown>,
      error?: string
    ) {
      const completedAt = new Date();
      const durationMs = completedAt.getTime() - startedAt.getTime();
      try {
        await prisma.cronJobRun.create({
          data: {
            jobName,
            startedAt,
            completedAt,
            durationMs,
            status,
            resultSummary: resultSummary ? JSON.parse(JSON.stringify(resultSummary)) : undefined,
            error: error ?? undefined,
          },
        });
      } catch (err) {
        logger.error({ err, job: jobName }, "Failed to record cron job run");
      }
    }

    // OBS-03: General booking and public-request cron cycle (every 3 hours)
    cron.default.schedule("0 */3 * * *", async () => {
      if (isGeneralCronRunning) {
        logger.info({ job: "general-cron" }, "Already running, skipping");
        return;
      }
      isGeneralCronRunning = true;
      logger.info(
        { job: "general-cron" },
        "Running booking and public-request cron cycle"
      );

      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: "confirm-pending-bookings", status: "in_progress" },
        sentryCronMonitorConfig("0 */3 * * *", { checkinMargin: 10, maxRuntime: 30 })
      );

      try {
        const { runGeneralCronCycle } = await import(
          "./lib/general-cron-runner"
        );
        const result = await runGeneralCronCycle();
        logger.info(
          {
            job: "general-cron",
            confirmed: result.confirmPending?.confirmedBookingIds.length ?? 0,
            bumped: result.confirmPending?.bumpedBookingIds.length ?? 0,
            // #1993 Part A: split children auto-cancelled at end of check-in day.
            cancelled: result.confirmPending?.cancelledBookingIds.length ?? 0,
            failed: result.confirmPending?.failedBookingIds.length ?? 0,
            preArrivalSent:
              result.preArrivalReminders?.sentBookingIds.length ?? 0,
            quotesReminded:
              result.quoteExpiryReminders?.remindedCount ?? 0,
          },
          "Booking and public-request cron cycle complete"
        );
        Sentry.captureCheckIn({ checkInId, monitorSlug: "confirm-pending-bookings", status: "ok" });
      } catch (err) {
        // Each failed task already bridged to Sentry per-job inside the general
        // cron runner (reportCronError), so the cycle-level catch only logs the
        // aggregate + marks the monitor check-in to avoid a double-send.
        logger.error({ err, job: "general-cron" }, "Error in booking and public-request cron cycle");
        Sentry.captureCheckIn({ checkInId, monitorSlug: "confirm-pending-bookings", status: "error" });
      } finally {
        isGeneralCronRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info(
      { job: "general-cron" },
      "Scheduled booking and public-request cron cycle (every 3 hours)"
    );

    cron.default.schedule("*/15 * * * *", async () => {
      if (isPaymentsCronRunning) {
        logger.info({ job: "payments-cron" }, "Already running, skipping");
        return;
      }
      isPaymentsCronRunning = true;

      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: PAYMENTS_CRON_SENTRY_MONITOR_SLUG, status: "in_progress" },
        sentryCronMonitorConfig("*/15 * * * *", { checkinMargin: 5, maxRuntime: 10 })
      );

      try {
        // #3663: the cycle `POST /api/cron/payments` runs; the runner isolates and records each task.
        const { runPaymentsCronCycle } = await import("./lib/payments-cron-runner");
        const result = await runPaymentsCronCycle();
        logger.info({ job: "payments-cron", ...result }, "Payments cron cycle complete");
        Sentry.captureCheckIn({ checkInId, monitorSlug: PAYMENTS_CRON_SENTRY_MONITOR_SLUG, status: "ok" });
      } catch (err) {
        // Failed tasks already bridged to Sentry and recorded FAILURE in the runner.
        logger.error({ err, job: "payments-cron" }, "Error in payments cron cycle");
        Sentry.captureCheckIn({ checkInId, monitorSlug: PAYMENTS_CRON_SENTRY_MONITOR_SLUG, status: "error" });
      } finally {
        isPaymentsCronRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info({ job: "payments-cron" }, "Scheduled payments cycle (every 15 minutes)");

    // OBS-03: Cron job 2 - Xero membership refresh safety net (daily at 2 AM)
    if (isXeroDailyMembershipRefreshEnabled()) {
      cron.default.schedule("0 2 * * *", async () => {
        if (isXeroCronRunning) {
          logger.info({ job: XERO_CRON_JOB_NAMES.memberships }, "Already running, skipping");
          return;
        }
        isXeroCronRunning = true;
        logger.info(
          { job: XERO_CRON_JOB_NAMES.memberships },
          "Running daily Xero membership safety-net refresh"
        );

        const checkInId = Sentry.captureCheckIn(
          { monitorSlug: XERO_CRON_JOB_NAMES.memberships, status: "in_progress" },
          sentryCronMonitorConfig("0 2 * * *", { checkinMargin: 10, maxRuntime: 60 })
        );

        try {
          const { runXeroCronTasks } = await import(
            "./lib/xero-cron-runner"
          );
          const result = await runXeroCronTasks("memberships");
          logger.info(
            { job: XERO_CRON_JOB_NAMES.memberships, result: result.membershipRefresh },
            "Xero membership safety-net refresh complete"
          );
          Sentry.captureCheckIn({ checkInId, monitorSlug: XERO_CRON_JOB_NAMES.memberships, status: "ok" });
        } catch (err) {
          reportCronError({
            tag: XERO_CRON_JOB_NAMES.memberships,
            err,
            message: "Error running Xero membership safety-net refresh",
          });
          Sentry.captureCheckIn({ checkInId, monitorSlug: XERO_CRON_JOB_NAMES.memberships, status: "error" });
        } finally {
          isXeroCronRunning = false;
        }
      }, { timezone: cronTimeZone() });

      logger.info(
        { job: XERO_CRON_JOB_NAMES.memberships },
        `Scheduled Xero membership safety-net refresh (daily at 2 AM ${cronTimeZone()})`
      );
    } else {
      logger.info(
        { job: XERO_CRON_JOB_NAMES.memberships },
        "Xero membership refresh disabled by XERO_ENABLE_DAILY_MEMBERSHIP_REFRESH"
      );
    }

    // Historical Xero link backfill (daily at 2:20 AM club time)
    cron.default.schedule("20 2 * * *", async () => {
      if (isXeroBackfillCronRunning) {
        logger.info({ job: XERO_CRON_JOB_NAMES.backfill }, "Already running, skipping");
        return;
      }
      isXeroBackfillCronRunning = true;
      logger.info({ job: XERO_CRON_JOB_NAMES.backfill }, "Backfilling canonical Xero links into the ledger");

      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: XERO_CRON_JOB_NAMES.backfill, status: "in_progress" },
        sentryCronMonitorConfig("20 2 * * *", { checkinMargin: 10, maxRuntime: 30 })
      );

      try {
        const { runXeroCronTasks } = await import(
          "./lib/xero-cron-runner"
        );
        const result = await runXeroCronTasks("backfill", {
          includeLinkCleanupForBackfill: false,
        });
        logger.info(
          { job: XERO_CRON_JOB_NAMES.backfill, result: result.linkBackfill },
          "Xero link backfill complete"
        );
        Sentry.captureCheckIn({ checkInId, monitorSlug: XERO_CRON_JOB_NAMES.backfill, status: "ok" });
      } catch (err) {
        reportCronError({ tag: XERO_CRON_JOB_NAMES.backfill, err, message: "Error backfilling historical Xero links" });
        Sentry.captureCheckIn({ checkInId, monitorSlug: XERO_CRON_JOB_NAMES.backfill, status: "error" });
      } finally {
        isXeroBackfillCronRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info({ job: XERO_CRON_JOB_NAMES.backfill }, `Scheduled Xero link backfill (daily at 2:20 AM ${cronTimeZone()})`);

    // Stale canonical Xero link cleanup (daily at 2:25 AM club time)
    cron.default.schedule("25 2 * * *", async () => {
      if (isXeroLinkCleanupCronRunning) {
        logger.info({ job: XERO_CRON_JOB_NAMES["link-cleanup"] }, "Already running, skipping");
        return;
      }
      isXeroLinkCleanupCronRunning = true;
      logger.info({ job: XERO_CRON_JOB_NAMES["link-cleanup"] }, "Cleaning stale canonical Xero links");

      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: XERO_CRON_JOB_NAMES["link-cleanup"], status: "in_progress" },
        sentryCronMonitorConfig("25 2 * * *", { checkinMargin: 10, maxRuntime: 30 })
      );

      try {
        const { runXeroCronTaskList } = await import(
          "./lib/xero-cron-runner"
        );
        // #4162: the voided bank-transfer refund notes' follow-up runs right
        // after the cleanup, whose #4161 heal turns voided mirrors off
        // (report-only unless XERO_ENABLE_BANK_REFUND_VOID_WRITES=true).
        const result = await runXeroCronTaskList(["link-cleanup", "bank-refund-voids"], { taskLabel: "link-cleanup" });
        logger.info(
          { job: XERO_CRON_JOB_NAMES["link-cleanup"], result: result.linkCleanup, bankRefundVoidFollowUp: result.bankRefundVoidFollowUp },
          "Xero stale link cleanup complete"
        );
        Sentry.captureCheckIn({ checkInId, monitorSlug: XERO_CRON_JOB_NAMES["link-cleanup"], status: "ok" });
      } catch (err) {
        reportCronError({ tag: XERO_CRON_JOB_NAMES["link-cleanup"], err, message: "Error cleaning stale Xero links" });
        Sentry.captureCheckIn({ checkInId, monitorSlug: XERO_CRON_JOB_NAMES["link-cleanup"], status: "error" });
      } finally {
        isXeroLinkCleanupCronRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info({ job: XERO_CRON_JOB_NAMES["link-cleanup"] }, `Scheduled Xero stale link cleanup (daily at 2:25 AM ${cronTimeZone()})`);

    // Nightly Xero reconciliation report (daily at 2:35 AM club time)
    cron.default.schedule("35 2 * * *", async () => {
      if (isXeroReportCronRunning) {
        logger.info({ job: XERO_CRON_JOB_NAMES.report }, "Already running, skipping");
        return;
      }
      isXeroReportCronRunning = true;
      logger.info({ job: XERO_CRON_JOB_NAMES.report }, "Building nightly Xero reconciliation report");

      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: XERO_CRON_JOB_NAMES.report, status: "in_progress" },
        sentryCronMonitorConfig("35 2 * * *", { checkinMargin: 10, maxRuntime: 30 })
      );

      try {
        const { runXeroCronTasks } = await import("./lib/xero-cron-runner");
        const result = await runXeroCronTasks("report");
        logger.info(
          { job: XERO_CRON_JOB_NAMES.report, result: result.reconciliationReport },
          "Xero reconciliation report complete"
        );
        Sentry.captureCheckIn({ checkInId, monitorSlug: XERO_CRON_JOB_NAMES.report, status: "ok" });
      } catch (err) {
        reportCronError({ tag: XERO_CRON_JOB_NAMES.report, err, message: "Error building Xero reconciliation report" });
        Sentry.captureCheckIn({ checkInId, monitorSlug: XERO_CRON_JOB_NAMES.report, status: "error" });
      } finally {
        isXeroReportCronRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info(
      { job: XERO_CRON_JOB_NAMES.report },
      `Scheduled Xero reconciliation report (daily at 2:35 AM ${cronTimeZone()})`
    );

    // #2501: Xero credit-sync checker (daily at 2:45 AM club time). Reconciles
    // BookingApp's stamped applied credit against Xero's live invoice
    // allocations and warns admins on drift. Read-only, fail-safe, and
    // internally throttled to ~daily, so a mid-cycle overlap simply skips.
    cron.default.schedule("45 2 * * *", async () => {
      if (isXeroCreditSyncCronRunning) {
        logger.info({ job: XERO_CRON_JOB_NAMES["credit-sync"] }, "Already running, skipping");
        return;
      }
      isXeroCreditSyncCronRunning = true;
      logger.info({ job: XERO_CRON_JOB_NAMES["credit-sync"] }, "Reconciling BookingApp credit against Xero allocations");

      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: XERO_CRON_JOB_NAMES["credit-sync"], status: "in_progress" },
        sentryCronMonitorConfig("45 2 * * *", { checkinMargin: 10, maxRuntime: 30 })
      );

      try {
        const { runXeroCronTasks } = await import("./lib/xero-cron-runner");
        const result = await runXeroCronTasks("credit-sync");
        logger.info(
          { job: XERO_CRON_JOB_NAMES["credit-sync"], result: result.creditSyncCheck },
          "Xero credit-sync check complete"
        );
        Sentry.captureCheckIn({ checkInId, monitorSlug: XERO_CRON_JOB_NAMES["credit-sync"], status: "ok" });
      } catch (err) {
        reportCronError({ tag: XERO_CRON_JOB_NAMES["credit-sync"], err, message: "Error in the Xero credit-sync check" });
        Sentry.captureCheckIn({ checkInId, monitorSlug: XERO_CRON_JOB_NAMES["credit-sync"], status: "error" });
      } finally {
        isXeroCreditSyncCronRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info(
      { job: XERO_CRON_JOB_NAMES["credit-sync"] },
      `Scheduled Xero credit-sync check (daily at 2:45 AM ${cronTimeZone()})`
    );

    // #5204, #5359: Xero overpayment and prepayment refresh (daily at 2:50 AM
    // club time), the finance queue's snapshot. It has its own slot and Sentry
    // monitor so a failed or slow Xero read alerts under its own name and never
    // counts against the credit-sync check's.
    cron.default.schedule(XERO_CASH_CREDIT_REFRESH_CRON_SCHEDULE, async () => {
      if (isXeroCashCreditRefreshCronRunning) {
        logger.info({ job: XERO_CRON_JOB_NAMES["cash-credits"] }, "Already running, skipping");
        return;
      }
      isXeroCashCreditRefreshCronRunning = true;
      logger.info({ job: XERO_CRON_JOB_NAMES["cash-credits"] }, "Refreshing unallocated Xero overpayments and prepayments");

      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: XERO_CRON_JOB_NAMES["cash-credits"], status: "in_progress" },
        sentryCronMonitorConfig(XERO_CASH_CREDIT_REFRESH_CRON_SCHEDULE, { checkinMargin: 10, maxRuntime: 30 })
      );

      try {
        const { runXeroCronTasks } = await import("./lib/xero-cron-runner");
        const result = await runXeroCronTasks("cash-credits");
        logger.info(
          { job: XERO_CRON_JOB_NAMES["cash-credits"], result: result.cashCreditRefresh },
          "Xero overpayment and prepayment refresh complete"
        );
        Sentry.captureCheckIn({ checkInId, monitorSlug: XERO_CRON_JOB_NAMES["cash-credits"], status: "ok" });
      } catch (err) {
        reportCronError({ tag: XERO_CRON_JOB_NAMES["cash-credits"], err, message: "Error refreshing Xero overpayments and prepayments" });
        Sentry.captureCheckIn({ checkInId, monitorSlug: XERO_CRON_JOB_NAMES["cash-credits"], status: "error" });
      } finally {
        isXeroCashCreditRefreshCronRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info(
      { job: XERO_CRON_JOB_NAMES["cash-credits"] },
      `Scheduled Xero overpayment and prepayment refresh (daily at 2:50 AM ${cronTimeZone()})`
    );

    // Xero outbox and replay workers (every 15 minutes)
    cron.default.schedule("*/15 * * * *", async () => {
      if (isXeroReplayCronRunning) {
        logger.info({ job: XERO_CRON_JOB_NAMES.retries }, "Already running, skipping");
        return;
      }
      isXeroReplayCronRunning = true;
      logger.info(
        { job: XERO_CRON_JOB_NAMES.retries },
        "Processing queued Xero outbox operations and retries"
      );

      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: XERO_CRON_JOB_NAMES.retries, status: "in_progress" },
        sentryCronMonitorConfig("*/15 * * * *", { checkinMargin: 10, maxRuntime: 30 })
      );

      try {
        const { runXeroCronTaskList } = await import(
          "./lib/xero-cron-runner"
        );
        const result = await runXeroCronTaskList(["outbox", "retries"], {
          taskLabel: "xero-queue",
        });
        logger.info(
          {
            job: XERO_CRON_JOB_NAMES.retries,
            queuedOutboxOperations: result.queuedOutboxOperations,
            queuedRetries: result.queuedRetries,
          },
          "Queued Xero outbox and retry processing complete"
        );
        Sentry.captureCheckIn({ checkInId, monitorSlug: XERO_CRON_JOB_NAMES.retries, status: "ok" });
      } catch (err) {
        reportCronError({ tag: XERO_CRON_JOB_NAMES.retries, err, message: "Error processing queued Xero work" });
        Sentry.captureCheckIn({ checkInId, monitorSlug: XERO_CRON_JOB_NAMES.retries, status: "error" });
      } finally {
        isXeroReplayCronRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info(
      { job: XERO_CRON_JOB_NAMES.retries },
      "Scheduled queued Xero outbox and retry processing (every 15 minutes)"
    );

    // Xero inbound webhook reconciliation safety net (every 15 minutes)
    cron.default.schedule("*/15 * * * *", async () => {
      logger.info(
        { job: XERO_CRON_JOB_NAMES.inbound },
        "Running Xero inbound reconciliation cycle"
      );

      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: XERO_CRON_JOB_NAMES.inbound, status: "in_progress" },
        sentryCronMonitorConfig("*/15 * * * *", { checkinMargin: 10, maxRuntime: 30 })
      );

      try {
        // #4270: the credit-note mirror's backstop runs right after the inbound cycle.
        const { runXeroInboundCronCycle } = await import("./lib/xero-cron-runner");
        const result = await runXeroInboundCronCycle();
        logger.info(
          { job: XERO_CRON_JOB_NAMES.inbound, result: result.inboundReconciliation, creditNoteMirror: result.creditNoteMirror },
          "Xero inbound reconciliation cycle complete"
        );
        Sentry.captureCheckIn({ checkInId, monitorSlug: XERO_CRON_JOB_NAMES.inbound, status: "ok" });
      } catch (err) {
        reportCronError({ tag: XERO_CRON_JOB_NAMES.inbound, err, message: "Error processing stored Xero inbound events" });
        Sentry.captureCheckIn({ checkInId, monitorSlug: XERO_CRON_JOB_NAMES.inbound, status: "error" });
      }
    }, { timezone: cronTimeZone() });

    logger.info(
      { job: XERO_CRON_JOB_NAMES.inbound },
      "Scheduled stored Xero inbound reconciliation (every 15 minutes)"
    );

    const { FINANCE_SYNC_CRON_JOB_NAME, FINANCE_SYNC_CRON_SCHEDULE } =
      await import("./lib/finance-sync-cron-config");

    cron.default.schedule(
      FINANCE_SYNC_CRON_SCHEDULE,
      async () => {
        const { runDailyFinanceSyncCron } = await import(
          "./lib/finance-sync-cron"
        );
        await runDailyFinanceSyncCron({
          logger,
          isModuleEnabled: () => isEffectiveModuleEnabled("financeDashboard"),
        });
      },
      { timezone: cronTimeZone() }
    );

    logger.info(
      {
        job: FINANCE_SYNC_CRON_JOB_NAME,
        schedule: FINANCE_SYNC_CRON_SCHEDULE,
        timezone: cronTimeZone(),
      },
      "Scheduled daily finance sync"
    );

    // OBS-03: Cron job 3 - Database backup (daily at 3 AM)
    let isBackupRunning = false;
    const backupSchedule = process.env.BACKUP_CRON_SCHEDULE || "0 3 * * *";

    cron.default.schedule(backupSchedule, async () => {
      if (isBackupRunning) {
        logger.info({ job: "backup" }, "Already running, skipping");
        return;
      }
      isBackupRunning = true;
      const startedAt = new Date();
      logger.info({ job: "backup" }, "Starting database backup");

      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: "database-backup", status: "in_progress" },
        sentryCronMonitorConfig(backupSchedule, { checkinMargin: 10, maxRuntime: 30 })
      );

      try {
        const { buildBackupCronOutcome, applyLegacyBackupEnvGate } =
          await import("./lib/backup");
        const { runManagedBackup } = await import("./lib/backup-run");
        const { detectLegacyProviderEnv } = await import("./lib/xero-config");
        const { BACKUP_PROVIDER } = await import("./lib/backup-config");
        // Claim through the DB-level cross-process lock the /admin/backups
        // run-now action also honours: if another container already holds an
        // active run, skip rather than start a second overlapping pg_dump.
        const managed = await runManagedBackup({ trigger: "scheduled" });
        if (!managed.claimed || !managed.result) {
          logger.info(
            { job: "backup" },
            "Another process is already running a backup; skipping"
          );
          await recordCronRun("backup", startedAt, "SKIPPED", {
            reason: "another process is already running a backup",
          });
          Sentry.captureCheckIn({ checkInId, monitorSlug: "database-backup", status: "ok" });
          return;
        }
        const result = managed.result;
        // A live install that still carries the legacy BACKUP_* env vars but has
        // not migrated config into the DB store would otherwise record a green
        // SKIPPED and stop backing up unnoticed (#2095 MAJOR-1). Upgrade that
        // specific state to a loud FAILURE so the monitor alerts.
        const legacyBackupEnvPresent = detectLegacyProviderEnv().some(
          (finding) => finding.provider === BACKUP_PROVIDER,
        );
        const outcome = applyLegacyBackupEnvGate(
          buildBackupCronOutcome(result),
          { legacyEnvPresent: legacyBackupEnvPresent },
        );

        if (outcome.status === "SUCCESS") {
          logger.info(
            { job: "backup", ...outcome.resultSummary },
            "Database backup complete"
          );
          await recordCronRun("backup", startedAt, "SUCCESS", outcome.resultSummary);
          Sentry.captureCheckIn({ checkInId, monitorSlug: "database-backup", status: "ok" });
        } else if (outcome.status === "SKIPPED") {
          logger.info(
            { job: "backup", ...outcome.resultSummary },
            "Database backup skipped"
          );
          await recordCronRun("backup", startedAt, "SKIPPED", outcome.resultSummary);
          Sentry.captureCheckIn({ checkInId, monitorSlug: "database-backup", status: "ok" });
        } else {
          logger.error(
            { job: "backup", error: outcome.error, ...outcome.resultSummary },
            "Database backup failed"
          );
          await recordCronRun(
            "backup",
            startedAt,
            "FAILURE",
            outcome.resultSummary,
            outcome.error
          );
          Sentry.captureCheckIn({ checkInId, monitorSlug: "database-backup", status: "error" });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reportCronError({ tag: "backup", err, message: "Error running database backup" });
        await recordCronRun("backup", startedAt, "FAILURE", undefined, message);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "database-backup", status: "error" });
      } finally {
        isBackupRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info({ job: "backup", schedule: backupSchedule }, "Scheduled database backup");

    // Data pruning cron (daily at 3:30 AM club time — staggered from backup at 3:00 AM)
    let isPruningRunning = false;
    cron.default.schedule("30 3 * * *", async () => {
      if (isPruningRunning) {
        logger.info({ job: "data-pruning" }, "Already running, skipping");
        return;
      }
      isPruningRunning = true;
      const startedAt = new Date();
      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: "data-pruning", status: "in_progress" },
        sentryCronMonitorConfig("30 3 * * *", { checkinMargin: 10, maxRuntime: 60 })
      );
      try {
        const { pruneCronRuns } = await import("./lib/cron-job-run");
        const { pruneBackupRuns } = await import("./lib/backup-run");
        const { pruneWebhookLogs } = await import("./lib/webhook-log");
        const { runAuditLogRetentionJob } = await import("./lib/audit-retention");
        const { expireStalePartnerInviteTokens } = await import(
          "./lib/partner-invite-token"
        );
        // F27 (#1888): these cleanups are independent. Isolate each so an early
        // failure (e.g. an unreachable audit-archive DB) cannot starve the
        // privacy-driven token sweeps that follow. Every step runs regardless;
        // any step failure surfaces as an aggregate FAILURE run + Sentry error.
        const stepErrors: string[] = [];
        const runStep = async <T>(
          tag: string,
          fn: () => Promise<T>,
        ): Promise<T | undefined> => {
          try {
            return await fn();
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            stepErrors.push(`${tag}: ${message}`);
            reportCronError({
              tag: `data-pruning:${tag}`,
              err,
              message: `Error in data pruning step ${tag}`,
            });
            return undefined;
          }
        };

        await runStep("prune-cron-runs", () => pruneCronRuns());
        await runStep("prune-backup-runs", () => pruneBackupRuns());
        await runStep("prune-webhook-logs", () => pruneWebhookLogs());
        const auditRetention = await runStep("audit-retention", () =>
          runAuditLogRetentionJob(),
        );
        const { runPersonalDataPruneJob, runFormerMemberAnonymisationJob, runBookingDietaryClearJob, runRecordedPrivacyRetentionJob } = await import("./lib/privacy-retention-jobs");
        const { PRIVACY_DATA_PRUNE_JOB_NAME, FORMER_MEMBER_ANONYMISATION_JOB_NAME, BOOKING_DIETARY_CLEAR_JOB_NAME } = await import("./lib/privacy-retention-shared");
        for (const [jobName, work] of [
          [PRIVACY_DATA_PRUNE_JOB_NAME, runPersonalDataPruneJob],
          [FORMER_MEMBER_ANONYMISATION_JOB_NAME, runFormerMemberAnonymisationJob],
          [BOOKING_DIETARY_CLEAR_JOB_NAME, runBookingDietaryClearJob],
        ] as const) {
          await runStep(jobName, () => runRecordedPrivacyRetentionJob(jobName, work));
        }
        await runStep("prune-email-verification-tokens", () =>
          prisma.emailVerificationToken.deleteMany({
            where: { expiresAt: { lt: new Date() } },
          }),
        );
        await runStep("prune-email-change-tokens", () =>
          prisma.emailChangeToken.deleteMany({
            where: { expiresAt: { lt: new Date() } },
          }),
        );
        await runStep("prune-guest-chore-tokens", () =>
          prisma.guestChoreToken.deleteMany({
            where: { expiresAt: { lt: new Date() } },
          }),
        );
        await runStep("prune-password-reset-tokens", () =>
          prisma.passwordResetToken.deleteMany({
            where: { expiresAt: { lt: new Date() } },
          }),
        );
        // Magic-link tokens (#2034): prune expired OR already-used rows. Used
        // rows are single-use and inert, so they can be swept immediately
        // alongside the expired ones.
        await runStep("prune-magic-link-tokens", () =>
          prisma.magicLinkToken.deleteMany({
            where: { OR: [{ expiresAt: { lt: new Date() } }, { used: true }] },
          }),
        );
        // Idle per-account password-throttle rows (#4609): they already count
        // as zero; this bounds how long one outlives a quiet process.
        await runStep("prune-login-throttle", async () =>
          (await import("./lib/login-throttle")).sweepIdleLoginThrottleRows(),
        );
        // Expired partner-invite tokens (#1682): idempotent hard-delete sweep.
        await runStep("expire-partner-invite-tokens", () =>
          expireStalePartnerInviteTokens(),
        );

        const auditRetentionSummary = auditRetention
          ? {
              anonymized: auditRetention.requestData.anonymized,
              archived: auditRetention.archive.archived,
              archiveSkipped: auditRetention.archive.skipped,
              mainPruned: auditRetention.mainPrune.deleted,
              archivePruned: auditRetention.archivePrune.pruned,
            }
          : null;

        if (stepErrors.length === 0) {
          logger.info({ job: "data-pruning" }, "Data pruning complete");
          await recordCronRun("data-pruning", startedAt, "SUCCESS", {
            auditRetention: auditRetentionSummary,
          });
          Sentry.captureCheckIn({ checkInId, monitorSlug: "data-pruning", status: "ok" });
        } else {
          const message = `data-pruning completed with ${stepErrors.length} failed step(s): ${stepErrors.join("; ")}`;
          logger.warn(
            { job: "data-pruning", stepErrors },
            "Data pruning completed with step failures",
          );
          await recordCronRun("data-pruning", startedAt, "FAILURE", {
            auditRetention: auditRetentionSummary,
          }, message);
          Sentry.captureCheckIn({ checkInId, monitorSlug: "data-pruning", status: "error" });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reportCronError({ tag: "data-pruning", err, message: "Error in data pruning" });
        await recordCronRun("data-pruning", startedAt, "FAILURE", undefined, message);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "data-pruning", status: "error" });
      } finally {
        isPruningRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info({ job: "data-pruning" }, `Scheduled data pruning (daily at 3:30 AM ${cronTimeZone()})`);

    // Alpine Central Server Other Clubs sync (daily at 3:00 AM club time). Bidirectional:
    // uploads local rows changed since the last upload watermark, then downloads the
    // centrally-distributed rows changed since the last cursor. Both directions are
    // incremental, so a quiet day makes at most one cheap request each way.
    //
    // Registration is UNCONDITIONAL and the opt-in / connection state is checked at
    // run time, so enabling Other Clubs sync (Admin → Alpine Central Server) takes
    // effect on the next tick without a restart. With sync off or the server not
    // configured the job reports SKIPPED, keeping the background-jobs health view
    // honest rather than showing a stale "last ran never".
    let isAlpineServerSyncRunning = false;
    cron.default.schedule("0 3 * * *", async () => {
      if (isAlpineServerSyncRunning) {
        logger.info({ job: "alpine-server-other-lodges-sync" }, "Already running, skipping");
        return;
      }
      isAlpineServerSyncRunning = true;
      const startedAt = new Date();
      logger.info(
        { job: "alpine-server-other-lodges-sync" },
        "Running Alpine Central Server Other Clubs sync",
      );

      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: "alpine-server-other-lodges-sync", status: "in_progress" },
        sentryCronMonitorConfig("0 3 * * *", { checkinMargin: 10, maxRuntime: 15 })
      );

      try {
        const { alpineServerSyncRunStatus, syncOtherClubsWithServer } = await import(
          "./lib/cron-alpine-server-sync"
        );
        const result = await syncOtherClubsWithServer();
        logger.info(
          { job: "alpine-server-other-lodges-sync", result },
          "Alpine Central Server Other Clubs sync complete",
        );
        await recordCronRun(
          "alpine-server-other-lodges-sync",
          startedAt,
          alpineServerSyncRunStatus(result),
          { ...result },
        );
        Sentry.captureCheckIn({
          checkInId,
          monitorSlug: "alpine-server-other-lodges-sync",
          status: "ok",
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reportCronError({
          tag: "alpine-server-other-lodges-sync",
          err,
          message: "Error running Alpine Central Server Other Clubs sync",
        });
        await recordCronRun(
          "alpine-server-other-lodges-sync",
          startedAt,
          "FAILURE",
          undefined,
          message,
        );
        Sentry.captureCheckIn({
          checkInId,
          monitorSlug: "alpine-server-other-lodges-sync",
          status: "error",
        });
      } finally {
        isAlpineServerSyncRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info(
      { job: "alpine-server-other-lodges-sync" },
      `Scheduled Alpine Central Server Other Clubs sync (daily at 3:00 AM ${cronTimeZone()})`,
    );

    // Draft expiry cleanup (daily at 4:00 AM club time)
    let isDraftCleanupRunning = false;
    cron.default.schedule("0 4 * * *", async () => {
      if (isDraftCleanupRunning) {
        logger.info({ job: "draft-cleanup" }, "Already running, skipping");
        return;
      }
      isDraftCleanupRunning = true;
      const startedAt = new Date();
      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: "draft-cleanup", status: "in_progress" },
        sentryCronMonitorConfig("0 4 * * *", { checkinMargin: 10, maxRuntime: 30 })
      );
      try {
        const { acquireLodgeCapacityLock } = await import("./lib/capacity");
        const { getDefaultLodgeId } = await import("./lib/lodges");
        const expiredBefore = new Date();
        const cleanup = await prisma.$transaction(async (tx) => {
          const expiredDrafts = await tx.booking.findMany({
            where: { status: "DRAFT", draftExpiresAt: { lt: expiredBefore } },
            select: {
              id: true,
              lodgeId: true,
              promoRedemptions: { select: { id: true, promoCodeId: true } },
            },
          });

          // Expired drafts can span multiple lodges: lock every affected
          // lodge, in sorted order, before deleting anything so concurrent
          // cleanup/booking transactions can never deadlock against each other.
          const defaultLodgeId = await getDefaultLodgeId(tx);
          const affectedLodgeIds = Array.from(
            new Set(expiredDrafts.map((draft) => draft.lodgeId ?? defaultLodgeId))
          ).sort();
          for (const lodgeId of affectedLodgeIds) {
            await acquireLodgeCapacityLock(tx, lodgeId);
          }

          // Re-scan under the locks: a draft found by the unlocked scan above
          // may have been confirmed by a concurrent booking transaction before
          // the locks were acquired, and must not have its dependents deleted.
          const lockedExpiredDrafts = await tx.booking.findMany({
            where: { status: "DRAFT", draftExpiresAt: { lt: expiredBefore } },
            select: {
              id: true,
              lodgeId: true,
              promoRedemptions: { select: { id: true, promoCodeId: true } },
            },
          });

          const dependents = await deleteDraftBookingDependents(tx, lockedExpiredDrafts);
          const deleted = dependents.bookingIds.length
            ? await tx.booking.deleteMany({
                where: {
                  id: { in: dependents.bookingIds },
                  status: "DRAFT",
                  draftExpiresAt: { lt: expiredBefore },
                },
              })
            : { count: 0 };

          return {
            deletedDrafts: deleted.count,
            withheldForFinancialHistory: dependents.withheldBookingIds, // D1, #4482
            promoRedemptions: dependents.promoRedemptions,
            changeRequests: dependents.changeRequests,
            modifications: dependents.modifications,
          };
        });

        if (cleanup.withheldForFinancialHistory.length > 0) {
          logger.warn({ job: "draft-cleanup", bookingIds: cleanup.withheldForFinancialHistory }, "Expired drafts kept: financial history names them");
        }
        logger.info({ job: "draft-cleanup", ...cleanup }, "Draft cleanup complete");
        await recordCronRun("draft-cleanup", startedAt, "SUCCESS", cleanup);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "draft-cleanup", status: "ok" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reportCronError({ tag: "draft-cleanup", err, message: "Failed to delete expired draft bookings" });
        await recordCronRun("draft-cleanup", startedAt, "FAILURE", undefined, message);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "draft-cleanup", status: "error" });
      } finally {
        isDraftCleanupRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info({ job: "draft-cleanup" }, `Scheduled draft cleanup (daily at 4:00 AM ${cronTimeZone()})`);

    // Member-guest pending-hold expiry (#2307, epic #2305) — daily at 4:30 AM
    // club time. Its own schedule rather than a slot in general-cron-runner's 3-hourly
    // cycle: a lapse should happen once, on a predictable day boundary, not eight
    // times a day. 4:30 is a free slot between draft-cleanup (4:00) and
    // credit-reconciliation (5:00).
    //
    // Registration is UNCONDITIONAL and the module is checked at run time, so an
    // admin switching the memberGuests module on or off takes effect on the next
    // tick without a restart. With the module off the job reports SKIPPED, which
    // is what keeps the background-jobs health view honest instead of showing a
    // stale "last ran never".
    let isMemberGuestConsentExpiryRunning = false;
    cron.default.schedule("30 4 * * *", async () => {
      if (isMemberGuestConsentExpiryRunning) {
        logger.info({ job: "member-guest-consent-expiry" }, "Already running, skipping");
        return;
      }
      isMemberGuestConsentExpiryRunning = true;
      const startedAt = new Date();
      logger.info(
        { job: "member-guest-consent-expiry" },
        "Expiring lapsed member-guest consent requests",
      );

      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: "member-guest-consent-expiry", status: "in_progress" },
        sentryCronMonitorConfig("30 4 * * *", { checkinMargin: 10, maxRuntime: 15 })
      );

      try {
        const { runMemberGuestConsentExpiryCron, summariseMemberGuestConsentExpiryRun } =
          await import("./lib/cron-member-guest-consent-expiry");
        const { isEffectiveModuleEnabled } = await import("./lib/admin-modules");
        const result = await runMemberGuestConsentExpiryCron({
          isModuleEnabled: () => isEffectiveModuleEnabled("memberGuests"),
        });
        const resultSummary = summariseMemberGuestConsentExpiryRun(result);
        logger.info(
          { job: "member-guest-consent-expiry", resultSummary },
          "Member-guest consent expiry complete",
        );
        await recordCronRun(
          "member-guest-consent-expiry",
          startedAt,
          result.cronStatus,
          { resultSummary, ...result },
        );
        Sentry.captureCheckIn({
          checkInId,
          monitorSlug: "member-guest-consent-expiry",
          status: "ok",
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reportCronError({
          tag: "member-guest-consent-expiry",
          err,
          message: "Failed to expire lapsed member-guest consent requests",
        });
        await recordCronRun(
          "member-guest-consent-expiry",
          startedAt,
          "FAILURE",
          undefined,
          message,
        );
        Sentry.captureCheckIn({
          checkInId,
          monitorSlug: "member-guest-consent-expiry",
          status: "error",
        });
      } finally {
        isMemberGuestConsentExpiryRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info(
      { job: "member-guest-consent-expiry" },
      `Scheduled member-guest consent expiry (daily at 4:30 AM ${cronTimeZone()})`,
    );

    // N-06: Cron job - Pending deadline alerts (daily at 8:00 AM club time)
    let isPendingDeadlineRunning = false;
    cron.default.schedule("0 8 * * *", async () => {
      if (isPendingDeadlineRunning) {
        logger.info({ job: "pending-deadline-alerts" }, "Already running, skipping");
        return;
      }
      isPendingDeadlineRunning = true;
      const startedAt = new Date();
      logger.info({ job: "pending-deadline-alerts" }, "Checking for pending bookings approaching deadline");

      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: "pending-deadline-alerts", status: "in_progress" },
        sentryCronMonitorConfig("0 8 * * *", { checkinMargin: 10, maxRuntime: 10 })
      );

      try {
        const { checkPendingDeadlines } = await import("./lib/cron-pending-deadline-alerts");
        const result = await checkPendingDeadlines();
        logger.info({ job: "pending-deadline-alerts", ...result }, "Pending deadline alerts complete");
        await recordCronRun("pending-deadline-alerts", startedAt, "SUCCESS", result);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "pending-deadline-alerts", status: "ok" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reportCronError({ tag: "pending-deadline-alerts", err, message: "Error in pending deadline alerts" });
        await recordCronRun("pending-deadline-alerts", startedAt, "FAILURE", undefined, message);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "pending-deadline-alerts", status: "error" });
      } finally {
        isPendingDeadlineRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info({ job: "pending-deadline-alerts" }, `Scheduled pending deadline alerts (daily at 8:00 AM ${cronTimeZone()})`);

    // Membership nomination reminders (daily at 8:15 AM club time)
    let isNominationReminderRunning = false;
    cron.default.schedule("15 8 * * *", async () => {
      if (isNominationReminderRunning) {
        logger.info({ job: "nomination-reminders" }, "Already running, skipping");
        return;
      }
      isNominationReminderRunning = true;
      const startedAt = new Date();
      logger.info({ job: "nomination-reminders" }, "Checking expired nomination links for weekly reminders");

      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: "nomination-reminders", status: "in_progress" },
        sentryCronMonitorConfig("15 8 * * *", { checkinMargin: 10, maxRuntime: 10 })
      );

      try {
        const { sendDueNominationReminders } = await import("./lib/nomination");
        const result = await sendDueNominationReminders();
        logger.info({ job: "nomination-reminders", ...result }, "Nomination reminders complete");
        await recordCronRun("nomination-reminders", startedAt, "SUCCESS", { ...result });
        Sentry.captureCheckIn({ checkInId, monitorSlug: "nomination-reminders", status: "ok" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reportCronError({ tag: "nomination-reminders", err, message: "Error in nomination reminders" });
        await recordCronRun("nomination-reminders", startedAt, "FAILURE", undefined, message);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "nomination-reminders", status: "error" });
      } finally {
        isNominationReminderRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info({ job: "nomination-reminders" }, `Scheduled nomination reminders (daily at 8:15 AM ${cronTimeZone()})`);

    // N-01: Cron job - Check-in reminders (daily at 9:00 AM club time)
    let isCheckinReminderRunning = false;
    cron.default.schedule("0 9 * * *", async () => {
      if (isCheckinReminderRunning) {
        logger.info({ job: "checkin-reminders" }, "Already running, skipping");
        return;
      }
      isCheckinReminderRunning = true;
      const startedAt = new Date();
      logger.info({ job: "checkin-reminders" }, "Sending check-in reminders");

      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: "checkin-reminders", status: "in_progress" },
        sentryCronMonitorConfig("0 9 * * *", { checkinMargin: 10, maxRuntime: 15 })
      );

      try {
        const { sendCheckinReminders } = await import("./lib/cron-checkin-reminders");
        const result = await sendCheckinReminders();
        logger.info({ job: "checkin-reminders", ...result }, "Check-in reminders complete");
        await recordCronRun("checkin-reminders", startedAt, "SUCCESS", result);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "checkin-reminders", status: "ok" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reportCronError({ tag: "checkin-reminders", err, message: "Error in check-in reminders" });
        await recordCronRun("checkin-reminders", startedAt, "FAILURE", undefined, message);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "checkin-reminders", status: "error" });
      } finally {
        isCheckinReminderRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info({ job: "checkin-reminders" }, `Scheduled check-in reminders (daily at 9:00 AM ${cronTimeZone()})`);

    // N-03: Cron job - Capacity warnings (daily at 7:00 AM club time)
    let isCapacityWarningRunning = false;
    cron.default.schedule("0 7 * * *", async () => {
      if (isCapacityWarningRunning) {
        logger.info({ job: "capacity-warnings" }, "Already running, skipping");
        return;
      }
      isCapacityWarningRunning = true;
      const startedAt = new Date();
      logger.info({ job: "capacity-warnings" }, "Checking capacity for upcoming days");

      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: "capacity-warnings", status: "in_progress" },
        sentryCronMonitorConfig("0 7 * * *", { checkinMargin: 10, maxRuntime: 10 })
      );

      try {
        const { checkCapacityWarnings } = await import("./lib/cron-capacity-warnings");
        const result = await checkCapacityWarnings();
        logger.info({ job: "capacity-warnings", ...result }, "Capacity warnings check complete");
        await recordCronRun("capacity-warnings", startedAt, "SUCCESS", result);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "capacity-warnings", status: "ok" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reportCronError({ tag: "capacity-warnings", err, message: "Error in capacity warnings" });
        await recordCronRun("capacity-warnings", startedAt, "FAILURE", undefined, message);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "capacity-warnings", status: "error" });
      } finally {
        isCapacityWarningRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info({ job: "capacity-warnings" }, `Scheduled capacity warnings (daily at 7:00 AM ${cronTimeZone()})`);

    // N-13: Cron job - Admin daily digest (daily at 7:30 AM club time)
    let isAdminDigestRunning = false;
    cron.default.schedule("30 7 * * *", async () => {
      if (isAdminDigestRunning) {
        logger.info({ job: "admin-digest" }, "Already running, skipping");
        return;
      }
      isAdminDigestRunning = true;
      const startedAt = new Date();
      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: "admin-digest", status: "in_progress" },
        sentryCronMonitorConfig("30 7 * * *", { checkinMargin: 10, maxRuntime: 15 })
      );
      logger.info({ job: "admin-digest" }, "Sending admin daily digest");

      try {
        const { sendAdminDigest } = await import("./lib/cron-admin-digest");
        const result = await sendAdminDigest();
        logger.info({ job: "admin-digest", ...result }, "Admin daily digest complete");
        await recordCronRun("admin-digest", startedAt, "SUCCESS", result);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "admin-digest", status: "ok" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reportCronError({ tag: "admin-digest", err, message: "Error in admin daily digest" });
        await recordCronRun("admin-digest", startedAt, "FAILURE", undefined, message);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "admin-digest", status: "error" });
      } finally {
        isAdminDigestRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info({ job: "admin-digest" }, `Scheduled admin daily digest (daily at 7:30 AM ${cronTimeZone()})`);

    // N-11: Cron job - Email retry (every 30 minutes)
    let isEmailRetryRunning = false;
    // Note: no timezone needed — runs every 30 min regardless of TZ
    cron.default.schedule("*/30 * * * *", async () => {
      if (isEmailRetryRunning) {
        logger.info({ job: "email-retry" }, "Already running, skipping");
        return;
      }
      isEmailRetryRunning = true;
      const startedAt = new Date();
      logger.info({ job: "email-retry" }, "Retrying failed emails");

      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: "email-retry", status: "in_progress" },
        sentryCronMonitorConfig("*/30 * * * *", { checkinMargin: 10, maxRuntime: 10 })
      );

      try {
        const { runEmailRetryJob } = await import("./lib/cron-email-retry-job");
        const result = await runEmailRetryJob();
        logger.info({ job: "email-retry", ...result }, "Email retry complete");
        await recordCronRun("email-retry", startedAt, "SUCCESS", result);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "email-retry", status: "ok" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reportCronError({ tag: "email-retry", err, message: "Error in email retry" });
        await recordCronRun("email-retry", startedAt, "FAILURE", (err as { resultSummary?: Record<string, unknown> } | null)?.resultSummary, message);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "email-retry", status: "error" });
      } finally {
        isEmailRetryRunning = false;
      }
    });

    logger.info({ job: "email-retry" }, "Scheduled email retry (every 30 minutes)");

    // #5517: read the club's bounce mailbox, when one is named, at :10 and :40.
    let isBounceMailboxRunning = false;
    cron.default.schedule("10,40 * * * *", async () => {
      if (isBounceMailboxRunning) return;
      isBounceMailboxRunning = true;
      try {
        const checkInId = Sentry.captureCheckIn({ monitorSlug: "bounce-mailbox", status: "in_progress" }, sentryCronMonitorConfig("10,40 * * * *", { checkinMargin: 10, maxRuntime: 10 }));
        const { runBounceMailboxJob } = await import("./lib/email/bounce-mailbox-job");
        const { runRecordedCronTask } = await import("./lib/cron-recorded-task");
        const outcome = await runRecordedCronTask({ jobName: "bounce-mailbox", work: () => runBounceMailboxJob(), statusFor: (result) => result.status, onFailure: (err, message) => reportCronError({ tag: "bounce-mailbox", err, message }) });
        Sentry.captureCheckIn({ checkInId, monitorSlug: "bounce-mailbox", status: outcome.ok ? "ok" : "error" });
      } catch (err) {
        reportCronError({ tag: "bounce-mailbox", err, message: "Error starting the bounce mailbox check" });
      } finally {
        isBounceMailboxRunning = false;
      }
    });

    // Cron job - Complete bookings. Fires at 01:00 in the CLUB's timezone via
    // the timezone option below; the exact fire time is NOT load-bearing.
    // Transitions PAID bookings to COMPLETED once their check-out date has fully
    // passed (#2029): the booking stays PAID/editable through the whole club
    // check-out day and completes on the first run where checkOut < the club's
    // today. Boundary correctness does not depend on when the job fires — the
    // runner asks the club's calendar for today (#2869), so re-running it, or a
    // container in another region, cannot shift the boundary.
    let isCompleteBookingsRunning = false;
    cron.default.schedule("0 1 * * *", async () => {
      if (isCompleteBookingsRunning) {
        logger.info({ job: "complete-bookings" }, "Already running, skipping");
        return;
      }
      isCompleteBookingsRunning = true;
      const startedAt = new Date();
      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: "complete-bookings", status: "in_progress" },
        sentryCronMonitorConfig("0 1 * * *", { checkinMargin: 10, maxRuntime: 30 })
      );
      logger.info({ job: "complete-bookings" }, "Transitioning PAID bookings to COMPLETED");

      try {
        const { completeBookings } = await import("./lib/cron-complete-bookings");
        const result = await completeBookings();
        logger.info({ job: "complete-bookings", ...result }, "Complete bookings cron finished");
        await recordCronRun("complete-bookings", startedAt, "SUCCESS", result as unknown as Record<string, unknown>);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "complete-bookings", status: "ok" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reportCronError({ tag: "complete-bookings", err, message: "Error in complete bookings cron" });
        await recordCronRun("complete-bookings", startedAt, "FAILURE", undefined, message);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "complete-bookings", status: "error" });
      } finally {
        isCompleteBookingsRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info({ job: "complete-bookings" }, `Scheduled complete bookings (daily at 1:00 AM ${cronTimeZone()})`);

    // Hut leader auto-assign (daily at 6:00 AM club time)
    let isHutLeaderAutoAssignRunning = false;
    cron.default.schedule("0 6 * * *", async () => {
      if (isHutLeaderAutoAssignRunning) {
        logger.info({ job: "hut-leader-auto-assign" }, "Already running, skipping");
        return;
      }
      isHutLeaderAutoAssignRunning = true;
      const startedAt = new Date();
      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: "hut-leader-auto-assign", status: "in_progress" },
        sentryCronMonitorConfig("0 6 * * *", { checkinMargin: 10, maxRuntime: 15 })
      );
      logger.info({ job: "hut-leader-auto-assign" }, "Running hut leader auto-assign");

      try {
        const { autoAssignHutLeaders } = await import("./lib/cron-hut-leader-auto-assign");
        const result = await autoAssignHutLeaders();
        logger.info({ job: "hut-leader-auto-assign", ...result }, "Hut leader auto-assign complete");
        await recordCronRun("hut-leader-auto-assign", startedAt, "SUCCESS", result as unknown as Record<string, unknown>);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "hut-leader-auto-assign", status: "ok" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reportCronError({ tag: "hut-leader-auto-assign", err, message: "Error in hut leader auto-assign" });
        await recordCronRun("hut-leader-auto-assign", startedAt, "FAILURE", undefined, message);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "hut-leader-auto-assign", status: "error" });
      } finally {
        isHutLeaderAutoAssignRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info({ job: "hut-leader-auto-assign" }, `Scheduled hut leader auto-assign (daily at 6:00 AM ${cronTimeZone()})`);

    // Age-up cron (daily at 6:30 AM club time) — detect members turning 18, grant login
    let isAgeUpRunning = false;
    cron.default.schedule("30 6 * * *", async () => {
      if (isAgeUpRunning) {
        logger.info({ job: "age-up" }, "Already running, skipping");
        return;
      }
      isAgeUpRunning = true;
      const startedAt = new Date();
      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: "age-up", status: "in_progress" },
        sentryCronMonitorConfig("30 6 * * *", { checkinMargin: 10, maxRuntime: 30 })
      );
      logger.info({ job: "age-up" }, "Checking for members who have turned 18");

      try {
        const { checkAgeUpMembers } = await import("./lib/cron-age-up");
        const result = await checkAgeUpMembers();
        logger.info({ job: "age-up", ...result }, "Age-up check complete");
        await recordCronRun("age-up", startedAt, "SUCCESS", result);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "age-up", status: "ok" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reportCronError({ tag: "age-up", err, message: "Error in age-up check" });
        await recordCronRun("age-up", startedAt, "FAILURE", undefined, message);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "age-up", status: "error" });
      } finally {
        isAgeUpRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info({ job: "age-up" }, `Scheduled age-up check (daily at 6:30 AM ${cronTimeZone()})`);

    // Email-inheritance reconciliation (daily at 6:45 AM club time) — #2716.
    // Scheduled immediately AFTER age-up deliberately: age-up is the other job
    // that moves members across the "can receive mail" line, and running the
    // sweep behind it means a member who aged up this morning has their
    // dependants' pointers settled within the same quarter hour even if the
    // age-up transaction's own re-resolution had failed.
    let isEmailInheritanceReconcileRunning = false;
    cron.default.schedule("45 6 * * *", async () => {
      if (isEmailInheritanceReconcileRunning) {
        logger.info({ job: "email-inheritance-reconcile" }, "Already running, skipping");
        return;
      }
      isEmailInheritanceReconcileRunning = true;
      const startedAt = new Date();
      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: "email-inheritance-reconcile", status: "in_progress" },
        sentryCronMonitorConfig("45 6 * * *", { checkinMargin: 10, maxRuntime: 15 })
      );
      logger.info({ job: "email-inheritance-reconcile" }, "Reconciling email inheritance pointers");

      try {
        const { reconcileEmailInheritanceSweep } = await import("./lib/cron-email-inheritance-reconcile");
        const result = await reconcileEmailInheritanceSweep();
        await recordCronRun("email-inheritance-reconcile", startedAt, "SUCCESS", result);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "email-inheritance-reconcile", status: "ok" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reportCronError({ tag: "email-inheritance-reconcile", err, message: "Error in email inheritance reconciliation" });
        await recordCronRun("email-inheritance-reconcile", startedAt, "FAILURE", undefined, message);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "email-inheritance-reconcile", status: "error" });
      } finally {
        isEmailInheritanceReconcileRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info({ job: "email-inheritance-reconcile" }, `Scheduled email inheritance reconciliation (daily at 6:45 AM ${cronTimeZone()})`);

    // ── Credit reconciliation (daily at 5:00 AM club time) ──────────────────

    let isCreditReconRunning = false;

    cron.default.schedule("0 5 * * *", async () => {
      if (isCreditReconRunning) {
        logger.info({ job: "credit-reconciliation" }, "Already running, skipping");
        return;
      }
      isCreditReconRunning = true;
      const startedAt = new Date();
      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: "credit-reconciliation", status: "in_progress" },
        sentryCronMonitorConfig("0 5 * * *", { checkinMargin: 10, maxRuntime: 30 })
      );
      logger.info({ job: "credit-reconciliation" }, "Starting credit balance reconciliation");

      try {
        const { reconcileCreditBalances } = await import("./lib/cron-credit-reconciliation");
        const result = await reconcileCreditBalances();
        logger.info({ job: "credit-reconciliation", ...result }, "Credit reconciliation complete");
        await recordCronRun("credit-reconciliation", startedAt, "SUCCESS", result);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "credit-reconciliation", status: "ok" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reportCronError({ tag: "credit-reconciliation", err, message: "Error in credit reconciliation" });
        await recordCronRun("credit-reconciliation", startedAt, "FAILURE", undefined, message);
        Sentry.captureCheckIn({ checkInId, monitorSlug: "credit-reconciliation", status: "error" });
      } finally {
        isCreditReconRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info({ job: "credit-reconciliation" }, `Scheduled credit reconciliation (daily at 5:00 AM ${cronTimeZone()})`);

    // Booking money check (#4910, INV-PAY-166): daily at 5:30 AM club time.
    // Read-only: both censuses, a bounded summary, an alert for anything new.
    const { BOOKING_MONEY_CENSUS_JOB_NAME, BOOKING_MONEY_CENSUS_CRON_SCHEDULE } = await import(
      "./lib/booking-money-census-job"
    );
    let isBookingMoneyCensusRunning = false;
    cron.default.schedule(BOOKING_MONEY_CENSUS_CRON_SCHEDULE, async () => {
      if (isBookingMoneyCensusRunning) {
        logger.info({ job: BOOKING_MONEY_CENSUS_JOB_NAME }, "Already running, skipping");
        return;
      }
      isBookingMoneyCensusRunning = true;
      const startedAt = new Date();
      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: BOOKING_MONEY_CENSUS_JOB_NAME, status: "in_progress" },
        sentryCronMonitorConfig(BOOKING_MONEY_CENSUS_CRON_SCHEDULE, { checkinMargin: 10, maxRuntime: 30 })
      );
      logger.info({ job: BOOKING_MONEY_CENSUS_JOB_NAME }, "Starting booking money check");
      try {
        const { runBookingMoneyCensus } = await import("./lib/cron-booking-money-census");
        const result = await runBookingMoneyCensus();
        logger.info(
          { job: BOOKING_MONEY_CENSUS_JOB_NAME, verdict: result.verdict, findings: result.findings, alert: result.alert },
          "Booking money check complete"
        );
        await recordCronRun(BOOKING_MONEY_CENSUS_JOB_NAME, startedAt, "SUCCESS", result);
        Sentry.captureCheckIn({ checkInId, monitorSlug: BOOKING_MONEY_CENSUS_JOB_NAME, status: "ok" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reportCronError({ tag: BOOKING_MONEY_CENSUS_JOB_NAME, err, message: "Error in booking money check" });
        await recordCronRun(BOOKING_MONEY_CENSUS_JOB_NAME, startedAt, "FAILURE", undefined, message);
        Sentry.captureCheckIn({ checkInId, monitorSlug: BOOKING_MONEY_CENSUS_JOB_NAME, status: "error" });
      } finally {
        isBookingMoneyCensusRunning = false;
      }
    }, { timezone: cronTimeZone() });
    logger.info({ job: BOOKING_MONEY_CENSUS_JOB_NAME }, `Scheduled booking money check (daily at 5:30 AM ${cronTimeZone()})`);

    // Waitlist processor (every 30 minutes)
    cron.default.schedule("*/30 * * * *", async () => {
      if (isWaitlistCronRunning) {
        logger.info({ job: "waitlist-processor" }, "Already running, skipping");
        return;
      }
      isWaitlistCronRunning = true;
      const startedAt = new Date();
      logger.info({ job: "waitlist-processor" }, "Processing waitlist offers");

      const checkInId = Sentry.captureCheckIn(
        { monitorSlug: "waitlist-processor", status: "in_progress" },
        sentryCronMonitorConfig("*/30 * * * *")
      );

      try {
        const { runWaitlistProcessorCron } = await import("@/lib/cron-waitlist");
        const result = await runWaitlistProcessorCron({
          isModuleEnabled: () => isEffectiveModuleEnabled("waitlist"),
        });
        if (result.cronStatus === "SKIPPED") {
          logger.info({ job: "waitlist-processor", reason: result.reason }, "Waitlist processing skipped");
          Sentry.captureCheckIn({ checkInId, monitorSlug: "waitlist-processor", status: "ok" });
          await recordCronRun("waitlist-processor", startedAt, "SKIPPED", {
            reason: result.reason,
          });
        } else {
          logger.info({ job: "waitlist-processor", ...result }, "Waitlist processing complete");
          Sentry.captureCheckIn({ checkInId, monitorSlug: "waitlist-processor", status: "ok" });
          await recordCronRun("waitlist-processor", startedAt, "SUCCESS", result);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reportCronError({ tag: "waitlist-processor", err, message: "Error processing waitlist" });
        Sentry.captureCheckIn({ checkInId, monitorSlug: "waitlist-processor", status: "error" });
        await recordCronRun("waitlist-processor", startedAt, "FAILURE", undefined, message);
      } finally {
        isWaitlistCronRunning = false;
      }
    }, { timezone: cronTimeZone() });

    logger.info({ job: "waitlist-processor" }, "Scheduled waitlist processor (every 30 minutes)");
  }
}

// OBS-02's `onRequestError` used to live here, where Next could never find it:
// the framework reads the hook off the `instrumentation` convention entry, not
// off a module that entry lazily imports. It now lives in `src/instrumentation.ts`
// (#2356 review), which is also where the edge runtime can reach it.
