import { EMAIL_FROM } from "../email-sender";
import { emailPlainTextFromHtml } from "./plain-text";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { recordEmailAttempt } from "./attempt-log";
import { senderEmailRow } from "./handover";
import { tagOutgoingEmail } from "./provider-message-id";
import {
  formatEmailFromAddressWithSettings,
} from "@/lib/email-message-settings";
import {
  prepareEmailMessage,
  type EmailTemplateData,
} from "@/lib/email-message-renderer";
import type {
  TOKEN_LINK_TEMPLATES,
  TokenLink,
  TokenLinkTemplateName,
} from "@/lib/email-token-links";
import {
  getActiveEmailSuppression,
  normalizeEmailAddress,
} from "@/lib/email-suppression";
import { suppressedEmailErrorMessage } from "./suppressed-email-message";
import {
  resolveBookingEmailGate,
  type EmailBookingContext,
} from "@/lib/booking-email-suppression";
import { canReceiveEmail } from "@/lib/placeholder-contact-email";
import { resolveBookingEmailLink } from "@/lib/booking-email-authority";
import {
  finalizeBookingEmailHtml,
} from "@/lib/booking-email-html";
import {
  getEmailTransporter,
  logDeliveredTransport,
  shouldPersistEmailHtml,
  type EmailAttachment,
} from "./internal";
import {
  resolveEmailEnvironmentGate,
  type EmailEnvironmentWithheldReason,
} from "./environment-gate";
// A pure string builder, and `email-message-renderer` above already pulls the
// template layer in, so this adds no failure mode to the alert that reports a
// failure (#2689).
import { adminEmailWithheldTemplate } from "@/lib/email-templates/admin-ops";
import {
  ensureEmailPaletteReady,
  renderEmailHtml,
} from "@/lib/email-theme";

export type EmailSendOutcome =
  // A durable event already has a log row; FAILED rows remain owned by the
  // retry worker. This says recorded, not delivered.
  | { status: "already_recorded"; emailLogId: string }
  | { status: "queued"; emailLogId: string }
  | {
      status: "sent";
      emailLogId: string | null;
      messageId: string | null;
    }
  | {
      status: "suppressed";
      emailLogId: string | null;
      emailSuppressionId: string;
      reason: string;
    }
  // A club-internal walk-in placeholder recipient (#1935): the owner has no
  // real address, so nothing is ever sent — independent of any notify choice.
  | {
      status: "skipped_placeholder_recipient";
      emailLogId: null;
      reason: string;
    }
  // NO RECIPIENT AT ALL (#3369). An organisation with no recorded address
  // presents an empty `email` — see `bookingOwner()` — and fifty-two booking
  // send sites read it straight through. One gate in `sendEmail` beats fifty-two
  // guards, and records the skip instead of taking a provider rejection for it.
  | { status: "skipped_no_recipient"; emailLogId: null; reason: string }
  // #2258 (owner decision D10): the booking this message belongs to carries the
  // per-booking "No emails" switch, so nothing was transmitted. `reason`
  // separates the deliberate case from the fail-closed one:
  //   booking_no_emails      — the switch is on (EmailLog SKIPPED_NO_EMAILS)
  //   booking_flag_unreadable — the switch could not be read, so the gate
  //                             withheld the send anyway (EmailLog FAILED, so
  //                             the retry cron re-evaluates it later)
  // Callers are NOT expected to act on this: almost every booking send is an
  // un-awaited `.catch(log)`, so the mailer records the outcome itself.
  | {
      status: "withheld_for_booking";
      emailLogId: string | null;
      bookingId: string;
      reason: "booking_no_emails" | "booking_flag_unreadable";
    }
  // #3035 (ENV-SAFETY 2): the environment-safety delivery boundary held the
  // message back. `reason` separates the two cases, which need opposite
  // treatment and must never be collapsed into one another or into the
  // booking-scoped withhold above:
  //   environment_non_production — a confirmed copy pointed at a live provider. A
  //                                terminal outcome (EmailLog
  //                                SKIPPED_NON_PRODUCTION), nothing to retry,
  //                                nothing wrong.
  //   environment_unknown        — nothing has declared which installation this
  //                                is. A FAULT: EmailLog FAILED with a
  //                                deliveryBlockReason.
  //   capture_transport_in_production — the live site declares a capture mailbox.
  //                                Also a FAULT; it clears when the transport
  //                                flags are corrected.
  // BOTH FAULTS ARE REPLAYABLE ONLY IF THE ROW HOLDS A BODY — not so for the 26
  // SENSITIVE_EMAIL_LOG_TEMPLATES or a redacted recipient, where the gate writes
  // the retry ceiling instead so it lands in the review queue for a manual
  // re-send. Reasoning: `environment-gate.ts`.
  // A copy that has DECLARED a capture mailbox never appears here: it transmits
  // into the capture and the outcome is an ordinary `sent`.
  | {
      status: "withheld_for_environment";
      emailLogId: string | null;
      reason: EmailEnvironmentWithheldReason;
    }
  // #5298 (INV-INT-043): not transmitted, because the send lost (or could not
  // write) its row's hand-over claim. The stranded-email sweep owns the row, so
  // a caller must not send a copy of its own (`isLeftForTheEmailRetryJob`).
  | { status: "handover_lost"; emailLogId: string };

