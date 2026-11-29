import { NextRequest, NextResponse } from "next/server";

import { isRelayMailService } from "@/lib/email/provider-message-id";
import { handleMailFeedbackWebhook } from "@/lib/email/mail-feedback/webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * #5520: bounce and complaint reports from a relay mail service (SMTP2GO,
 * Mailgun, Postmark, SendGrid or Resend). No session by design: each request
 * is rate limited, then authenticated with the service's stored secret before
 * anything in it is read (`handleMailFeedbackWebhook`).
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ service: string }> }) {
  const { service } = await params;
  if (!isRelayMailService(service)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  return handleMailFeedbackWebhook(service, request);
}
