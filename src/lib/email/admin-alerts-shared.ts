import {
  ADMIN_NOTIFICATION_PREFERENCE_SELECT,
  type AdminNotificationPreferenceKey,
  resolveEffectiveAdminNotificationPreferences,
} from "../admin-notification-preferences";
import {
  ADMIN_CAPABLE_MEMBER_WHERE,
  MEMBER_ACCESS_ROLE_SELECT,
} from "@/lib/access-role-definitions";
import {
  hasAdminAreaAccess,
  type AdminAccessRequirement,
} from "@/lib/admin-permissions";
import { CLUB_SUPPORT_EMAIL } from "@/config/club-identity";
import logger from "@/lib/logger";
import { OnceEverClaimRefusedError, takeOnceEverClaim } from "@/lib/once-ever-claim-context";
import { prisma } from "@/lib/prisma";
import { loadEmailMessageSettings } from "@/lib/email-message-settings";
import { type EmailTemplateData } from "@/lib/email-message-renderer";
import type { ReportedEmailBlock } from "@/lib/email-suppression";
import {
  shouldSendAdminSystemEmail,
} from "@/lib/notification-delivery-policies";
import {
  recordAdminAlertDeliveryEscalation,
  type AdminAlertRecipientDeliveryOutcome,
} from "@/lib/email-admin-alert-escalation";
import {
  sendEmail,
  type SendTemplateData,
  type UnbrandedEmailString,
} from "./core";
import { handLostHandoversToTheRetryJob } from "./handover";
import { isLeftForTheEmailRetryJob } from "./send-outcome";
import {
  type EmailAttachment,
  isCallerRetriedAlertTemplate,
  isOwnerRetriedAlertTemplate,
  shouldPersistEmailHtml,
} from "./internal";
import {
  adminAlertIsDeliveredOrQueued,
  type AdminAlertRecipientsResult,
  type UnmuteableAdminAlertOutcome,
} from "./admin-alert-send-result";
import { releaseUnreceivedAlertCopies } from "./caller-retried-alert";

/**
 * Candidate rows for any admin-audience email (#2548). The audience is decided
 * from the access-role permission matrix, so every candidate must arrive with
 * its assignment rows AND their joined definitions — a definition-backed custom
 * role has `role: null` and resolves to nothing without them, which is exactly
 * how those roles used to be dropped from every alert.
 *
 * `canLogin` is filtered in SQL (see ADMIN_CAPABLE_MEMBER_WHERE) and re-checked
 * in the matrix — a `canLogin: false` member resolves to the empty matrix — so
 * a deactivated or login-disabled account can never be mailed an operator
 * alert.
 */
const ADMIN_AUDIENCE_CANDIDATE_SELECT = {
  email: true,
  canLogin: true,
  accessRoles: { select: MEMBER_ACCESS_ROLE_SELECT },
} as const;

// test seam
/**
 * Recipients for the system-level email-infrastructure alerts that are sent
 * directly rather than through a preference category — today the fail-closed
 * withhold alert in `email/core.ts`. Support & System editors own that surface
 * (`/admin/health`, `/admin/email-deliverability`), and a Full Admin holds
 * `support: edit`, so this is a superset of the Full Admins it used to resolve
 * from the legacy `role: "ADMIN"` scalar (#2548).
 */
export async function getAdminEmails(): Promise<string[]> {
  const admins = await prisma.member.findMany({
    where: ADMIN_CAPABLE_MEMBER_WHERE,
    select: ADMIN_AUDIENCE_CANDIDATE_SELECT,
  });
  return admins
    .filter((admin) =>
      hasAdminAreaAccess(admin, { area: "support", level: "edit" }),
    )
    .map((a) => a.email);
}

/**
 * Recipients of one alert category: everyone whose access-role matrix covers
 * the category's area and who has not switched that category off (#2548).
 * Categories outside a member's areas are masked off regardless of the stored
 * row, so widening the audience beyond Full Admins never leaks another area's
 * alerts to a scoped officer.
 *
 * Exported (#49) for the one sender that addresses TWO categories with two
 * different bodies - the Daily digest's central-server-version entry - which
 * has to see both audiences to give a member in both exactly one email.
 */
