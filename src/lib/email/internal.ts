/**
 * THE ONLY MODULE IN THIS REPOSITORY THAT MAY CREATE A MAIL TRANSPORT
 * (ENV-SAFETY 2, #3035; epic #2986). INV-CONFIG-004.
 *
 * There are two ways out of here and they are deliberately different shapes:
 *
 * - {@link getEmailTransporter} hands back a transport that can SEND, and takes a
 *   `DeliveryClearance` to do it. The token is mintable only inside
 *   `environment-delivery-policy.ts`, and only on one of its two allow branches —
 *   the club's live site, or a copy that has explicitly declared a local capture
 *   mailbox. So a sender cannot reach a provider without going through that
 *   policy, enforced by the type system rather than by a census over the senders
 *   that happen to exist today.
 * - {@link verifyEmailTransport} proves the provider is reachable and returns a
 *   LABEL. It grants no delivery at all: no `Transporter` escapes it, so the
 *   health check and the setup wizard's provider test cannot send a message even
 *   by accident, and neither of them needs a clearance. `transporter.verify()` is
 *   still a real connection with real credentials, so it is subject to the
 *   ambiguous-configuration rule below.
 *
 * Both previously lived in four places: this module, `cron-email-retry.ts` (which
 * bypassed `sendEmail` entirely and built its own transport), `health-check.ts`
 * and the provider-test route. `email-delivery-boundary-census.test.ts` asserts
 * `nodemailer.createTransport` now appears in this file alone.
 */
import nodemailer, {
  type SentMessageInfo,
  type Transporter,
} from "nodemailer";
import logger from "@/lib/logger";
import { EMAIL_TRANSPORT_TIMEOUT_OPTIONS } from "@/lib/email-transport-timeouts";
import {
  CAPTURE_TRANSPORT_MODE_LABEL,
  resolveEmailDeliveryConfig,
  type ImplicitSesDefault,
} from "@/lib/email-delivery";
import {
  requireDeliveryClearance,
  resolveDeliveryPolicy,
  type DeliveryClearance,
  type DeliveryGrounds,
} from "@/lib/environment-delivery-policy";
import { mailServiceForDelivery } from "./provider-message-id";

/**
 * What a provider hands back once it has accepted a message.
 *
 * Re-exported through this module rather than imported from `nodemailer` at the
 * call site, because this file is the one door to the mail library
 * (INV-CONFIG-004) and a type is no reason to open a second one.
 *
 * Named at all — rather than derived — because deriving it does not survive.
 * `cron-email-retry.ts` used to write
 * `Awaited<ReturnType<typeof transporter.sendMail>>`, which silently resolved to
 * `void` the moment nodemailer 10 landed: `sendMail` is overloaded, and v10
 * declares the callback form (which returns `void`) LAST, so `ReturnType` picks
 * that one. Under the old `@types/nodemailer` the promise form happened to come
 * last and the derivation happened to work. An overloaded signature is not a
 * stable thing to derive a type from, in either direction.
 */
export type { SentMessageInfo };

export type EmailAttachment = {
  filename: string;
  content: Buffer;
  contentType?: string;
};

let cachedTransporter: Transporter | null = null;
let cachedTransportSignature: string | null = null;

/**
 * The rule, written as a rule rather than as its conclusion.
 *
 * Only the club's live site keeps the legacy "no provider flag set means live AWS
 * SES" fallback. Writing `"permitted"` as a constant on the send path would be
 * correct for the production branch and would silently stop being the rule the
 * moment somebody widened who may hold a clearance — which #3035 then did, by
 * letting a declared capture installation send. So the grounds are threaded
 * through and the decision is spelled out once, here, for every caller.
 */
function implicitSesDefaultFor(
  grounds: DeliveryGrounds | "unconfirmed",
): ImplicitSesDefault {
  return grounds === "production" ? "permitted" : "refused";
}

export async function getEmailTransporter(clearance: DeliveryClearance) {
  const grounds = await requireDeliveryClearance(clearance);
  const config = resolveEmailDeliveryConfig(implicitSesDefaultFor(grounds));
  if (!config.ok || !config.transportOptions) {
    throw new Error(
      `Email delivery is not configured: ${config.issues.join("; ")}`,
    );
  }

  const options = config.transportOptions;
  // Every timeout is part of the key, listed from the one definition, so a
  // changed setting builds a new transport (#5407).
  const signature = [
    config.mode,
    options.host,
    options.port,
    options.auth.user,
    ...EMAIL_TRANSPORT_TIMEOUT_OPTIONS.map((option) => options[option]),
  ].join(":");
  if (!cachedTransporter || cachedTransportSignature !== signature) {
    cachedTransporter = nodemailer.createTransport(config.transportOptions);
    cachedTransportSignature = signature;
  }

  // #5469: which recognised mail service carries the send, so the sender can
  // read the id the server gives the message (`provider-message-id.ts`).
  return {
    transporter: cachedTransporter,
    modeLabel: config.modeLabel,
    mailService: mailServiceForDelivery(config.mode, config.relayService ?? null),
  };
}

