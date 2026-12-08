import { NextResponse } from "next/server";

import { applyRateLimit, rateLimiters } from "@/lib/rate-limit";
import {
  isWebhookBodyInvalidContentLengthError,
  isWebhookBodyTooLargeError,
  readBoundedWebhookText,
} from "@/lib/webhook-body";
import {
  passkeySignInRequestIsCrossSite,
  PASSKEY_SIGN_IN_FAILED,
  verifyPasskeySignIn,
} from "@/lib/passkey-sign-in";

const NO_STORE = { "Cache-Control": "no-store" };
const MAX_BODY_BYTES = 16 * 1024;

function refused() {
  return NextResponse.json(
    { error: PASSKEY_SIGN_IN_FAILED },
    { status: 400, headers: NO_STORE },
  );
}

/**
 * Check a discoverable passkey (#4614). A body over 16 KiB is refused before
 * it is parsed. The answer is a one-minute ticket, or a failure. This route
 * does not mint a session.
 */
export async function POST(request: Request) {
  if (passkeySignInRequestIsCrossSite(request)) return refused();

  const rateLimited = await applyRateLimit(rateLimiters.passkeySignInVerify, request);
  if (rateLimited) return rateLimited;

  let text: string;
  try {
    text = await readBoundedWebhookText(request, MAX_BODY_BYTES);
  } catch (error) {
    if (isWebhookBodyTooLargeError(error) || isWebhookBodyInvalidContentLengthError(error)) {
      return refused();
    }
    throw error;
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return refused();
  }
  if (typeof body !== "object" || body === null || !("response" in body)) {
    return refused();
  }

  const result = await verifyPasskeySignIn((body as { response: unknown }).response);
  if (!result.ok) {
    return NextResponse.json(result.body, { status: result.status, headers: NO_STORE });
  }
  return NextResponse.json({ ticket: result.ticket }, { headers: NO_STORE });
}