function assertNoCrlf(value: string, field: string) {
  if (/[\r\n]/.test(value)) {
    throw new Error(`Email header field ${field} contains CR/LF`);
  }
}

// Defense-in-depth: subject lines interpolate user-controlled member names
// (issue #323). Schema-level sanitization at API boundaries is the first line
// of defense, but a contaminated row from before the fix would still trip the
// CRLF guard on `from`/`to`. Strip CRLF from the subject before send so the
// email never silently fails — `from`/`to` keep the throw because CRLF there
// indicates a configuration/normalizer bug, not user input.
function sanitizeEmailSubject(subject: string) {
  return subject.replace(/[\r\n]+/g, " ").trim();
}


// ---------------------------------------------------------------------
// #2258 FAIL-CLOSED ALERT.
//
// A deliberate withhold is visible: it lands in the booking's withheld list.
// A fail-CLOSED withhold is not. It writes a FAILED EmailLog row so the retry
// cron can re-evaluate it — but for the sensitive, body-less templates
// (SENSITIVE_EMAIL_LOG_TEMPLATES, which includes booking-confirmed) the cron's
// query requires a retained htmlBody, so it never sees the row; attempts stays
// at 1, so it never reaches the >=3 exhausted-retry review queue either. The
// member is silently owed an email nobody knows about. Tell an operator.
//
// Sent as `admin-email-failure`, the locked system template already used for
// "this email will not be delivered and will not be retried", to every active
// admin — the same direct shape cron-email-retry uses for it. Deliberately NOT
// routed through sendToAdmins/a notification preference: this template is in
// LOCKED_DELIVERY_TEMPLATE_NAMES precisely because an admin must not be able to
// mute it, and a preference key would let them.
//
// Imported dynamically because admin-alerts-shared imports this module.
// Throttled per booking+template so a database outage — where EVERY send fails
// closed — cannot turn one fault into an alert storm.
const FAIL_CLOSED_ALERT_COOLDOWN_MS = 15 * 60 * 1000;
// Global ceiling as well as the per-key one: a partial database fault silences
// MANY bookings at once, and the per-key throttle alone lets N bookings x M
// templates each fan out to every admin, awaited inline in the send path.
const FAIL_CLOSED_ALERT_GLOBAL_WINDOW_MS = 15 * 60 * 1000;
const FAIL_CLOSED_ALERT_GLOBAL_MAX = 5;
const failClosedAlertSentAt = new Map<string, number>();
let failClosedAlertWindowStart = 0;
let failClosedAlertWindowCount = 0;

/** Test seam: the throttle is module state and must not leak between tests. */
export function __resetFailClosedAlertThrottle() {
  failClosedAlertSentAt.clear();
  failClosedAlertWindowStart = 0;
  failClosedAlertWindowCount = 0;
}

