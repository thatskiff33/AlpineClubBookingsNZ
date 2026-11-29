import { NextResponse } from "next/server";

import { applyDeliveryFeedback } from "@/lib/email/delivery-feedback";
import { MAIL_SERVICE_LABEL, type RelayMailService } from "@/lib/email/provider-message-id";
import logger from "@/lib/logger";
import { reportWebhookError } from "@/lib/observability-bridge";
import { applyRateLimit, rateLimiters } from "@/lib/rate-limit";
import {
  isWebhookBodyInvalidContentLengthError,
  isWebhookBodyTooLargeError,
  readBoundedWebhookText,
} from "@/lib/webhook-body";
import {
  claimWebhookEventLease,
  completeWebhookEventLease,
  releaseWebhookEventLease,
} from "@/lib/webhook-claim-lease";
import { recordWebhookLog } from "@/lib/webhook-log";
import { MAIL_FEEDBACK_ADAPTERS } from "./adapters";
import { getMailFeedbackSecret } from "./credentials";
import type { FeedbackReport } from "./types";

/** SendGrid batches events; the others send one. */
const MAIL_FEEDBACK_MAX_BODY_BYTES = 1024 * 1024;

/**
 * #5520: ONE RELAY SERVICE'S BOUNCE AND COMPLAINT WEBHOOK, in this order:
 *
 * 1. Rate limited by sending address (`rateLimiters.mailFeedbackWebhook`).
 * 2. Refused (401) when the service is not connected: no secret is stored, so
 *    a club that does not use it sees no change.
 * 3. A bounded body, then the service's authenticity check against the stored
 *    secret (401 on failure, nothing read or written beyond the webhook log).
 * 4. Each report claims the shared processing lease on the service's own
 *    report id (`INV-INT-039`): a completed one is a duplicate and changes
 *    nothing; one another attempt holds answers 503 so the service retries.
 * 5. The report's neutral event goes to `applyDeliveryFeedback`, the one rule
 *    (`INV-INT-044`); a failure releases the lease and answers 500 so the
 *    service redelivers.
 *
 * Every service retries a non-2xx answer, so no report is lost to a refusal
 * that clears (a limit, a lease held by another attempt).
 */
export async function handleMailFeedbackWebhook(service: RelayMailService, request: Request): Promise<Response> {
  const limited = await applyRateLimit(rateLimiters.mailFeedbackWebhook, request);
  if (limited) return limited;

  const source = `mail-feedback-${service}` as const;
  const label = MAIL_SERVICE_LABEL[service];
  const startedAt = Date.now();
  const log = (eventType: string, eventId: string, status: "success" | "failure", error?: string) =>
    recordWebhookLog({ source, eventType, eventId, status, durationMs: Date.now() - startedAt, error });

  const secret = await getMailFeedbackSecret(service);
  if (!secret) {
    await log("unknown", "unknown", "failure", "Not connected: no webhook secret is stored");
    return NextResponse.json({ error: `${label} bounce reports are not connected` }, { status: 401 });
  }

  let rawBody: string;
  try {
    rawBody = await readBoundedWebhookText(request, MAIL_FEEDBACK_MAX_BODY_BYTES);
  } catch (error) {
    if (isWebhookBodyTooLargeError(error)) {
      await log("unknown", "unknown", "failure", "Payload too large");
      return NextResponse.json({ error: "Webhook payload too large" }, { status: 413 });
    }
    if (isWebhookBodyInvalidContentLengthError(error)) {
      await log("unknown", "unknown", "failure", "Invalid content-length header");
      return NextResponse.json({ error: "Invalid content-length header" }, { status: 400 });
    }
    throw error;
  }

  const adapter = MAIL_FEEDBACK_ADAPTERS[service];
  const parts = { rawBody, headers: request.headers, now: new Date(startedAt) };
  const verification = adapter.verify(parts, secret);
  if (!verification.ok) {
    await log("unknown", "unknown", "failure", verification.error);
    return NextResponse.json({ error: "Webhook authentication failed" }, { status: 401 });
  }

  const reports = adapter.reports(parts);
  if (!reports) {
    await log("unknown", "unknown", "failure", "Unrecognised report");
    return NextResponse.json({ error: "Unrecognised report" }, { status: 400 });
  }

  let processed = 0;
  let duplicates = 0;
  for (const report of reports) {
    const outcome = await processReport(service, report, startedAt, log);
    if (outcome === "in_progress") {
      return NextResponse.json({ error: "Webhook processing already in progress" }, { status: 503 });
    }
    if (outcome === "failed") {
      return NextResponse.json({ error: `Failed to process ${label} webhook` }, { status: 500 });
    }
    if (outcome === "duplicate") duplicates++;
    else processed++;
  }
  return NextResponse.json({ received: true, processed, duplicates });
}

