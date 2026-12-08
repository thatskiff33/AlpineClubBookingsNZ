import "server-only";

import { headers } from "next/headers";

import { getAppBaseUrl } from "@/lib/app-url";
import { requireAuthSecret } from "@/lib/runtime-config";
import { readSessionCookie } from "@/lib/session-cookie";

/**
 * The approving sign-in's passkey, read from the JWT cookie: it lives on the
 * JWT only, never on the client session. `credentialId` is null for every
 * sign-in that was not a passkey. "unreadable" means the cookie that `auth()`
 * just accepted did not decode here; the approval must then be refused, not
 * stored without the passkey, or removing that passkey would not end the
 * connection.
 */
export type ApprovingPasskey =
  | { readonly kind: "read"; readonly credentialId: string | null }
  | { readonly kind: "unreadable" };

/** Shown when the approving sign-in's cookie cannot be read. */
export const APPROVING_SIGN_IN_UNREADABLE_MESSAGE =
  "We couldn't confirm your sign-in. Reload the page and try again.";

export async function readApprovingPasskey(): Promise<ApprovingPasskey> {
  let read;
  try {
    read = await readSessionCookie((await headers()).get("cookie"), {
      secret: requireAuthSecret(),
      requestUrl: new URL(getAppBaseUrl()),
    });
  } catch {
    return { kind: "unreadable" };
  }
  if (read.status !== "decoded") return { kind: "unreadable" };
  const id = read.claims.passkeyCredentialId;
  return { kind: "read", credentialId: typeof id === "string" && id.length > 0 ? id : null };
}