async function alertAdminsOfFailClosedWithhold(params: {
  bookingId: string;
  templateName: string;
  recipient: string;
}) {
  const key = `${params.bookingId}:${params.templateName}`;
  const now = Date.now();
  const last = failClosedAlertSentAt.get(key);
  if (last != null && now - last < FAIL_CLOSED_ALERT_COOLDOWN_MS) return;

  if (now - failClosedAlertWindowStart >= FAIL_CLOSED_ALERT_GLOBAL_WINDOW_MS) {
    failClosedAlertWindowStart = now;
    failClosedAlertWindowCount = 0;
  }
  if (failClosedAlertWindowCount >= FAIL_CLOSED_ALERT_GLOBAL_MAX) {
    logger.error(
      { bookingId: params.bookingId, templateName: params.templateName },
      "Suppressed a fail-closed withhold alert: the global alert ceiling for this window is reached (a broad database fault is withholding many emails)",
    );
    return;
  }

  const { getAdminEmails } = await import("./admin-alerts-shared");
  const admins = await getAdminEmails();
  const html = await renderEmailHtml(() => adminEmailWithheldTemplate({
    templateName: params.templateName,
    bookingId: params.bookingId,
  }));
  for (const admin of admins) {
    await sendEmail({
      to: admin,
      subject: "An email to a member could not be sent",
      html,
      templateName: "admin-email-failure",
      templateData: {
        originalTemplateName: params.templateName,
        bookingId: params.bookingId,
        originalRecipient: params.recipient,
        // Required by the admin-email-failure registry template. This alert is
        // raised on the FIRST fail-closed withhold, so the count is 1.
        attemptCount: 1,
      },
      // Admin audience: unsuppressible by design, and this alert exists
      // precisely because a booking-scoped send could not be evaluated.
      bookingContext: "none",
    });
  }

  // Arm the throttle only AFTER a successful send. Arming it up front meant
  // that in the very scenario this alert exists for — a database outage, where
  // getAdminEmails() is itself a failing prisma call — the first attempt threw,
  // the key stayed armed for the whole cooldown, and the operator was never
  // told about anything withheld during the outage.
  failClosedAlertSentAt.set(key, Date.now());
  failClosedAlertWindowCount += 1;
  // Bound the map: this process can see many bookings over its lifetime.
  if (failClosedAlertSentAt.size > 500) {
    const cutoff = Date.now();
    for (const [entryKey, at] of failClosedAlertSentAt) {
      if (cutoff - at >= FAIL_CLOSED_ALERT_COOLDOWN_MS) {
        failClosedAlertSentAt.delete(entryKey);
      }
    }
  }
}

/**
 * True when `V` still carries the `TokenLink` brand. `TokenLink` is a subtype
 * of `string`, so a plain `Exclude` would not see it; `Extract` does.
 */
type HasBrand<V> = [Extract<V, TokenLink>] extends [never] ? false : true;

type IsNever<T> = [T] extends [never] ? true : false;

type LinkKeyOf<N extends TokenLinkTemplateName> =
  (typeof TOKEN_LINK_TEMPLATES)[N]["link"];

/**
 * A `TokenLink` constituent is `never` unless every name in `N` is a
 * `TOKEN_LINK_TEMPLATES` key and the property is a link key shared by all of
 * them. `[N] extends […]` stops a union from distributing, which would accept
 * the link when only one arm is a token-link email. A `string` index key is
 * refused before the link-key test, because `[LinkKeyOf<N>] extends [string]`
 * is true. A `string` or `any` name is refused first (`string extends N`);
 * `never` is refused next, because it satisfies the token-link name test.
 * Plain `string` stays allowed in the data, so a composed `ical` block and a
 * stored renderer bag still type-check.
 *
 * A property typed `any` is also refused: `HasBrand<any>` is true, so the
 * property becomes `never`. An `any` value could hide a link.
 */
type CheckedData<N extends string, D> = {
  [K in keyof D]: HasBrand<D[K]> extends true
    ? string extends N
      ? never
      : IsNever<N> extends true
        ? never
        : string extends K
          ? never
          : [N] extends [TokenLinkTemplateName]
            ? [LinkKeyOf<N>] extends [K]
              ? D[K]
              : never
            : never
    : D[K];
};

