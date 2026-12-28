/**
 * `member-booking-reply.ts` for a booking route that also answers an AI app
 * connection: the same functions, and `connectionJson` under the same rule. Kept
 * apart because the projection loads the connection and its database reads.
 */
import type { NextResponse as BaseNextResponse } from "next/server";

import type { ConnectionShape } from "@/lib/connection-projection";
import { connectionJson as baseConnectionJson } from "@/lib/mcp-connection-request";
import type { MemberReplyBody } from "@/lib/member-booking-reply";

export { NextRequest, NextResponse } from "@/lib/member-booking-reply";

/** `connectionJson`, whose browser answer is `body` unchanged. */
export function connectionJson<Body>(
  request: Request,
  body: Body & MemberReplyBody<Body>,
  shape: ConnectionShape,
  init?: ResponseInit,
): BaseNextResponse {
  return baseConnectionJson(request, body, shape, init);
}
