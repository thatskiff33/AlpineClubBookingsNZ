import { createHash } from "node:crypto";

import type { DeliveryFeedbackEvent } from "@/lib/email/delivery-feedback";
import type { RelayMailService } from "@/lib/email/provider-message-id";
import type { WebhookVerification } from "./verify";

/** What an adapter reads from a webhook request: the body as received, its headers, and the time. */
export type WebhookRequestParts = { rawBody: string; headers: Headers; now: Date };

/** One report in a webhook request. */
export type FeedbackReport = {
  /** The service's own id for this report, which the processing lease dedups on (`INV-INT-039`). */
  eventId: string;
  /** The webhook log's word for it: the event's kind, or `ignored`. */
  logType: DeliveryFeedbackEvent["kind"] | "ignored";
  /** Null for a report the rule does not act on: a delivery, an open, a deferral the service will retry. */
  event: DeliveryFeedbackEvent | null;
  /**
   * For a service whose signature does not cover the report (Mailgun signs
   * only a timestamp and token), the signed value that may be used once: it
   * claims a lease of its own, so a captured signature cannot carry a
   * different report.
   */
  signatureId?: string;
};

/**
 * #5520: ONE RELAY SERVICE'S WEBHOOK. `verify` checks the request with the
 * stored secret before anything else is read; `reports` turns a verified body
 * into the neutral events `applyDeliveryFeedback` acts on, or null for a body
 * that is not a shape the service sends. Nothing service-specific reaches the
 * rule (`INV-INT-044`).
 */
export interface MailFeedbackAdapter {
  service: RelayMailService;
  verify(request: WebhookRequestParts, secret: string): WebhookVerification;
  reports(request: WebhookRequestParts): FeedbackReport[] | null;
}

/** Longest report id kept as given; a longer one is stored as its digest. */
const MAX_EVENT_ID_LENGTH = 200;

/** A report id fit for the lease row: the id, or its SHA-256 when it is too long. */
export function leaseEventId(id: string): string {
  return id.length <= MAX_EVENT_ID_LENGTH ? id : createHash("sha256").update(id).digest("hex");
}

/** The id a report carries, or, for a service whose report has none, the body's digest: a redelivery repeats the body. */
export function eventIdOrBodyDigest(id: string | null, rawBody: string): string {
  return leaseEventId(id ?? `body-sha256:${createHash("sha256").update(rawBody).digest("hex")}`);
}

/** A trimmed, non-empty string, or null. */
export function text(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** The non-empty strings among a value that may be one string or a list. */
export function texts(...values: unknown[]): string[] {
  return values
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .map(text)
    .filter((value): value is string => value !== null);
}

/** A JSON object, or null. */
export function parseJsonObject(rawBody: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(rawBody);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A nested object, or an empty one. */
export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** The labels a relay service gives, for operators to read on the suppression; they decide nothing. */
export function providerDetail(bounceType: string | null, bounceSubType: string | null = null) {
  return { bounceType, bounceSubType, complaintFeedbackType: null };
}

export function logTypeOf(event: DeliveryFeedbackEvent | null): FeedbackReport["logType"] {
  return event ? event.kind : "ignored";
}