/**
 * Template data `sendEmail` accepts for template `N`. `NoInfer` keeps `D` from
 * widening through the intersection: without it, `maybeLink ?? ""` can lose
 * the brand after `""` widens and slip into a non-token email.
 *
 * Admin-alert wrappers take this with `N` as `string`, so a branded link is
 * refused there too: those helpers cannot prove the template is on the list.
 *
 * `sendEmail`'s `templateName` is `N`, not `N | "unknown"`: the latter lets a
 * union that includes `"unknown"` infer `N` as the other arm and accept a
 * token link. The type default and the runtime default are both `"unknown"`
 * and must stay the same; `"unknown" as N` keeps the parameter typed as `N`.
 *
 * `D` defaults to `never`, not `EmailTemplateData`. An explicit type argument
 * such as `sendEmail<"waitlist-offer">` stops inference of `D`, and the wide
 * bag would then accept a `TokenLink` because the brand is a subtype of
 * `string`.
 */
export type SendTemplateData<N extends string, D> = NoInfer<D> & CheckedData<N, D>;

/**
 * A `string` that is not a `TokenLink`. `subject`, `text`, `to` and
 * `logRecipient` use this so a branded link cannot be passed there. `html`
 * cannot: a template literal holding the link widens to `string`.
 */
export type UnbrandedEmailString = string & { readonly __tokenLink?: never };

export async function sendEmail<
  N extends string = "unknown",
  D extends EmailTemplateData = never,