export async function getAdminAlertEmails(
  preferenceKey: AdminNotificationPreferenceKey,
): Promise<string[]> {
  const admins = await prisma.member.findMany({
    where: ADMIN_CAPABLE_MEMBER_WHERE,
    select: {
      ...ADMIN_AUDIENCE_CANDIDATE_SELECT,
      notificationPreference: {
        select: ADMIN_NOTIFICATION_PREFERENCE_SELECT,
      },
    },
  });

  return admins
    .filter(
      (admin) =>
        resolveEffectiveAdminNotificationPreferences(
          admin,
          admin.notificationPreference,
        )[preferenceKey],
    )
    .map((admin) => admin.email);
}

/** What one admin alert says. */
type AdminAlertContent = {
  subject: UnbrandedEmailString;
  html: string;
  templateData?: EmailTemplateData;
  attachments?: EmailAttachment[];
};

/** The bag inside `templateData`, when it is one. */
type DataOf<Content> = Content extends { templateData?: infer D }
  ? NonNullable<D> extends EmailTemplateData
    ? NonNullable<D>
    : never
  : never;

/**
 * The `templateData` an alert input carries, read from `build`'s result when
 * it has one, else from the input itself (#5635). The wrappers check it with
 * `SendTemplateData<string, …>`, so a `TokenLink` in it is refused: a wrapper
 * cannot prove its template is on the token-link list.
 */
type AlertTemplateData<Input> = Input extends {
  build: () => Promise<infer Content>;
}
  ? DataOf<Content>
  : DataOf<Input>;

/**
 * Send an email to all active admins who opted into the alert category, and
 * say what happened to each recipient (`AdminAlertSendResult`). Callers that
 * do not hold a claim ignore the result.
 *
 * The content is given either directly or as `build`, which is called only
 * once the policy allows the alert and someone is opted in to it (#5407): a
 * sender whose content needs a live provider read (the Xero organisation
 * stamp) then makes none for an alert that is switched off or has nobody to go
 * to. Either way the result is the same.
 */
export async function sendToAdmins<
  Input extends {
    templateName: string;
    preferenceKey: AdminNotificationPreferenceKey;
    /** The address block the alert reports, kept on each copy's row (#5568). */
    reportedBlock?: ReportedEmailBlock;
  } & (
    | (AdminAlertContent & { build?: never })
    // The build form takes none of the direct fields (#5635): a `templateData`
    // beside `build` would be the one checked, while `build`'s is the one sent.
    | ({ build: () => Promise<AdminAlertContent> } & {
        [Field in keyof AdminAlertContent]?: never;
      })
  ),
>(
  input: Input & {
    templateData?: SendTemplateData<string, AlertTemplateData<Input>>;
    build?: () => Promise<{
      templateData?: SendTemplateData<string, AlertTemplateData<Input>>;
    }>;
  },
): Promise<AdminAlertRecipientsResult> {
  const { templateName, preferenceKey } = input;
  const delivery = await shouldSendAdminSystemEmail({ templateName });
  if (!delivery.send) {
    logger.info(
      { templateName, deliveryMode: delivery.mode, reason: delivery.reason },
      "Skipped admin email by delivery policy",
    );
    return {
      deliveryAllowed: false,
      recipients: 0,
      sent: 0,
      queuedForRetry: 0,
      notDelivered: 0,
      failedBeforeLogged: 0,
    };
  }

  const emails = await getAdminAlertEmails(preferenceKey);
  // An empty audience sends nothing, so a builder is not called for it; the
  // delivery half still answers its own empty result.
  const content: AdminAlertContent =
    typeof input.build === "function"
      ? emails.length === 0
        ? { subject: "", html: "" }
        : await input.build()
      : input;
  return sendAdminAlertTo({
    emails,
    subject: content.subject,
    html: content.html,
    templateName,
    preferenceKey,
    templateData: content.templateData,
    attachments: content.attachments,
    reportedBlock: input.reportedBlock,
  });
}

/**
 * The delivery half of `sendToAdmins`, for a caller that has ALREADY resolved
 * its recipients and checked the delivery policy (#49): one send per address
 * with per-recipient error isolation, and the undeliverable escalation when not
 * one recipient received it. `preferenceKey` names the category the audience
 * was resolved from, for the escalation record. Nothing here reads a
 * preference or a policy - that is the caller's job, and the reason this is
 * separate from `sendToAdmins` rather than a flag on it.
 */
