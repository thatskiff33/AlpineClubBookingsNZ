import type { EmailLog, Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { EMAIL_FROM, formatEmailFromAddress } from "./email-sender";
import { emailPlainTextFromHtml } from "@/lib/email/plain-text";
import logger from "@/lib/logger";
import {
  getEmailTransporter,
  type SentMessageInfo,
} from "@/lib/email/internal";
import {
  EMAIL_RETRY_BACKOFF_MS,
  EMAIL_RETRY_MAX_ATTEMPTS,
  HANDED_OVER,
  REPLAYABLE_FAILED_EMAIL_WHERE,
  emailRetryClaimWhere,
} from "@/lib/email/retry-selection";
import { retireReplayableEmailRow, type RetiredEmailBodies } from "@/lib/email/retire-replayable";
import { tagOutgoingEmail, type SentEmailIds } from "@/lib/email/provider-message-id";
import { replayStillWanted } from "@/lib/email/retry-still-wanted";
import {
  describeDeliveryDecision,
  resolveDeliveryPolicy,
} from "@/lib/environment-delivery-policy";
import { getActiveEmailSuppression } from "@/lib/email-suppression";
import { suppressedEmailErrorMessage } from "@/lib/email/suppressed-email-message";
import {
  ALWAYS_BOOKING_SCOPED_TEMPLATE_NAMES,
  resolveBookingEmailGate,
} from "@/lib/booking-email-suppression";
import { resolveBookingEmailLink } from "@/lib/booking-email-authority";
import { calendarRemovalRetryHtml, retryCalendarRemovalAttachments } from "@/lib/booking-calendar-removal";
import {
  finalizeBookingEmailHtml,
  hasBookingDetailHref,
} from "@/lib/booking-email-html";
import { alertOfficersOfUndeliveredEmail } from "@/lib/email/delivery-failed-alert";
import { sweepStrandedQueuedEmails } from "@/lib/email/handover";

/** A write before the claim matched nothing: another writer changed the row since this run read it (#5569). */
const ROW_CHANGED_AFTER_READ = "An email row changed after the retry job read it; left as it is (#5569)";

/**
 * Retire a booking email this run will not send because it cannot be checked
 * (#2258, #2362), through the one guarded retirement (`retireReplayableEmailRow`),
 * on the row as this run read it. `logMessage` is logged only when the
 * retirement landed; a failed or missed one is logged as such. No log line
 * carries a body.
 */
async function retireBookingEmail(
  emailLog: Pick<EmailLog, "id" | "bookingId" | "templateName" | "to" | "attempts" | "htmlBody" | "bookingRetryHtmlBody">,
  { errorMessage, logMessage, bodies }: { errorMessage: string; logMessage: string; bodies?: RetiredEmailBodies },
): Promise<void> {
  const retired = await retireReplayableEmailRow({
    id: emailLog.id,
    attempts: emailLog.attempts,
    htmlBody: emailLog.htmlBody,
    bookingRetryHtmlBody: emailLog.bookingRetryHtmlBody,
    errorMessage,
    bodies,
  }).catch((err) => {
    logger.error({ err, emailLogId: emailLog.id, bookingId: emailLog.bookingId }, "Failed to retire a booking email the retry job cannot check");
    return null;
  });
  if (retired?.count === 0) logger.warn({ emailLogId: emailLog.id }, ROW_CHANGED_AFTER_READ);
  if (retired?.count !== 1) return;
  logger.warn(
    {
      emailLogId: emailLog.id,
      bookingId: emailLog.bookingId,
      templateName: emailLog.templateName,
      to: emailLog.to,
      expectedAttempts: emailLog.attempts,
    },
    logMessage,
  );
}

/**
 * A write this run makes BEFORE its claim, to a row it has decided not to send
 * (#5569, `INV-INT-043`): guarded on the row as this run read it, as the claim
 * is, so a row another run has claimed or settled since is left to it.
 * `true` only when this run's write landed; a failed or missed write is logged.
 */
async function settleUnclaimedRow(
  emailLog: Parameters<typeof emailRetryClaimWhere>[0],
  data: Prisma.EmailLogUpdateManyMutationInput,
  failureMessage: string,
): Promise<boolean> {
  const written = await prisma.emailLog
    .updateMany({ where: emailRetryClaimWhere(emailLog), data })
    .catch((err) => {
      logger.error({ err, emailLogId: emailLog.id }, failureMessage);
      return null;
    });
  if (written?.count === 1) return true;
  if (written) logger.warn({ emailLogId: emailLog.id }, ROW_CHANGED_AFTER_READ);
  return false;
}

/**
 * The state this run's pre-send claim writes (#5298, #5569, `INV-INT-043`).
 * The claim spreads it into its data, and every write after the claim is
 * guarded on the same object (`ReplayClaim`), so the two cannot drift. A
 * replay that outlasted `strandedQueuedAfterMs()` may have been settled by the
 * stranded-email sweep, and an officer may have pressed Try again since, so an
 * unguarded write could overwrite a row another replay now owns. The attempts
 * and the stamp are what tell this claim from that later one.
 *
 * The claim's own `where` adds `handoverState` to `emailRetryClaimWhere`
 * (ALP-1121): the claim writes over it, and `recordReplayFailure` puts
 * `UNCONFIRMED` back from this run's copy of the row, which must be current.
 */
function replayClaimState(newAttempts: number, claimedAt: Date) {
  return { ...HANDED_OVER, attempts: newAttempts, lastAttemptAt: claimedAt };
}
/** The row exactly as this run's claim left it: the guard on every later write. */
type ReplayClaim = { id: string } & ReturnType<typeof replayClaimState>;

/**
 * The mail server accepted the replay (or development mode stood in for it).
 * A write that fails leaves the row `QUEUED` (claimed), never `FAILED`: a
 * `FAILED` row would be re-sent on the next run although the email already
 * went out (F33, #1885). A write that misses is only logged (#5569): the email
 * went out, and the row belongs to whatever settled it.
 */
async function recordReplaySent(claim: ReplayClaim, sentIds: Partial<SentEmailIds> = {}): Promise<void> {
  try {
    const { count } = await prisma.emailLog.updateMany({
      where: claim,
      data: {
        status: "SENT",
        sentAt: new Date(),
        ...sentIds, // #5469
        errorMessage: null,
        // #3035: the row is delivered, so nothing about it is being withheld.
        // Leaving a stale `deliveryBlockReason` here would keep a SENT message
        // inside the withheld population for good; see `recordReplayFailure`
        // for why that count must drain.
        deliveryBlockReason: null,
      },
    });
    if (count === 0) {
      // The ids are kept here only, so a bounce about this copy can be traced.
      logger.warn({ emailLogId: claim.id, ...sentIds }, "A replay the mail server accepted found its row already settled by another writer (usually the stranded-email sweep); left as it is (#5569)");
    }
  } catch (err) {
    logger.error({ err, emailLogId: claim.id }, "Failed to update EmailLog to SENT after retry; leaving the row QUEUED so it is not re-sent");
  }
}

/** #5469: the retry job's suppression read failed; the row waits for the next run. */
const SUPPRESSION_UNREADABLE: unique symbol = Symbol("suppression-unreadable");

/**
 * A replay the provider refused or the transport failed. The row goes back to
 * `FAILED` for the next run, or to the review queue with an officer alert at
 * the ceiling, only while it is still as this run claimed it (#5298,
 * `INV-INT-043`): a replay that outlasted `strandedQueuedAfterMs()` may have
 * been flagged `UNCONFIRMED` at the ceiling by the stranded-email sweep, which
 * has told officers already, and an unguarded write would set its attempts
 * back below the ceiling and have it sent again.
 *
 * An email that was `UNCONFIRMED` when an officer pressed Try again (ALP-1121)
 * goes back to it, and officers get that alert rather than the retries-ran-out
 * one: this copy did not go, but the first may have arrived, and the claim's
 * `STARTED` would otherwise lose that.
 */
async function recordReplayFailure({ emailLog, claim, err }: {
  /** As this run read it, before the claim wrote over its `handoverState`. */
  emailLog: Pick<EmailLog, "id" | "to" | "templateName" | "handoverState">;
  claim: ReplayClaim;
  err: unknown;
}): Promise<void> {
  const errorMessage = err instanceof Error ? err.message : String(err);
  const newAttempts = claim.attempts;
  const firstCopyMayHaveArrived = emailLog.handoverState === "UNCONFIRMED";
  logger.error({ err, emailLogId: emailLog.id, attempt: newAttempts }, "Email retry failed");
  const restored = await prisma.emailLog
    .updateMany({
      where: claim,
      data: {
        // Restore FAILED (the claim moved the row to QUEUED) — will
        // retry again if attempts < MAX.
        status: "FAILED",
        attempts: newAttempts,
        lastAttemptAt: new Date(),
        errorMessage,
        ...(firstCopyMayHaveArrived ? { handoverState: "UNCONFIRMED" as const } : {}),
        /*
          AND CLEAR THE ENVIRONMENT BLOCK REASON (#3035 review). This row may
          have been failed by the environment gate earlier — undeclared role,
          or a live site in capture mode — and `deliveryBlockReason` was
          written nowhere else and cleared nowhere at all. So once an operator
          repaired the configuration and the replay then hit a genuine provider
          failure, the row kept the stale block reason for the life of the
          installation: counted forever by
          `readWithheldApplicationEmail`, which selects
          `FAILED` + `deliveryBlockReason NOT NULL`. Admin -> Environment would
          go on telling a healthy live club it was holding mail back, which
          breaks owner decision 1 — the count has to DRAIN after the repair,
          because a count that never drains cannot distinguish anything.

          It also falsifies the column's own documented contract in
          `schema.prisma` ("NULL for … a genuine transport failure") and
          INV-CONFIG-004's promise that a safety block is distinguishable from a
          transport failure by more than a message string. This write is now
          exactly that: a transport failure, so the reason is NULL and the
          message string is the provider's.
        */
        deliveryBlockReason: null,
      },
    })
    .catch((updateErr) => {
      logger.error({ err: updateErr, emailLogId: emailLog.id }, "Failed to update EmailLog after retry failure");
      return null;
    });
  if (restored?.count === 0) {
    logger.warn({ emailLogId: emailLog.id }, "A failed replay found its row already settled by another writer (usually the stranded-email sweep); left as it is (#5298)");
    return;
  }

  // Alert officers when email exhausts retries. Try again hands an unconfirmed
  // email back one below the ceiling, so its failure always lands here.
  if (newAttempts >= EMAIL_RETRY_MAX_ATTEMPTS) {
    await alertOfficersOfUndeliveredEmail({
      recipient: emailLog.to,
      templateName: emailLog.templateName,
      ...(firstCopyMayHaveArrived ? { stranded: "unconfirmed" as const } : { attemptCount: newAttempts }),
    });
  }
}

/**
 * N-11: Retry failed emails with backoff.
 * Queries EmailLog for FAILED records with attempts below
 * EMAIL_RETRY_MAX_ATTEMPTS and re-sends.
 * Token-bearing templates are intentionally excluded because their HTML bodies
 * are not retained in EmailLog.
 * A bounce report marks only the message it names as BOUNCED, and a complaint
 * marks none (#5469, `INV-INT-044`), so a bounced row is excluded from retry
 * recovery. Other rows to the address keep their status: suppression is re-checked per row before
 * each retry send (F26, #1885), and that check, not a status rewrite, is what
 * stops a FAILED row to an address SNS feedback has since suppressed.
 * Each row is claimed (FAILED -> QUEUED) with a guarded update before the
 * send so an interrupted or concurrent run can never deliver the same email
 * twice (F33, #1885).
 * Rows a crash left QUEUED are settled first (#5298, INV-INT-043,
 * `sweepStrandedQueuedEmails`): re-sent once if never handed over, flagged
 * to officers otherwise.
 * Runs every 30 minutes.
 *
 * The text/plain part comes from `emailPlainTextFromHtml`, the derivation the
 * first send uses (#5717). No message this worker replays carries the
 * add-to-calendar row today: only booking-confirmed renders it, and that
 * template is in SENSITIVE_EMAIL_LOG_TEMPLATES, so no body is kept to retry.
 * The census in booking-confirmed-plain-text-send.test.ts pins the call.
 */
export async function retryFailedEmails(): Promise<{
  retried: number;
  succeeded: number;
  failed: number;
  /** #5469: rows left for the next run because their suppression could not be read. */
  skipped: number;
}> {
  /*
    Environment-safety boundary (#3035, ENV-SAFETY 2; epic #2986). INV-CONFIG-004.

    This job used to build its own nodemailer transport, which is exactly why the
    epic could not simply add a check to `sendEmail`: a replay never passed
    through that function at all. It now asks the same policy and obtains its
    transport through the same clearance-gated accessor, so there is one boundary
    rather than two.

    THE TWO NON-SEND ANSWERS ARE DIFFERENT SHAPES ON PURPOSE.

    A confirmed copy returns cleanly with nothing retried. It is not a fault — a
    copy declining to replay the club's mail is the job working — and throwing
    every thirty minutes would fill a staging copy's cron history with red runs
    that mean nothing.

    A CONFIGURATION FAULT THROWS. Both remaining answers are one: an undeclared
    installation, and a live site that has declared a capture mailbox.

    A DECLARED CAPTURE COPY REPLAYS NORMALLY, into the capture. That is the one
    case where a copy legitimately transmits, and it is what lets the browser
    suite exercise this job at all.

    NEITHER TOUCHES A ROW, and that is the part worth being careful about. The
    rows are left exactly as found, so no attempt is burned and no retained body
    is dropped: the moment the role is declared, the very next run replays them.
    Marking them instead would have been the tempting shortcut and it destroys
    information — a copy restored from the club's live database holds the live
    site's genuinely-failed rows, and rewriting those as "held back by this copy"
    would both lie about their history and inflate the withheld count that #3034's
    panel reads.
  */
  const delivery = await resolveDeliveryPolicy();
  if (delivery.kind === "suppress_non_production") {
    logger.info(
      { job: "retryFailedEmails" },
      "Skipped the email retry run: this installation is not the club's live site, so no message was replayed and no provider was contacted. Every failed row is left untouched",
    );
    return { retried: 0, succeeded: 0, failed: 0, skipped: 0 };
  }
  if (delivery.kind !== "allow") {
    /*
      Every remaining answer is a CONFIGURATION FAULT — nothing has said what this
      installation is, or a live site has declared a capture mailbox — so it
      throws, exactly as an unusable delivery configuration already did. Something
      has to tell an operator that this installation has stopped sending mail and
      cannot say why.
    */
    throw new Error(
      `Email retry skipped: ${describeDeliveryDecision(delivery)}`,
    );
  }
  /*
    THE CLEARANCE IS RE-RESOLVED PER MESSAGE, NOT ONCE PER RUN (#3071 review,
    hoppers99). This job used to resolve the policy here and obtain one
    transporter for the whole batch, so a single check covered up to fifty
    messages: an administrator who switched the safer override on mid-run stopped
    `sendEmail` immediately but let every remaining queued retry go to real
    members. Two docblocks shipped in #3035 described per-message protection this
    job did not have.

    That was recorded during our own review as "a bounded limit worth stating
    rather than fixing", and that was the wrong call. The override exists so an
    operator can stop mail NOW — it is the click somebody makes the moment they
    realise a copy is about to email the club's real members — so "it takes effect
    on the next batch" is not a limit, it is the feature not working.

    WHAT IT COSTS: one primary-key read of a one-row table per message, twice
    (`resolveDeliveryPolicy` here and `requireDeliveryClearance` inside
    `getEmailTransporter`), bounded by the batch of fifty. `sendEmail` already
    pays the same per message. The transporter itself is CACHED on its
    configuration signature, so no connection is rebuilt.

    THE TWO READS ARE BOTH KEPT ON PURPOSE. Asking the policy directly is what
    preserves the two SHAPES this job established at the top of the run — a
    confirmed copy stops cleanly, a configuration fault throws — which
    `getEmailTransporter` alone cannot express, because it throws for every
    non-allow answer and would turn a correct operator action into a red cron run.
    Getting the transport through the clearance-gated accessor is what keeps the
    compile-time guarantee that no sender reaches a provider without asking. See
    the loop below.
  */

  /*
    AND ONCE HERE AS WELL, PURELY TO FAIL FAST. An unusable mail configuration
    should stop this job before it selects fifty rows, not after — which is what
    the run-level call did when it was the ONLY call, and an existing test pins
    it. The transporter it returns is deliberately discarded: the loop obtains its
    own per message, because that is where the guarantee lives. This call is a
    configuration check, not the send path's licence.
  */
  await getEmailTransporter(delivery.clearance);

  // #5298 (INV-INT-043): settle rows a crash left QUEUED first, so a row it
  // hands back as FAILED is replayed by the selection below in this same run,
  // unless 50 older-created failures fill it; then a later run replays it.
  await sweepStrandedQueuedEmails();

  // Backoff: don't retry emails until at least 15 minutes after the last attempt
  const backoffThreshold = new Date(Date.now() - EMAIL_RETRY_BACKOFF_MS);

  const failedEmails = await prisma.emailLog.findMany({
    where: {
      // `FAILED` alone, which is also what keeps a safety-suppressed row out of
      // this job for good (#3035): `SKIPPED_NON_PRODUCTION` is terminal and is
      // not in this filter, and the guarded claim below re-asserts `FAILED`
      // before any send. Do not widen this to a status list.
      ...REPLAYABLE_FAILED_EMAIL_WHERE,
      lastAttemptAt: { not: { gte: backoffThreshold } },
    },
    orderBy: { createdAt: "asc" },
    take: 50, // Process in batches to avoid overload
  });

  let retried = 0;
  let succeeded = 0;
  let failed = 0;
  let skipped = 0;

  for (const emailLog of failedEmails) {
    /*
      RE-ASKED BEFORE EVERY MESSAGE, and answered in the same two shapes as the
      run-level check above — see the comment beside `backoffThreshold`.

      IT HAPPENS BEFORE THIS ROW IS TOUCHED, which is the part that matters as
      much as the check itself. Neither branch has written anything, burned an
      attempt or dropped a retained body, so the remaining rows are left exactly
      as found and the very next run replays them once the installation may send
      again — the same "NEITHER TOUCHES A ROW" rule the run-level check states,
      applied mid-batch.
    */
    const stillPermitted = await resolveDeliveryPolicy();
    if (stillPermitted.kind === "suppress_non_production") {
      logger.info(
        { job: "retryFailedEmails", retried, succeeded, failed },
        "Stopped the email retry run part-way: this installation is no longer the club's live site — most likely an administrator switched the safer override on while the batch was running. Every remaining failed row is left untouched",
      );
      break;
    }
    if (stillPermitted.kind !== "allow") {
      // A configuration fault, and the same fault the run-level check throws on.
      // Rows already retried keep their outcome; the rest are untouched.
      throw new Error(
        `Email retry stopped part-way: ${describeDeliveryDecision(stillPermitted)}`,
      );
    }
    const { transporter, mailService } = await getEmailTransporter(stillPermitted.clearance);

    const usesBookingRetryBody = emailLog.bookingRetryHtmlBody != null;
    // Retained HTML, rendered by whichever process first attempted this
    // message. Its colours are already baked into the stored string, so it is
    // deliberately NOT re-coloured here and needs no render gate (#2900):
    // re-theming a replay would change what the member is shown relative to
    // what the club approved at send time.
    let retryHtml = emailLog.bookingRetryHtmlBody ?? emailLog.htmlBody!;
    // F26 (#1885): re-check suppression, which can postdate the row; #5469: a
    // failed read skips the row, unclaimed and counted, for the next run.
    const activeSuppression = await getActiveEmailSuppression(emailLog.to).catch((err: unknown): typeof SUPPRESSION_UNREADABLE => {
      logger.error({ err, emailLogId: emailLog.id }, "Failed to check email suppression state before retry; left for the next run");
      return SUPPRESSION_UNREADABLE;
    });
    if (activeSuppression === SUPPRESSION_UNREADABLE) { skipped++; continue; }

    if (activeSuppression) {
      const blocked = await settleUnclaimedRow(
        emailLog,
        {
          status: "BOUNCED",
          htmlBody: null,
          bookingRetryHtmlBody: null,
          errorMessage: suppressedEmailErrorMessage(activeSuppression.reason),
          // #3035: the recipient's address is the reason now, not the
          // environment. See the failure branch below on why the block reason
          // must not persist past the thing it described.
          deliveryBlockReason: null,
          // ALP-1141: `handoverState` is left alone, here and in the withhold
          // below: stopping this copy says nothing about an UNCONFIRMED first.
        },
        "Failed to update suppressed email log during retry",
      );
      // A suppressed skip is not a retry attempt, whether or not the write landed.
      if (!blocked) continue;
      logger.warn(
        {
          to: emailLog.to,
          templateName: emailLog.templateName,
          emailSuppressionId: activeSuppression.id,
          reason: activeSuppression.reason,
        },
        "Skipped email retry to suppressed recipient",
      );
      continue;
    }

    // #2258: this cron replays a retained body directly through the shared
    // transport rather than through `sendEmail`, so it never passes back through
    // that function's gate. (It used to build a nodemailer transport of its own;
    // since #3035 it obtains one from the single clearance-gated accessor, which
    // is why the environment check at the top of this function exists.) A FAILED row
    // can easily predate the moment an admin turned the booking's "No emails"
    // switch on — including the fail-closed FAILED row the gate itself writes
    // when it cannot read the switch — so re-evaluate the switch from the row's
    // bookingId before EVERY replay, and fail closed the same way the mailer
    // does.
    //
    // Rows with NO bookingId fall into two groups. Most are account, security,
    // membership, family and admin mail, which the switch must never touch and
    // which replay unchanged. But EmailLog.bookingId did not exist before the
    // #2258 migration, so every row queued by the previous release is NULL —
    // including booking-scoped ones. In the window after deploy such a row could
    // otherwise replay a confirmation for a booking that has since been
    // silenced. When the template is one that is ALWAYS about a booking, refuse
    // the replay and leave the row FAILED, so it stays in the operator's
    // email-failure review queue instead of going out or vanishing.
    if (!emailLog.bookingId) {
      if (ALWAYS_BOOKING_SCOPED_TEMPLATE_NAMES.has(emailLog.templateName)) {
        // Retire the row TERMINALLY rather than leaving it as found. Leaving it
        // below EMAIL_RETRY_MAX_ATTEMPTS would have been the worst of both worlds:
        // the row is below the operator review queue's threshold, so it would
        // surface NOWHERE; and it stays inside this cron's selection window
        // (status FAILED, attempts below the ceiling, retained body) forever, so
        // once fifty such rows exist the batch of 50 is refilled with the same
        // stuck rows every run and retry dies for every newer email behind them.
        // Pushing attempts to EMAIL_RETRY_MAX_ATTEMPTS drops it out of the query
        // and lands it in the review queue, which is what the operator needs.
        // Its body is kept: the review queue reads this row as retired with
        // its body (`REQUEUEABLE_EMAIL_FAILURE_WHERE`).
        await retireBookingEmail(emailLog, {
          errorMessage:
            "Not retried: this booking email predates the per-booking \"No emails\" switch (#2258) and carries no booking, so it cannot be checked against it. Re-send it by hand if the booking still needs it.",
          logMessage:
            "Retired a booking-scoped email with no recorded booking (queued before #2258); it cannot be checked against the booking's \"No emails\" switch",
          bodies: "keep-for-review-queue",
        });
        // Not a retry attempt: nothing was sent.
        continue;
      }
      if (!(await replayStillWanted(emailLog))) continue; // #5568: an alert whose block was lifted is retired, not sent
    } else {
      const bookingGate = await resolveBookingEmailGate(
        { bookingId: emailLog.bookingId },
        emailLog.templateName,
      );
      if (bookingGate.decision === "unknown") {
        // Fail closed: leave the row FAILED and untouched so a later run (with
        // a healthy database) decides. Not a retry attempt.
        logger.error(
          { emailLogId: emailLog.id, bookingId: emailLog.bookingId },
          "Skipped email retry: the booking's \"No emails\" switch could not be read",
        );
        continue;
      }
      if (bookingGate.decision === "withhold") {
        const withheld = await settleUnclaimedRow(
          emailLog,
          {
            status: "SKIPPED_NO_EMAILS",
            htmlBody: null,
            bookingRetryHtmlBody: null,
            errorMessage:
              'Withheld: this booking has the "No emails" switch turned on',
            // #3035: the club's own decision is the reason now. Keeping an
            // environment block reason here would also make a business
            // withhold count as an environment-safety one, which is exactly
            // the conflation INV-CONFIG-004 forbids.
            deliveryBlockReason: null,
          },
          "Failed to mark a retry as withheld for a no-emails booking",
        );
        // A withheld skip is not a retry attempt.
        if (!withheld) continue;
        logger.warn(
          {
            to: emailLog.to,
            templateName: emailLog.templateName,
            bookingId: emailLog.bookingId,
          },
          'Skipped email retry for a booking with "No emails" turned on',
        );
        continue;
      }

      if (!(await replayStillWanted(emailLog))) continue; // #5433: an email that has stopped being true is retired, not sent

      if (ALWAYS_BOOKING_SCOPED_TEMPLATE_NAMES.has(emailLog.templateName)) {
        // #2362: `bookingId` is not enough to repeat the privacy decision. An
        // email address is not authority, and old rows do not record the member
        // id or whether the retained body came from an admin override. Retire
        // those rows instead of replaying a previously-authorized URL blind.
        if (
          emailLog.bookingBodyOverrideApplied == null ||
          emailLog.bookingDetailLinkIncluded == null
        ) {
          await retireBookingEmail(emailLog, {
            errorMessage:
              "Not retried: this booking email predates retry-time recipient authorization context (#2362). Re-send it by hand if the recipient still needs it.",
            logMessage:
              "Retired a booking email with no durable retry-time recipient authorization context",
          });
          continue;
        }

        // The boolean was computed with the then-current application origin.
        // If configuration drift means the retained href can no longer be
        // located by the same-origin matcher, do not append a second link or
        // send an old one that cannot be safely removed.
        if (
          emailLog.bookingDetailLinkIncluded &&
          !hasBookingDetailHref(retryHtml)
        ) {
          await retireBookingEmail(emailLog, {
            errorMessage:
              "Not retried: the retained booking-detail link could not be safely located under the current application URL (#2362). Re-send it by hand after reviewing the recipient and deployment URL.",
            logMessage:
              "Retired a booking email whose retained detail link could not be safely re-finalized",
          });
          continue;
        }

        const bookingLink = await resolveBookingEmailLink({
          bookingId: emailLog.bookingId,
          templateName: emailLog.templateName,
          recipient: emailLog.bookingRecipientMemberId
            ? { kind: "member", memberId: emailLog.bookingRecipientMemberId }
            : { kind: "non-login-public-contact" },
          deliveryAddress: emailLog.to,
        });

        // This transforms only the retained/rendered delivery copy. Stored
        // override source is never written here: authorized overrides stay
        // byte-for-byte unchanged, while revoked/public recipients lose stale
        // authenticated hrefs before the guarded claim and send.
        retryHtml = finalizeBookingEmailHtml({
          html: retryHtml,
          bookingUrl: bookingLink.bookingUrl,
          bookingScoped: true,
          bodyOverrideApplied: emailLog.bookingBodyOverrideApplied,
        });
      }
    }

    const retainedHtml = emailLog.bookingRetryHtmlBody ?? emailLog.htmlBody;

    // F33 (#1885): claim the row before sending. If a previous run crashed
    // after SES accepted the message but before the SENT write committed, the
    // row is no longer FAILED, the claim finds nothing, and we never
    // double-send. Two overlapping cron runs race the same guarded update and
    // only one wins.
    // #5298 (INV-INT-043): the claim records that this run may now reach the
    // mail server (`HANDED_OVER`), so a crash from here leaves a row the
    // stranded-email sweep only flags. Every later write is guarded on
    // `replayClaim`, the same state.
    const claimState = replayClaimState(emailLog.attempts + 1, new Date());
    const replayClaim: ReplayClaim = { id: emailLog.id, ...claimState };
    const claim = await prisma.emailLog.updateMany({
      where: { ...emailRetryClaimWhere(emailLog), handoverState: emailLog.handoverState },
      data: {
        ...claimState,
        ...(retryHtml !== retainedHtml
          ? usesBookingRetryBody
            ? { bookingRetryHtmlBody: retryHtml }
            : { htmlBody: retryHtml }
          : {}),
        ...(emailLog.bookingDetailLinkIncluded != null
          ? { bookingDetailLinkIncluded: hasBookingDetailHref(retryHtml) }
          : {}),
      },
    });
    if (claim.count !== 1) {
      // Already claimed (or resolved) by another run — not a retry attempt.
      continue;
    }

    retried++;

    if (process.env.NODE_ENV === "development") {
      logger.info(
        { to: emailLog.to, subject: emailLog.subject },
        "Email retry (dev mode)",
      );
      await recordReplaySent(replayClaim);
      succeeded++;
      continue;
    }

    let result: SentMessageInfo;
    const serviceTag = tagOutgoingEmail(mailService); // #5520: how its reports name it
    try {
      const attachments = await retryCalendarRemovalAttachments(emailLog);
      const deliveryHtml = calendarRemovalRetryHtml(retryHtml, emailLog.templateName, attachments.length > 0);
      result = await transporter.sendMail({
        from: formatEmailFromAddress(EMAIL_FROM),
        to: emailLog.to,
        subject: emailLog.subject,
        html: deliveryHtml,
        text: emailPlainTextFromHtml(deliveryHtml), // #5717: see the note above retryFailedEmails
        attachments,
        ...serviceTag.mailOptions,
      });
    } catch (err) {
      await recordReplayFailure({ emailLog, claim: replayClaim, err });
      failed++;
      continue;
    }

    // The provider accepted the message. At-most-once beats a duplicate
    // money-adjacent email: see `recordReplaySent`.
    await recordReplaySent(replayClaim, serviceTag.sentIds(result));
    succeeded++;
  }

  return { retried, succeeded, failed, skipped };
}