>({
  to,
  subject,
  html,
  text,
  templateName = "unknown" as N,
  templateData,
  attachments,
  logRecipient,
  lodgeId,
  bookingContext,
  idempotencyKey,
  deferDelivery,
  onAttemptLogged,
  onceEverClaim,
}: {
  to: UnbrandedEmailString;
  subject: UnbrandedEmailString;
  html: string;
  text?: UnbrandedEmailString;
  attachments?: EmailAttachment[];
  logRecipient?: UnbrandedEmailString;
  // Lodge whose identity this message carries (multi-lodge phase 8);
  // omitted/null resolves the club's default lodge identity.
  lodgeId?: string | null;
  // Which booking this message belongs to (#2258). REQUIRED and a discriminated
  // union on purpose: every new send site is a compile error until its author
  // states either the real booking id or the explicit `"none"`. A booking-scoped
  // message that passes `"none"` escapes the per-booking "No emails" switch, so
  // thread the real id wherever one exists.
  bookingContext: EmailBookingContext;
  // This attempt's EmailLog id once written, which a throw cannot return (#4669).
  onAttemptLogged?: (emailLogId: string) => void;
  onceEverClaim?: Parameters<typeof recordEmailAttempt>[0]["onceEverClaim"]; // #5255: an admin alert's claim, confirmed by its row
} & (
  // Stable business-event identity makes logging mandatory before delivery;
  // the EmailLog primary key serializes concurrent re-drives. Deferred mail
  // is sent exclusively by the retry worker and must carry such an identity.
  | { deferDelivery: true; idempotencyKey: string }
  | { deferDelivery?: false; idempotencyKey?: string }
) & (
  // An omitted name is sent as "unknown". Checking that arm as `N` would let
  // `sendEmail<"password-reset", { resetUrl: TokenLink }>` accept a link the
  // runtime then sends under "unknown".
  | {
      templateName: N;
      templateData?: SendTemplateData<N, D>;
    }
  | {
      templateName?: undefined;
      templateData?: SendTemplateData<"unknown", D>;
    }
)): Promise<EmailSendOutcome> {
  // Backstop for the render gate (#2900). Callers build `html` inside
  // `renderEmailHtml()`, so the palette is normally loaded before this line —
  // this await then costs nothing. It still matters for the renders that happen
  // BELOW it: `prepareEmailMessage` re-renders the whole shell when a stored
  // body override applies, and `alertAdminsOfFailClosedWithhold` builds a
  // template of its own. It also means a cron retry replaying HTML rendered by
  // an older process still warms this process's palette for the next message.
  await ensureEmailPaletteReady();

  const bookingLink =
    bookingContext === "none"
      ? null
      : await resolveBookingEmailLink({
          bookingId: bookingContext.bookingId,
          templateName,
          recipient: bookingContext.recipient,
          deliveryAddress: to,
        });
  const prepared = await prepareEmailMessage({
    templateName,
    subject,
    html,
    templateData: {
      ...(templateData ?? {}),
      bookingUrl: bookingLink?.bookingUrl ?? "",
    },
    lodgeId,
  });
  prepared.html = finalizeBookingEmailHtml({
    html: prepared.html,
    bookingUrl: bookingLink?.bookingUrl ?? null,
    bookingScoped: bookingContext !== "none",
    bodyOverrideApplied: prepared.bodyOverrideApplied,
  });
  const from = formatEmailFromAddressWithSettings(
    prepared.settings,
    EMAIL_FROM,
  );
  const plainTextBody = text || emailPlainTextFromHtml(prepared.html);
  const normalizedRecipient = normalizeEmailAddress(to);

  // NOT A DESTINATION — two ways, both short-circuiting every send path without
  // queueing anything or writing an EmailLog row. EMPTY is an organisation with
  // no recorded address (#3369), which answers `""` by design while the booking
  // sends read it straight through; without this the provider gets an empty
  // recipient and the club a delivery failure that hides the cause. SKIPPED not
  // thrown, because nearly every booking send is an un-awaited `.catch(log)`.
  // `.invalid` is a walk-in placeholder owner (#1935), stored so `Member.email`
  // stays non-nullable; that skip ignores any per-booking notify choice.
  if (!canReceiveEmail(normalizedRecipient)) {
    if (normalizedRecipient === "") {
      logger.warn({ templateName, bookingContext }, "Skipped email with no recipient address (#3369)");
      return { status: "skipped_no_recipient", emailLogId: null, reason: "no_recipient" };
    }
    logger.info({ templateName }, "Skipped email to walk-in placeholder recipient");
    return { status: "skipped_placeholder_recipient", emailLogId: null, reason: "placeholder_recipient" };
  }

  const emailLogRecipient = logRecipient?.trim() || to;
  const recipientRedactedInLogs = emailLogRecipient !== to;
  const persistHtmlBody =
    !recipientRedactedInLogs && shouldPersistEmailHtml(templateName);
  const sanitizedSubject = sanitizeEmailSubject(prepared.subject);

  assertNoCrlf(from, "from");
  assertNoCrlf(to, "to");
  assertNoCrlf(normalizedRecipient, "to");
  assertNoCrlf(emailLogRecipient, "logRecipient");

  const recorded = await recordEmailAttempt({
    recipient: emailLogRecipient,
    subject: sanitizedSubject,
    templateName,
    html: prepared.html,
    bookingContext,
    bodyOverrideApplied: prepared.bodyOverrideApplied,
    persistHtmlBody,
    hasAttachments: Boolean(attachments?.length),
    idempotencyKey,
    deferDelivery,
    onceEverClaim,
  });
  if (recorded.kind === "already_recorded") {
    return { status: "already_recorded", emailLogId: recorded.emailLogId };
  }
  const emailLogId = recorded.emailLogId;
  if (emailLogId) onAttemptLogged?.(emailLogId);
  // #5298 (INV-INT-043): every write below lands only while the row is still this sender's.
  const row = emailLogId ? senderEmailRow(emailLogId, { deferred: Boolean(deferDelivery) }) : null;

  // ---------------------------------------------------------------------
  // Per-booking "No emails" switch (#2258, owner decision D10).
  //
  // Runs BEFORE the SES bounce check and before the dev-mode short-circuit, so
  // no code path below can transmit. Note the deliberate asymmetry with the
  // bounce check further down: THAT one fails open (`.catch(... return null)`)
  // because an unreachable suppression table must not stop the club's mail.
  // This one fails CLOSED — see booking-email-suppression.ts.
  // ---------------------------------------------------------------------
  const bookingGate = await resolveBookingEmailGate(bookingContext, templateName);
  if (bookingGate.decision !== "send") {
    const withheld = bookingGate.decision === "withhold";
    const errorMessage = withheld
      ? 'Withheld: this booking has the "No emails" switch turned on'
      : 'Withheld: the booking\'s "No emails" switch could not be read, so the send failed closed';
    await row?.write(
      {
        // A deliberate withhold is terminal and must never be replayed, so
        // it gets its own status and its body is dropped. An unreadable
        // switch is a transient fault: FAILED lets the retry cron pick the
        // row up again, and that cron re-checks the switch before replaying.
        status: withheld ? "SKIPPED_NO_EMAILS" : "FAILED",
        ...(withheld ? { htmlBody: null, bookingRetryHtmlBody: null } : {}),
        errorMessage,
      },
      "a withheld booking email",
    );

    logger.warn(
      {
        to: emailLogRecipient,
        templateName,
        bookingId: bookingGate.bookingId,
        failClosed: !withheld,
      },
      withheld
        ? 'Withheld email for a booking with "No emails" turned on'
        : 'Withheld email: the booking\'s "No emails" switch could not be read',
    );

    if (!withheld) {
      // Fire-and-forget: the alert must never turn a withheld send into a
      // thrown error for the caller, and most callers do not await this at all.
      await alertAdminsOfFailClosedWithhold({
        bookingId: bookingGate.bookingId,
        templateName,
        recipient: emailLogRecipient,
      }).catch((alertErr) =>
        logger.error(
          { err: alertErr, bookingId: bookingGate.bookingId, templateName },
          "Failed to alert admins about a fail-closed withheld email",
        ),
      );
    }

    return {
      status: "withheld_for_booking",
      emailLogId,
      bookingId: bookingGate.bookingId,
      reason: withheld ? "booking_no_emails" : "booking_flag_unreadable",
    };
  }

  const activeSuppression = await getActiveEmailSuppression(
    normalizedRecipient,
  ).catch((err) => {
    logger.error(
      { err, to: emailLogRecipient, templateName },
      "Failed to check email suppression state",
    );
    return null;
  });

  if (activeSuppression) {
    await row?.write(
      {
        status: "BOUNCED",
        htmlBody: null,
        bookingRetryHtmlBody: null,
        errorMessage: suppressedEmailErrorMessage(activeSuppression.reason),
      },
      "a suppressed email",
    );

    logger.warn(
      {
        to: emailLogRecipient,
        templateName,
        emailSuppressionId: activeSuppression.id,
        reason: activeSuppression.reason,
      },
      "Skipped email to suppressed recipient",
    );
    return {
      status: "suppressed",
      emailLogId,
      emailSuppressionId: activeSuppression.id,
      reason: activeSuppression.reason,
    };
  }

  // Environment-safety boundary (#3035, ENV-SAFETY 2; epic #2986). LAST of the
  // four gates on purpose: the three above are facts about THIS message and
  // recipient and are true on any installation, so each stays recorded as itself
  // on a copy; this one is about the INSTALLATION and is the backstop underneath
  // them. It sits ABOVE the dev-mode short-circuit below, which is now a local
  // convenience and no longer the safety authority. Reasoning and the two
  // EmailLog shapes: `environment-gate.ts`.
  const environmentGate = await resolveEmailEnvironmentGate({
    emailLog: row,
    templateName,
    logRecipient: emailLogRecipient,
    // #3035: does this row hold a body the retry cron could replay? The same
    // value the EmailLog row was created with, so the two cannot disagree.
    bodyRetainedForReplay: persistHtmlBody,
  });
  if (environmentGate.decision !== "send") {
    return {
      status: "withheld_for_environment",
      emailLogId,
      reason: environmentGate.reason,
    };
  }

  if (deferDelivery && emailLogId) {
    return { status: "queued", emailLogId };
  }

  if (process.env.NODE_ENV === "development") {
    logger.info(
      { to: emailLogRecipient, subject: sanitizedSubject, templateName },
      "Email sent (dev mode)",
    );
    if (persistHtmlBody) {
      logger.debug({ html: prepared.html }, "Email HTML content");
    } else {
      logger.debug(
        { templateName },
        "Email HTML content redacted for sensitive template",
      );
    }
    // Mark as SENT in dev mode
    await row?.write({ status: "SENT", sentAt: new Date() }, "a dev-mode send");
    return {
      status: "sent",
      emailLogId,
      messageId: null,
    };
  }

  try {
    const { transporter, modeLabel, mailService } = await getEmailTransporter(
      environmentGate.clearance,
    );
    // #5298 (INV-INT-043): lost or unwritable, send nothing; the sweep owns it.
    if (row && !(await row.claimHandover(templateName))) return { status: "handover_lost", emailLogId: row.id };
    const serviceTag = tagOutgoingEmail(mailService); // #5520: how its reports name it
    const result = await transporter.sendMail({
      from,
      to,
      subject: sanitizedSubject,
      html: prepared.html,
      text: plainTextBody,
      attachments,
      ...serviceTag.mailOptions,
    });

    // Which transport carried it, at a level an operator sees when that matters
    // (#3035 review). Reasoning in `logDeliveredTransport`.
    logDeliveredTransport({
      templateName,
      to: emailLogRecipient,
      modeLabel,
    });

    // A write that misses is only logged: the email went out. #5469: both ids.
    await row?.write({ status: "SENT", sentAt: new Date(), ...serviceTag.sentIds(result) }, "a sent email");
    return {
      status: "sent",
      emailLogId,
      messageId: result.messageId || null,
    };
  } catch (err) {
    // A FAILED row the retry job replays if it keeps a body; not one the sweep already settled.
    await row?.write({ status: "FAILED", errorMessage: err instanceof Error ? err.message : String(err) }, "a failed send");
    if (!persistHtmlBody) {
      logger.warn(
        { templateName },
        "Sensitive email delivery failed and cannot be automatically retried because HTML retention is disabled",
      );
    }
    throw err;
  }
}