export async function sendAdminAlertTo<
  Input extends {
    emails: readonly UnbrandedEmailString[];
    subject: UnbrandedEmailString;
    html: string;
    templateName: string;
    preferenceKey: AdminNotificationPreferenceKey;
    templateData?: EmailTemplateData;
    attachments?: EmailAttachment[];
    reportedBlock?: ReportedEmailBlock;
  },
>({
  emails,
  subject,
  html,
  templateName,
  preferenceKey,
  templateData,
  attachments,
  reportedBlock,
}: Input & {
  templateData?: SendTemplateData<string, AlertTemplateData<Input>>;
}): Promise<AdminAlertRecipientsResult> {
  // A FAILED row is replayed only when it kept its body (`core.ts`); a
  // sensitive template's does not, and goes to the review queue instead.
  const failedRowIsReplayed = shouldPersistEmailHtml(templateName);
  // #5298: an owner-retried alert's lost hand-over is released to its owner, not queued.
  const ownerRetried = isOwnerRetriedAlertTemplate(templateName);
  // #5255: the once-ever claim this alert is sent under, if any; every
  // recipient's row confirms it, and a later alert in the same send gets none.
  const onceEverClaim = takeOnceEverClaim();
  const outcomes = await Promise.all(
    emails.map(async (email): Promise<
      AdminAlertRecipientDeliveryOutcome & {
        queuedForRetry: boolean;
        logged: boolean;
        lostForWantOfARow: boolean;
        claimRefused?: true;
        handoverLost?: string;
      }
    > => {
      // Whether this copy's EmailLog row was written (`onAttemptLogged`, as
      // `sendUnmuteableAdminAlert` tracks it): only a logged copy can be
      // marked FAILED and replayed by the retry cron.
      let logged = false;
      try {
        const outcome = await sendEmail({
          to: email,
          subject,
          html,
          // Admin-audience alerts are NEVER withheld by a booking flag (#2258).
          // Belt and braces: the gate also exempts them by registry audience, so
          // even a future caller that threaded a bookingId here could not
          // silence an operator alert.
          bookingContext: "none",
          templateName,
          templateData,
          attachments,
          onAttemptLogged: () => {
            logged = true;
          },
          ...(onceEverClaim ? { onceEverClaim } : {}),
          ...(reportedBlock ? { reportedBlock } : {}),
        });

        // Admin alert recipients are real admin addresses, never walk-in
        // placeholders (#1935); fold the not-sent outcomes into "suppressed".
        // An environment FAULT (not a confirmed non-production copy) leaves a
        // FAILED row the retry cron sends once the installation is corrected,
        // and a lost hand-over (#5298) a row the stranded-email sweep hands it,
        // but only if the row was written (#5407): without one it is lost.
        const handoverLost = outcome.status === "handover_lost";
        const replayableFault =
          isLeftForTheEmailRetryJob(outcome) && failedRowIsReplayed && !(handoverLost && ownerRetried);
        return {
          status: outcome.status === "sent" ? "sent" : "suppressed",
          queuedForRetry: replayableFault && logged,
          logged,
          lostForWantOfARow: replayableFault && !logged,
          ...(handoverLost ? { handoverLost: outcome.emailLogId } : {}),
        };
      } catch (err) {
        if (err instanceof OnceEverClaimRefusedError) {
          // #5255: nothing was recorded or sent, and the claim helper or the
          // sweep has the next run send it: not a delivery failure, so it
          // neither counts as queued nor escalates as undeliverable.
          logger.warn({ err, to: email, templateName }, "Admin alert not sent: its once-ever claim was refused");
          return { status: "suppressed", queuedForRetry: false, logged: false, lostForWantOfARow: false, claimRefused: true };
        }
        logger.error(
          { err, to: email, templateName },
          "Failed to send admin alert",
        );
        // A transport failure marks this recipient's EmailLog row FAILED for
        // the retry cron. A throw before that row exists (a render that threw,
        // for example on a stored override, or a log write that failed and was
        // swallowed before a transport failure) leaves nothing to replay: it is
        // not queued, and is counted in `failedBeforeLogged` (#5407).
        return { status: "failed", queuedForRetry: failedRowIsReplayed && logged, logged, lostForWantOfARow: !logged };
      }
    }),
  );

  // A recipient whose once-ever claim was refused is retried by its next run,
  // so it is left out of the undeliverable escalation (#5255).
  const escalatable = outcomes.filter((outcome) => !outcome.claimRefused);
  if (
    escalatable.length > 0 &&
    outcomes.every((outcome) => outcome.status !== "sent")
  ) {
    await recordAdminAlertDeliveryEscalation({
      templateName,
      preferenceKey,
      outcomes: escalatable.map(({ status }) => ({ status })),
    }).catch((err) =>
      logger.error(
        { err, templateName },
        "Failed to record undeliverable admin alert escalation",
      ),
    );
  }
  const sent = outcomes.filter((outcome) => outcome.status === "sent").length;
  const queuedForRetry = outcomes.filter(
    (outcome) => outcome.status !== "sent" && outcome.queuedForRetry,
  ).length;
  const result: AdminAlertRecipientsResult = {
    deliveryAllowed: true,
    recipients: outcomes.length,
    sent,
    queuedForRetry,
    notDelivered: outcomes.length - sent - queuedForRetry,
    failedBeforeLogged: outcomes.filter((outcome) => outcome.lostForWantOfARow).length,
  };
  // #5298: an owner-retried alert somebody received, or the retry job holds a
  // copy of, settles its owner (`adminAlertIsDeliveredOrQueued`, the rule its
  // claim is kept on), so a copy that lost its hand-over goes to the retry job
  // now, as in `sendUnmuteableAdminAlert`.
  if (ownerRetried && adminAlertIsDeliveredOrQueued(result)) {
    await handLostHandoversToTheRetryJob(outcomes.flatMap((outcome) => outcome.handoverLost ?? []), templateName);
  }
  return result;
}