/**
 * Prove the configured mail provider is reachable, and return its label.
 *
 * Deliberately builds a THROWAWAY transport rather than touching the delivery
 * cache above: a diagnostic must not be able to install the connection a later
 * send reuses, and it may legitimately run under a configuration the send path
 * would refuse.
 *
 * Throws on an unusable configuration and on a failed verify, so a caller
 * reports one error shape for both. Both callers already wrap it in their own
 * timeout and error handling.
 *
 * A STATED LIMIT, because #3035's acceptance criterion reads absolutely
 * ("confirmed NON_PRODUCTION produces no live provider attempt") and this one
 * path is narrower than that (#3035 review). What is refused here is the
 * AMBIGUOUS fallback — no flag set, so the parser would have chosen live AWS SES
 * for an installation nobody configured. An installation that has EXPLICITLY
 * declared `USE_AWS_SES=true` or `USE_SMTP_RELAY=true` still verifies, on a copy
 * as much as on the live site, so the health check and the setup wizard's
 * provider test do open a real authenticated connection there. No message is
 * ever sent — no `Transporter` escapes this function, which is the other half of
 * the design — and every SEND is still suppressed by the delivery boundary.
 *
 * THAT IS DELIBERATE RATHER THAN AN OVERSIGHT, and the alternative is worse: a
 * staging copy configuring its own relay needs to be able to test it, and an
 * SMTP relay is classified `live-provider` however it is configured. Refusing
 * every verification on a copy would take away the one diagnostic an operator
 * setting one up actually needs. The hazard that remains is a copy handed the
 * CLUB's real SES credentials — which `AGENTS.md` already forbids, for the larger
 * reason that such a copy could then send.
 */
export async function verifyEmailTransport(): Promise<{ modeLabel: string }> {
  /*
    The VERIFY path asks the same policy, but for a different reason: it needs to
    know whether the legacy implicit-SES fallback is allowed, not whether this
    installation may send. So it keys on the policy's own answer rather than on the
    role, which keeps the capture case correct — a declared capture installation
    is an allow, and its explicitly-flagged transport was never subject to the
    fallback rule anyway.
  */
  const decision = await resolveDeliveryPolicy();
  const config = resolveEmailDeliveryConfig(
    implicitSesDefaultFor(
      decision.kind === "allow" ? decision.grounds : "unconfirmed",
    ),
  );
  if (!config.ok || !config.transportOptions) {
    throw new Error(
      `Email delivery config invalid: ${config.issues.join("; ")}`,
    );
  }
  const transporter = nodemailer.createTransport(config.transportOptions);
  await transporter.verify();
  return { modeLabel: config.modeLabel };
}

/**
 * Say which transport carried a delivered message, at a level an operator
 * actually sees when that matters (#3035 review).
 *
 * IT USED TO BE ONE `logger.debug` in `sendEmail`, and the claim beside it — that
 * the mode is "named where an operator reads it" — was false in the shipped
 * configuration: the staging stack runs `LOG_LEVEL: info`, so nobody ever saw
 * the line. That matters because a capture send is otherwise indistinguishable
 * from a real one — a plain `SENT` row with no transport marker on it — and
 * "sent" on a copy must never be read as "sent to a member".
 *
 * So the CAPTURE case is `info` and everything else stays `debug`. The live site
 * keeps its silence deliberately: an info line per message is thousands a day on
 * a real club, which is how a log stops being read at all. A copy sends little,
 * so the raised line is bounded there.
 *
 * The sentence also avoided every word the now-removed
 * `measurement/current-main-refresh/bin/analyse-log-noise.mjs` classified as a
 * warning or an error, so MC-09 could not count it however often the harness
 * recreated the app. That analyser is gone with the rest of the harness
 * (#3382), but the word choice is worth keeping anyway — "held back" is the
 * more accurate description of what a copy does to outbound mail.
 *
 * Lives HERE rather than in `sendEmail` because this module owns transports, and
 * because `email/core.ts` sits four lines under its size budget.
 */
export function logDeliveredTransport(params: {
  templateName: string;
  to: string;
  modeLabel: string;
}): void {
  const context = {
    templateName: params.templateName,
    to: params.to,
    mode: params.modeLabel,
  };
  if (params.modeLabel === CAPTURE_TRANSPORT_MODE_LABEL) {
    logger.info(
      context,
      "Email transmitted into the local capture mailbox, so it reached nobody outside it",
    );
    return;
  }
  logger.debug(context, "Email delivered");
}

