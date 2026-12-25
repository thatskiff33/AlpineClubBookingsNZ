import { NextResponse } from "next/server";

import logger from "@/lib/logger";
import {
  MISSING_NIGHTLY_RATE_MESSAGE,
  MissingNightlyRateError,
  missingNightlyRateOfficerMessage,
} from "@/lib/policies/missing-nightly-rate";

/**
 * The 400 for `error` when a guest-night has no rate, otherwise `null` so the
 * caller's own handling runs unchanged. Use it only where the throw left nothing
 * saved: a 400 tells the reader the write did not happen. The error's own message
 * names an internal rate-type id, so it stays in the log (#1888). `forOfficer` is
 * true when the reader can set the rate themselves.
 */
export function missingNightlyRateResponse(
  error: unknown,
  logMessage: string,
  { forOfficer }: { readonly forOfficer: boolean },
): NextResponse | null {
  if (!(error instanceof MissingNightlyRateError)) return null;
  logger.warn({ err: error }, logMessage);
  return NextResponse.json(
    { error: forOfficer ? missingNightlyRateOfficerMessage() : MISSING_NIGHTLY_RATE_MESSAGE },
    { status: 400 },
  );
}