/**
 * Recipients for an alert nobody may mute (#2761).
 *
 * Same audience rule as every other admin alert — whoever's access-role matrix
 * can EDIT the area that owns the work — with the per-member notification
 * preference deliberately NOT read. The permission is not a mute: it is who the
 * club has made responsible. The checkbox is a mute, and the owner's decision
 * (10 Aug 2026) is that an automatic money movement is not silenceable.
 *
 * AND IT CANNOT COME BACK EMPTY, which is the other half of that decision. A club
 * can genuinely have nobody holding an area at `edit` — a small club running on
 * one Full Admin who was just deactivated, or a custom role set that lost finance
 * edit — and `sendToAdmins` would then send zero emails and log nothing anybody
 * reads. Two fallbacks, each strictly wider than the last:
 *
 * 1. the area's own editors;
 * 2. Support & System editors (`getAdminEmails`), the audience the locked
 *    email-infrastructure alerts already use — for the built-in roles that is the
 *    Full Admins. **Note what this can widen to:** `support: edit` is a different
 *    area from the one that owns the alert, so a club whose custom role set has a
 *    tech-support editor and no finance editor mails that person a body carrying
 *    the member's name, stay, refunded amount and payment identifiers. That is a
 *    declared trade-off, recorded in `INV-ADDPAY-065` and
 *    `docs/guides/notification-recipients.md`: reaching somebody in a degraded
 *    state beats reaching nobody, and the state is logged.
 * 3. the club's own SUPPORT ADDRESS, resolved the way every other outbound mail
 *    resolves it — `EmailMessageSetting.supportEmail` (what an admin typed into
 *    `/admin/email-messages`), else `config/club.json`'s. It is deliberately NOT
 *    `CLUB_SUPPORT_EMAIL`: that constant is `SAFE_DEFAULT_CONFIG.supportEmail`,
 *    the frozen unconfigured-club literal `support@example.org`, which SES accepts
 *    and bounces asynchronously — `sendEmail` would report "sent", the
 *    undeliverable escalation below would never fire, and the alert would vanish
 *    in exactly the state this fallback exists for. The literal survives only as
 *    the last guard against a blank setting, which `getDefaultEmailMessageSettings`
 *    already makes unreachable in practice.
 *
 * The caller is told which one answered so it can log it: falling past the first
 * step means the club's own permission setup no longer names anybody for this
 * work, and that is worth seeing in the logs even though the mail went out.
 */
