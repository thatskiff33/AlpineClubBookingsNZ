import { NextResponse } from "next/server";

import logger from "@/lib/logger";
import {
  MISSING_NIGHTLY_RATE_MESSAGE,
  MissingNightlyRateError,
  missingNightlyRateOfficerMessage,
} from "@/lib/policies/missing-nightly-rate";

export interface MissingNightlyRateResponseOptions {
  /** True when the reader is an officer, who can set the rate themselves. */
  readonly forOfficer: boolean;
  /** Extra fields for the log line, such as the request id. */
  readonly context?: Readonly<Record<string, unknown>>;
  /** Extra fields for the response body, such as the status still in force. */
  readonly body?: Readonly<Record<string, unknown>>;
}

/**
 * The 400 for `error` when a guest-night has no rate, otherwise `null` so the
 * caller's own handling runs unchanged. Use it only where the throw left nothing
 * saved: a 400 tells the reader the write did not happen. The error's own message
 * names an internal rate-type id, so it stays in the log (#1888).
 */
export function missingNightlyRateResponse(
  error: unknown,
  logMessage: string,
  { forOfficer, context, body }: MissingNightlyRateResponseOptions,
): NextResponse | null {
  if (!(error instanceof MissingNightlyRateError)) return null;
  logger.warn({ err: error, ...context }, logMessage);
  return NextResponse.json(
    { ...body, error: forOfficer ? missingNightlyRateOfficerMessage() : MISSING_NIGHTLY_RATE_MESSAGE },
    { status: 400 },
  );
}