/**
 * N-08: Check notification preferences before sending a member email.
 * Only the two member emails with an opt-out ask here: the check-in reminder
 * and the chore roster. Both preferences default on, so a member with no
 * preference record is sent the email. The bulk categories (club notices,
 * newsletter) are decided by `bulk-audience.ts` (INV-PRIV-026), and admin
 * alerts bypass preferences entirely.
 */
type MemberEmailPreferenceCategory = "bookingReminder" | "choreRoster";

export async function shouldSendEmail(
  memberId: string,
  category: MemberEmailPreferenceCategory,
): Promise<boolean> {
  const pref = await prisma.notificationPreference.findUnique({
    where: { memberId },
  });

  // No preference record: both categories default to sending.
  if (!pref) return true;

  return Boolean(pref[category]);
}

/**
 * Resolve whether a chore-roster email should be sent to a specific booking
 * guest, honoring the "Chore Roster" notification preference.
 *
 * #1285 Option C (hybrid — owner decision). Chore rosters are delivered per
 * guest, and a dependent guest's mail is delivered to the primary member's
 * inbox (see `getEffectiveEmail`, which resolves delivery via
 * `inheritEmailFromId`). Preference resolution mirrors that delivery:
 *
 *   1. If the guest has their OWN `NotificationPreference` row, it wins — a
 *      full member with their own login controls their own chore-roster mail.
 *   2. If the guest has NO own row but inherits their email from a primary
 *      member (`inheritEmailFromId`), fall back to that primary's preference,
 *      since the roster lands in the primary's inbox.
 *   3. If neither has a row (or the guest is a non-member with no member id),
 *      default to SENDING — preserving the documented "no preference → send"
 *      contract for optional/operational mail.
 */
export async function shouldSendChoreRoster(
  memberId: string | null | undefined,
  inheritEmailFromId: string | null | undefined,
): Promise<boolean> {
  // Non-member guest: no member record, no preference to consult → send.
  if (!memberId) return true;

  // The guest's own preference row wins when it exists.
  const ownPref = await prisma.notificationPreference.findUnique({
    where: { memberId },
  });
  if (ownPref) return Boolean(ownPref.choreRoster);

  // No own row: an inherited-email dependent follows the primary whose inbox
  // actually receives the mail. `shouldSendEmail` returns the documented
  // "no preference → send" default when the primary has no row either.
  if (inheritEmailFromId) {
    return shouldSendEmail(inheritEmailFromId, "choreRoster");
  }

  // No own row and not inheriting from anyone: preserve "no preference → send".
  return true;
}