async function resolveUnmuteableAdminAlertRecipients(
  requirement: AdminAccessRequirement,
): Promise<{ emails: string[]; source: "area" | "support" | "club-support" }> {
  const admins = await prisma.member.findMany({
    where: ADMIN_CAPABLE_MEMBER_WHERE,
    select: ADMIN_AUDIENCE_CANDIDATE_SELECT,
  });
  const areaEditors = admins
    .filter((admin) => hasAdminAreaAccess(admin, requirement))
    .map((admin) => admin.email);
  if (areaEditors.length > 0) {
    return { emails: areaEditors, source: "area" };
  }

  const supportEditors = await getAdminEmails();
  if (supportEditors.length > 0) {
    return { emails: supportEditors, source: "support" };
  }

  return {
    emails: [await resolveClubSupportMailbox()],
    source: "club-support",
  };
}

/**
 * The club's real support mailbox, for the last rung of the ladder above.
 *
 * DB-first through the same loader every outbound email already uses, so the
 * address is whatever the club typed into `/admin/email-messages` — and
 * `config/club.json`'s when nothing is stored. Wrapped because this runs in the
 * state where things are already going wrong: a settings read that throws must not
 * turn "nobody holds finance edit" into "no mail at all", so it degrades to the
 * frozen literal and says so.
 */
async function resolveClubSupportMailbox(): Promise<string> {
  try {
    const settings = await loadEmailMessageSettings();
    const configured = settings.supportEmail?.trim();
    if (configured) return configured;
  } catch (err) {
    logger.error(
      { err },
      "Could not read the club's support address for an unmuteable admin alert; falling back to the bootstrap default",
    );
  }
  return CLUB_SUPPORT_EMAIL;
}

/**
 * Send an admin alert that no notification preference can silence (#2761).
 *
 * The difference from `sendToAdmins` is exactly two things: no per-member
 * preference is read, and the recipient set cannot be empty (see above). Everything
 * else is deliberately identical — the same audience-by-permission rule, the same
 * per-recipient error isolation, and the same undeliverable escalation when not one
 * recipient received it. Returns sent/undelivered for callers that own retries.
 *
 * #4669: for a caller-retried template (`isCallerRetriedAlertTemplate`), a send
 * nobody received first releases its rows (`caller-retried-alert.ts`), so the
 * owner's retry is the only one; `queued-for-retry` when the email retry cron
 * already holds a copy and so keeps them all. A copy lost while another went
 * out is the cron's to replay.
 *
 * IT DOES NOT CONSULT THE CLUB-WIDE DELIVERY POLICY EITHER, and that is not an
 * oversight. Every template sent through here is in
 * `LOCKED_DELIVERY_TEMPLATE_NAMES`, so `/admin/notification-delivery-policies`
 * refuses to change its mode — but `shouldSendAdminSystemEmail` reads whatever row
 * is in the table regardless of the lock, so consulting it would leave one more
 * way for a stray row to mute an automatic money movement. The fail-closed
 * withhold alert in `email/core.ts` takes the same direct route for the same
 * reason.
 */
export async function sendUnmuteableAdminAlert<
  Input extends {
    subject: UnbrandedEmailString;
    html: string;
    templateName: string;
    templateData?: EmailTemplateData;
    requirement: AdminAccessRequirement;
  },
