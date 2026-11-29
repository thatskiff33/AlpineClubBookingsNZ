/**
 * #5469 (owner decision D2, 27 Nov 2026): WHICH ID DID THE MAIL SERVER GIVE
 * THIS EMAIL. A bounce or complaint report names the message by the id the
 * server assigned, not by the Message-ID header the app built (a server may
 * replace that header, as SES does), so both send paths store this id on the
 * email's row (`EmailLog.providerMessageId`) and the feedback rule
 * (`delivery-feedback.ts`) finds the email by it.
 *
 * One entry per mail service the app recognises. Adding a service is one entry
 * here (how its reply names the message, or how the app tags the message so its
 * reports name it) plus, for its reports, an adapter and a webhook that build a
 * `DeliveryFeedbackEvent` (`mail-feedback/`); the rule itself does not change.
 * A server the app does not recognise yields no id, and the send is unaffected.
 *
 * WHICH SERVICE: read from the delivery the club already configures, never
 * guessed from the reply or the host name: `USE_AWS_SES` selects `aws-ses`, and
 * an SMTP relay is a recognised service only when `EMAIL_RELAY_SERVICE` names it
 * (#5520, `resolveEmailDeliveryConfig`). So another server's reply that happens
 * to look like a known one is not stored as an id. A relay with no service
 * named, or one forwarding to SES, and a capture mailbox are not recognised.
 */
import { randomUUID } from "node:crypto";
import type { EmailDeliveryMode } from "@/lib/email-delivery";

/**
 * #5520: the mail services an SMTP relay can be declared to be, with
 * `EMAIL_RELAY_SERVICE`. Each has a bounce and complaint webhook
 * (`/api/webhooks/mail-feedback/<service>`).
 */
export const RELAY_MAIL_SERVICES = ["smtp2go", "mailgun", "postmark", "sendgrid", "resend"] as const;

export type RelayMailService = (typeof RELAY_MAIL_SERVICES)[number];

/** A mail service whose reports the app reads: SES, or a declared relay service. */
export type MailService = "aws-ses" | RelayMailService;

/** Narrow a configured or requested name to a relay service. */
export function isRelayMailService(value: unknown): value is RelayMailService {
  return typeof value === "string" && RELAY_MAIL_SERVICES.some((service) => service === value);
}

/** How each service is named wherever officers or operators read it, the delivery mode's label included (#5469: one label). */
export const MAIL_SERVICE_LABEL: Readonly<Record<MailService, string>> = {
  "aws-ses": "AWS SES",
  smtp2go: "SMTP2GO",
  mailgun: "Mailgun",
  postmark: "Postmark",
  sendgrid: "SendGrid",
  resend: "Resend",
};

/** Every delivery mode, so a new one fails to compile here until it is classified. */
const MAIL_SERVICE_FOR_DELIVERY_MODE: Readonly<
  Record<EmailDeliveryMode | "invalid", (relayService: RelayMailService | null) => MailService | null>
> = {
  "aws-ses": () => "aws-ses",
  "smtp-relay": (relayService) => relayService,
  "local-capture": () => null,
  invalid: () => null,
};

/**
 * Amazon SES over SMTP answers an accepted message with `250 Ok <MessageID>`
 * (AWS, "Amazon SES SMTP issues", SMTP response codes); its notifications name
 * the message in `mail.messageId` (AWS, "Amazon SNS notification contents for
 * Amazon SES", whose example is `000001378603177f-7a5433e7-8edb-42ae-af10-f0181f34d6ee-000000`).
 * Only that shape is stored: hex groups joined by hyphens, at most
 * `MAX_PROVIDER_MESSAGE_ID_LENGTH` characters, lower-cased as the
 * notifications write it. Anything else, from a broken or hostile endpoint,
 * stores nothing, so a reply can never make the row's write fail.
 */
const SES_ACCEPTED_REPLY = /^250 Ok ([0-9a-f]+(?:-[0-9a-f]+)+)$/i;

/**
 * #5520: SMTP2GO answers `250 OK id=1TTTHD-0001Su-V0` (SMTP2GO, "Testing SMTP
 * with Telnet"); its webhooks name the email in `email_id`. The id is
 * letter-case sensitive, so it is stored as given.
 */
const SMTP2GO_ACCEPTED_REPLY = /^250 OK id=([A-Za-z0-9]+(?:-[A-Za-z0-9]+)+)$/i;

