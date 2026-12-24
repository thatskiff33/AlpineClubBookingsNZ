import { NextResponse, type NextRequest } from "next/server";
import { isActionTokenFormat } from "@/lib/action-tokens";
import { parseJsonRequestBody } from "@/lib/api-json";
import { getAppBaseUrl } from "@/lib/app-url";
import { buildTokenLink } from "@/lib/email-token-links";

/**
 * The two emailed account links and where each one shows a refusal. Shared by
 * `/api/auth/verify-email` and `/api/auth/confirm-email-change`, which differ
 * only in what the token does.
 */
const REFUSED_AT = {
  "verify-email": "/login?verifyError=",
  "confirm-email-change": "/profile?emailChangeError=",
} as const;

type AccountEmailLink = keyof typeof REFUSED_AT;

type Refusal = "missing" | "invalid" | "expired" | "taken";

const refusedAt = (link: AccountEmailLink, reason: Refusal) => `${REFUSED_AT[link]}${reason}`;

/** The POST answer when the token was not accepted: where the reason is shown. */
export function refuseEmailLink(link: AccountEmailLink, reason: Refusal) {
  return NextResponse.json({ redirectTo: refusedAt(link, reason) }, { status: 400 });
}

/**
 * The POST answer when the site failed. It names no page, because it says
 * nothing about the link: the button stays (`INV-AUTH-017`).
 */
export function emailLinkFault() {
  return NextResponse.json({ error: "Internal server error" }, { status: 500 });
}

function readToken(value: unknown): { token: string } | { refused: "missing" | "invalid" } {
  if (!value) return { refused: "missing" };
  const token = typeof value === "string" ? value.trim() : "";
  return isActionTokenFormat(token) ? { token } : { refused: "invalid" };
}

/**
 * The GET answer. Pages loaded before the button existed still navigate to the
 * endpoint, so this hands the link to its page: it reads no token row and
 * spends nothing (`INV-AUTH-017`).
 */
export function redirectToEmailLinkPage(request: NextRequest, link: AccountEmailLink) {
  const read = readToken(request.nextUrl.searchParams.get("token"));
  return NextResponse.redirect(
    "token" in read
      ? buildTokenLink(link, read.token)
      : new URL(refusedAt(link, read.refused), getAppBaseUrl()),
  );
}

/** The token the page's button POSTed, or the refusal to answer with. */
export async function readPressedEmailLinkToken(
  request: NextRequest,
  link: AccountEmailLink,
): Promise<{ token: string } | { response: NextResponse }> {
  const json = await parseJsonRequestBody(request);
  if (!json.ok) return { response: json.response };

  const read = readToken((json.body as { token?: unknown } | null)?.token);
  if ("token" in read) return read;
  return { response: refuseEmailLink(link, read.refused) };
}