>({
  subject,
  html,
  templateName,
  templateData,
  requirement,
}: Input & {
  templateData?: SendTemplateData<string, AlertTemplateData<Input>>;
  /** The area whose editors own the work this alert reports. */
  requirement: AdminAccessRequirement;
}): Promise<UnmuteableAdminAlertOutcome> {
  const { emails, source } = await resolveUnmuteableAdminAlertRecipients(
    requirement,
  );
  if (source !== "area") {
    logger.warn(
      { templateName, recipientSource: source, recipientCount: emails.length },
      "Sent an unmuteable admin alert to a fallback audience: nobody holds edit access to the area that owns it",
    );
  }

  const attemptLogIds: string[] = [];
  // #5255: as `sendAdminAlertTo`, the once-ever claim goes to this alert's own rows only.
  const onceEverClaim = takeOnceEverClaim();
  const outcomes = await Promise.all(
    emails.map(async (email): Promise<AdminAlertRecipientDeliveryOutcome & { claimRefused?: true; handoverLost?: string }> => {
      try {
        const outcome = await sendEmail({
          to: email,
          subject,
          html,
          // Admin-audience alerts are NEVER withheld by a booking flag (#2258).
          bookingContext: "none",
          templateName,
          templateData,
          onAttemptLogged: (emailLogId) => attemptLogIds.push(emailLogId),
          ...(onceEverClaim ? { onceEverClaim } : {}),
        });
        // A confirmed copy holds the message back and records that. Nothing is
        // wrong and nothing should retry, so a once-ever caller keeps its claim.
        // The other withhold reasons are faults and stay undelivered.
        const heldOnACopy =
          outcome.status === "withheld_for_environment" &&
          outcome.reason === "environment_non_production";
        if (outcome.status === "handover_lost") return { status: "suppressed", handoverLost: outcome.emailLogId };
        return { status: outcome.status === "sent" || heldOnACopy ? "sent" : "suppressed" };
      } catch (err) {
        if (err instanceof OnceEverClaimRefusedError) {
          // #5255: as `sendAdminAlertTo`, a refused claim is retried, not undeliverable.
          logger.warn({ err, to: email, templateName }, "Unmuteable admin alert not sent: its once-ever claim was refused");
          return { status: "suppressed", claimRefused: true };
        }
        logger.error(
          { err, to: email, templateName },
          "Failed to send unmuteable admin alert",
        );
        return { status: "failed" };
      }
    }),
  );

  const nobodyReceivedIt = outcomes.every((outcome) => outcome.status !== "sent");
  // #5298: a lost hand-over left its row, body and all, to the stranded-email
  // sweep, which re-sends it. Like a copy the cron holds, every copy is kept
  // and the owner does not send it again. Not an owner-retried alert: the sweep
  // releases that one to its owner, whose retry is then the only one.
  const ownerRetried = isOwnerRetriedAlertTemplate(templateName);
  const lostHandovers = outcomes.flatMap((outcome) => outcome.handoverLost ?? []);
  const sweepHoldsACopy = shouldPersistEmailHtml(templateName) && !ownerRetried && lostHandovers.length > 0;
  // Before anything else can fail, and before the owner can retry.
  const release =
    nobodyReceivedIt && !sweepHoldsACopy && isCallerRetriedAlertTemplate(templateName)
      ? await releaseUnreceivedAlertCopies(attemptLogIds, templateName)
      : null;
  // An owner-retried alert somebody did receive, or whose copies the cron
  // holds: its owner sees "sent" or "queued-for-retry" and sends nothing more,
  // so a copy that lost its hand-over goes to the cron now (#4669's "the
  // cron's to replay"), before the sweep can release it to an owner that is no
  // longer retrying.
  if (ownerRetried && (!nobodyReceivedIt || release === "cron-holds-a-copy")) {
    await handLostHandoversToTheRetryJob(lostHandovers, templateName);
  }

  // Recipients refused for their once-ever claim are retried, not escalated (#5255).
  const escalatable = outcomes.filter((outcome) => !outcome.claimRefused);
  const everyRecipientRefused = outcomes.length > 0 && escalatable.length === 0;
  if (nobodyReceivedIt && !everyRecipientRefused) {
    // No `outcomes.length > 0` guard, unlike sendToAdmins: an empty set is
    // impossible here by construction, so if one ever appears it is a defect and
    // must escalate rather than pass as "nothing to do".
    await recordAdminAlertDeliveryEscalation({
      templateName,
      // There is no preference key — that is the point of this path — and the
      // escalation record says so rather than naming one that does not gate it.
      preferenceKey: "none (delivery-locked)",
      outcomes: escalatable.map(({ status }) => ({ status })),
    }).catch((err) =>
      logger.error(
        { err, templateName },
        "Failed to record undeliverable unmuteable admin alert escalation",
      ),
    );
  }
  if (!nobodyReceivedIt) return "sent";
  return release === "cron-holds-a-copy" || sweepHoldsACopy ? "queued-for-retry" : "undelivered";
}

export async function shouldSendDirectAdminSystemEmail(templateName: string) {
  const delivery = await shouldSendAdminSystemEmail({ templateName });
  if (!delivery.send) {
    logger.info(
      { templateName, deliveryMode: delivery.mode, reason: delivery.reason },
      "Skipped direct admin email by delivery policy",
    );
    return false;
  }
  return true;
}
