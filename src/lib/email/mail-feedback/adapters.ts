import type { RelayMailService } from "@/lib/email/provider-message-id";
import { mailgunAdapter } from "./mailgun";
import { postmarkAdapter } from "./postmark";
import { resendAdapter } from "./resend";
import { sendgridAdapter } from "./sendgrid";
import { smtp2goAdapter } from "./smtp2go";
import type { MailFeedbackAdapter } from "./types";

/** #5520: every relay service's webhook adapter, so a new service fails to compile until it has one. */
export const MAIL_FEEDBACK_ADAPTERS: Readonly<Record<RelayMailService, MailFeedbackAdapter>> = {
  smtp2go: smtp2goAdapter,
  mailgun: mailgunAdapter,
  postmark: postmarkAdapter,
  sendgrid: sendgridAdapter,
  resend: resendAdapter,
};