/**
 * #5520: SendGrid answers `250 Ok: queued as Yo60h6C5ScGPeP5fUWU3K` (Twilio
 * SendGrid, "Getting started with the SMTP API"); its events carry the id as
 * the first part of `sg_message_id`. Stored as given (letter-case sensitive).
 */
const SENDGRID_ACCEPTED_REPLY = /^250 Ok: queued as ([A-Za-z0-9_-]+)$/i;

/** Longest id stored; SES's are about 60 characters. */
export const MAX_PROVIDER_MESSAGE_ID_LENGTH = 128;

/**
 * How each service's reply names the message. Mailgun (`250 Great success`),
 * Postmark and Resend document no id in their reply, so none is read: Mailgun
 * and Resend reports carry the Message-ID header the app sent, and Postmark's
 * carry the tag below.
 */
const READ_ID_FROM_REPLY: Readonly<Record<MailService, (reply: string) => string | null>> = {
  "aws-ses": (reply) => SES_ACCEPTED_REPLY.exec(reply)?.[1]?.toLowerCase() ?? null,
  smtp2go: (reply) => SMTP2GO_ACCEPTED_REPLY.exec(reply)?.[1] ?? null,
  sendgrid: (reply) => SENDGRID_ACCEPTED_REPLY.exec(reply)?.[1] ?? null,
  mailgun: () => null,
  postmark: () => null,
  resend: () => null,
};

/**
 * #5520: Postmark replaces the Message-ID header on SMTP sends and returns its
 * own id only from its web API, but passes any `X-PM-Metadata-<name>` header
 * back as `Metadata.<name>` in every webhook report (Postmark, "Send email with
 * SMTP", metadata support; names up to 20 characters, values up to 80). So the
 * app tags each Postmark send with an id of its own and stores that as the
 * row's server id; the Postmark adapter reads it back.
 */
export const POSTMARK_EMAIL_ID_METADATA = "club-email-id";

/**
 * The header that carries the app's own id for a service whose reply names no
 * message but whose reports return the header's value; null where the reply,
 * or the Message-ID header, already does.
 */
const TAG_HEADER: Readonly<Record<MailService, string | null>> = {
  "aws-ses": null,
  smtp2go: null,
  mailgun: null,
  postmark: `X-PM-Metadata-${POSTMARK_EMAIL_ID_METADATA}`,
  sendgrid: null,
  resend: null,
};

/** The recognised mail service behind a configured delivery, or null. */
export function mailServiceForDelivery(
  mode: EmailDeliveryMode | "invalid",
  relayService: RelayMailService | null,
): MailService | null {
  return MAIL_SERVICE_FOR_DELIVERY_MODE[mode](relayService);
}

/**
 * The id the mail server gave an accepted message, from the mail library's
 * send result (`response` is the server's final reply), or null for a server
 * the app does not recognise, a reply that names no id, or one too long to be
 * an id. Never throws.
 */
function providerMessageIdFromSendResult(
  mailService: MailService | null,
  result: { response?: unknown } | null | undefined,
): string | null {
  if (!mailService || typeof result?.response !== "string") return null;
  const reply = result.response.trim();
  const id = READ_ID_FROM_REPLY[mailService](reply);
  return id && id.length <= MAX_PROVIDER_MESSAGE_ID_LENGTH ? id : null;
}

/** The two ids a `SENT` row stores for an accepted message. */
export type SentEmailIds = { messageId: string | null; providerMessageId: string | null };

/**
 * What one send adds for the mail service, and the ids its `SENT` row then
 * stores, written by both send paths (`sendEmail` and the retry job) from one
 * definition: the Message-ID header the mail library generated, and the id the
 * service's reports name the message by (read from its reply, or the tag the
 * app added). Call once per send: a tag is fresh each time.
 */
export function tagOutgoingEmail(mailService: MailService | null): {
  /** Spread into the mail library's message options; empty for most services. */
  mailOptions: { headers?: Record<string, string> };
  sentIds: (result: { messageId?: unknown; response?: unknown }) => SentEmailIds;
} {
  const header = mailService ? TAG_HEADER[mailService] : null;
  const tag = header ? randomUUID() : null;
  return {
    mailOptions: header && tag ? { headers: { [header]: tag } } : {},
    sentIds: (result) => ({
      messageId: typeof result.messageId === "string" && result.messageId ? result.messageId : null,
      providerMessageId: tag ?? providerMessageIdFromSendResult(mailService, result),
    }),
  };
}
