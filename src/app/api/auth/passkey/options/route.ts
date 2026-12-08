import { NextResponse } from "next/server";

import { applyRateLimit, rateLimiters } from "@/lib/rate-limit";
import {
  createPasskeySignInOptions,
  passkeyOptionsRequestIsCrossSite,
  PASSKEY_SIGN_IN_FAILED,
} from "@/lib/passkey-sign-in";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Discoverable passkey sign-in options (#4614). No session and no member
 * read: the challenge is stored with a null member. Does not mint a session.
 */
export async function POST(request: Request) {
  try {
    if (passkeyOptionsRequestIsCrossSite(request)) {
      return NextResponse.json(
        { error: PASSKEY_SIGN_IN_FAILED },
        { status: 400, headers: NO_STORE },
      );
    }
  } catch {
    return NextResponse.json(
      { error: PASSKEY_SIGN_IN_FAILED },
      { status: 400, headers: NO_STORE },
    );
  }

  const rateLimited = await applyRateLimit(rateLimiters.passkeySignInOptions, request);
  if (rateLimited) return rateLimited;

  try {
    const options = await createPasskeySignInOptions();
    return NextResponse.json(options, { headers: NO_STORE });
  } catch {
    return NextResponse.json(
      { error: PASSKEY_SIGN_IN_FAILED },
      { status: 400, headers: NO_STORE },
    );
  }
}