type LogWebhook = (eventType: string, eventId: string, status: "success" | "failure", error?: string) => Promise<void>;

/** Claim one lease; the token to complete or release it with, or the outcome that ends the report. */
async function claim(
  source: `mail-feedback-${RelayMailService}`,
  eventId: string,
  eventType: string,
  startedAt: number,
): Promise<{ leaseToken: Date } | "duplicate" | "in_progress"> {
  const result = await claimWebhookEventLease({ source, eventId, eventType, now: new Date(startedAt) });
  if (result.outcome === "claimed") return { leaseToken: result.leaseToken };
  return result.outcome === "duplicate_completed" ? "duplicate" : "in_progress";
}

async function processReport(
  service: RelayMailService,
  report: FeedbackReport,
  startedAt: number,
  log: LogWebhook,
): Promise<"processed" | "duplicate" | "in_progress" | "failed"> {
  const source = `mail-feedback-${service}` as const;
  const eventType = `${service}.${report.logType}`;
  const { eventId } = report;
  // Leases this attempt holds: the signed value's (Mailgun's token), then the report's.
  const held: Array<{ eventId: string; leaseToken: Date }> = [];
  try {
    for (const id of report.signatureId ? [report.signatureId, eventId] : [eventId]) {
      const claimed = await claim(source, id, eventType, startedAt);
      if (claimed === "in_progress") {
        await log(eventType, eventId, "failure", "Concurrent delivery already in progress (lease held); forcing a retry");
        await releaseHeld(source, held, service);
        return "in_progress";
      }
      if (claimed === "duplicate") {
        // A used signature with another report is a replay; either way nothing
        // changes. A fresh signature on a done report is spent, not given back,
        // so it cannot later carry a different report.
        for (const lease of held) await completeWebhookEventLease({ source, ...lease });
        return "duplicate";
      }
      held.push({ eventId: id, leaseToken: claimed.leaseToken });
    }
    if (report.event) await applyDeliveryFeedback(report.event);
    for (const lease of held) await completeWebhookEventLease({ source, ...lease });
    await log(eventType, eventId, "success");
    return "processed";
  } catch (err) {
    await releaseHeld(source, held, service);
    reportWebhookError({
      tag: source,
      err,
      message: `Error processing ${MAIL_SERVICE_LABEL[service]} webhook`,
      context: { eventId, eventType },
    });
    await log(eventType, eventId, "failure", err instanceof Error ? err.message : String(err));
    return "failed";
  }
}

/** Give back the leases an attempt holds, so a redelivery can take them; a failure is only logged. */
async function releaseHeld(
  source: `mail-feedback-${RelayMailService}`,
  held: ReadonlyArray<{ eventId: string; leaseToken: Date }>,
  service: RelayMailService,
): Promise<void> {
  for (const lease of held) {
    await releaseWebhookEventLease({ source, ...lease }).catch((cleanupError) => {
      logger.error({ err: cleanupError, eventId: lease.eventId, mailService: service }, "Failed to release a mail-service webhook claim after a handler failure");
    });
  }
}
