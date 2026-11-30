import { getMailFeedbackSetup } from "@/lib/email/mail-feedback/setup";
import { EmailDeliverabilityClient } from "./email-deliverability-client";

// #5520: the page reads, server-side, whether the club's relay mail service
// has its bounce and complaint reports connected (metadata only, never the
// secret); the rest of the page loads the health payload in the browser.
export const dynamic = "force-dynamic";

export default async function EmailDeliverabilityPage() {
  return <EmailDeliverabilityClient feedback={await getMailFeedbackSetup()} />;
}