// Token-bearing emails should never persist their rendered HTML in logs or retry
// tables because that would retain live reset/verification links at rest.
export const SENSITIVE_EMAIL_LOG_TEMPLATES: ReadonlySet<string> = new Set([
  "password-reset",
  "admin-password-reset",
  "member-setup-invite",
  // #2034: the rendered HTML embeds a single-use /login/magic?token=<token>
  // sign-in link, so it must never persist at rest in EmailLog or the retry
  // table.
  "magic-link-login",
  "email-verification",
  "email-change-verification",
  "two-factor-code",
  "age-up-invitation",
  "nomination-request",
  "partner-invite",
  "membership-application-approved",
  "membership-cancellation-confirmation",
  "hut-leader-assignment",
  "booking-confirmed",
  "pre-arrival-reminder",
  "booking-request-verification",
  "booking-request-approved",
  "booking-review-approved-payment-link",
  "split-guest-payment-link",
  "booking-request-quote",
  "school-attendee-confirmation",
  "group-booking-join-verification",
  "chore-roster",
]);

// Failure-alert emails should also skip HTML retention so a broken admin
// mailbox or SMTP path cannot recurse into retrying the retry-failure alert.
export const NON_RETRYABLE_EMAIL_LOG_TEMPLATES: ReadonlySet<string> = new Set([
  ...SENSITIVE_EMAIL_LOG_TEMPLATES,
  // The hosting incident/outbox is the retry authority for this message. Keeping
  // a second EmailLog retry authority could replay a successful incident send.
  "hosting-coverage-lost",
  // The officer is told at once and contacts the member, so a later replay could ask for money already paid.
  "booking-review-approved",
  "admin-email-failure",
  "admin-email-withheld",
  "admin-email-interrupted",
]);

/**
 * Unmuteable admin alerts whose OWNER sends them again when no recipient
 * received them (#4669): the settlement marker (#4446), and Stripe's redelivery
 * for the two Stripe payment alerts (#4647, `INV-INT-032`, `INV-INT-033`) and
 * the Stripe dispute alert (#4911, `INV-PAY-154`).
 *
 * They always keep their bodies (`shouldPersistEmailHtml` reads this set first),
 * so the email retry cron replays the one copy a recipient lost while another
 * got it - the owner sees "sent" and never retries that case. When nobody got
 * it, `sendUnmuteableAdminAlert` releases that attempt's bodies before it
 * returns (`caller-retried-alert.ts`), so the owner's retry is the only one.
 * Retention and release both read this one set, so they cannot drift apart.
 *
 * Never add a template from the two sets above: a token-bearing body would be
 * kept at rest, and a non-retryable one would gain a second retry owner.
 * `email-sensitive-log.test.ts` holds the sets disjoint.
 */
export const CALLER_RETRIED_ALERT_TEMPLATES: ReadonlySet<string> = new Set([
  "admin-bank-transfer-settlement-figure",
  "admin-late-cash-after-cancel",
  "admin-bank-refund-held",
  "admin-unrecognised-stripe-payment",
  "admin-unmatched-app-stripe-payment",
  "admin-stripe-dispute",
]);

export function isCallerRetriedAlertTemplate(templateName: string): boolean {
  return CALLER_RETRIED_ALERT_TEMPLATES.has(templateName);
}

/**
 * #5298 review: the admin alerts sent through the once-ever takeover sequence
 * (`sendAdminAlertOnceEverWithTakeover`, directly or through
 * `alertOfficersOncePastCutoff`). Such a caller settles only on its own sent
 * marker, which a crashed sender never wrote, so its next run takes the held
 * claim over and sends a fresh alert. `admin-alert-once-census.test.ts` holds
 * this set to every takeover caller, so a new one cannot be missed.
 */
export const TAKEOVER_RETRIED_ALERT_TEMPLATES: ReadonlySet<string> = new Set([
  "admin-unrecognised-stripe-payment",
  "admin-unmatched-app-stripe-payment",
  "admin-stripe-dispute",
  "admin-superseded-payment-refund",
  "admin-booking-confirmation-unsent",
  "admin-booking-notice-unsent",
  "admin-waitlist-notice-unsent",
]);

/**
 * #5298 (`INV-INT-043`): an admin alert whose OWNER sends it again when no
 * recipient received it - a caller-retried alert (#4669) or a takeover alert
 * (above). A copy of one that never reached the mail server is released to
 * that owner by the stranded-email sweep, never re-sent by the retry job, and
 * a lost hand-over is not reported to the owner as queued, so the owner's
 * retry is the only one.
 */
export function isOwnerRetriedAlertTemplate(templateName: string): boolean {
  return isCallerRetriedAlertTemplate(templateName) || TAKEOVER_RETRIED_ALERT_TEMPLATES.has(templateName);
}

/**
 * Whether `sendEmail` keeps this template's rendered body for the email retry
 * cron. A caller-retried alert always does: without one, a copy one recipient
 * lost could never be replayed, and an environment fault would write its row
 * straight to the retry ceiling and the review queue (#4669).
 */
export function shouldPersistEmailHtml(templateName: string): boolean {
  if (isCallerRetriedAlertTemplate(templateName)) return true;
  return !NON_RETRYABLE_EMAIL_LOG_TEMPLATES.has(templateName);
}
