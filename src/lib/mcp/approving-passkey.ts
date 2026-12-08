import "server-only";

import { headers } from "next/headers";
import { getToken } from "next-auth/jwt";

import { getAppBaseUrl } from "@/lib/app-url";
import { getAuthSecret } from "@/lib/runtime-config";

/**
 * The credential row of the browser sign-in approving an AI app connection.
 * It lives on the JWT only, never on the client session, so the approval
 * screen and its route read the cookie here. Null for every other sign-in.
 */
export async function readApprovingPasskeyCredentialId(): Promise<string | null> {
  try {
    const cookie = (await headers()).get("cookie");
    if (!cookie) return null;
    const secure = getAppBaseUrl().startsWith("https:");
    const cookieName = `${secure ? "__Secure-" : ""}authjs.session-token`;
    const token = await getToken({
      req: { headers: new Headers({ cookie }) },
      secret: getAuthSecret(),
      cookieName,
      salt: cookieName,
    });
    return typeof token?.passkeyCredentialId === "string" && token.passkeyCredentialId.length > 0
      ? token.passkeyCredentialId
      : null;
  } catch {
    return null;
  }
}
