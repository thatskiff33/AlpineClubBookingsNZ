import "server-only";

import {
  StaleCredentialWriteError,
  type CredentialActor,
  type CredentialRequestContext,
} from "@/lib/integration-credential-actor";
import type { IntegrationCredentialNamespace } from "@/lib/integration-credential-namespaces";
import {
  deleteIntegrationCredentialInTransaction,
  setIntegrationCredentialInTransaction,
  withCredentialTransaction,
} from "@/lib/integration-credentials";
import type { MailboxOAuthApp } from "./mailbox-oauth";

/**
 * THE PENDING SIGN-IN OF A GOOGLE OR MICROSOFT MAILBOX, whatever the site then
 * does with it (#5694), defined only here: reading it back, marking it as
 * exchanging its code, and removing one that ended. It is one encrypted
 * credential, stored when an administrator is sent to the provider and claimed
 * when they come back (`mailbox-oauth.ts` makes the calls). The caller names
 * the credential and checks who the sign-in belongs to before changing it. The
 * bounce mailbox is the caller today (`bounce-mailbox-sign-in.ts`,
 * `INV-INT-052`).
 */

type AdminActor = Extract<CredentialActor, { kind: "admin" }>;

/** The one encrypted credential a mailbox keeps its pending sign-in under. */
export type PendingSignInSlot = { provider: IntegrationCredentialNamespace; key: string };

/** What every pending sign-in holds; a mailbox adds its own fields. */
export type PendingMailboxSignIn = MailboxOAuthApp & {
  clientSecret: string;
  state: string;
  codeVerifier: string;
  memberId: string;
  expiresAt: string;
  /** Set by the callback just before it exchanges the code: a second callback for it then stops. */
  exchanging?: true;
};

/**
 * A stored pending sign-in, or null when it is not one. `hasOwnFields` checks
 * what only the caller knows: the providers its mailbox offers, and the fields
 * it added.
 */
export function parsePending<T extends PendingMailboxSignIn>(
  value: string,
  hasOwnFields: (parsed: Partial<T>) => boolean,
): T | null {
  try {
    const parsed = JSON.parse(value) as Partial<T> | null;
    if (
      !parsed ||
      !hasOwnFields(parsed) ||
      typeof parsed.clientId !== "string" ||
      (parsed.tenant !== null && typeof parsed.tenant !== "string") ||
      typeof parsed.clientSecret !== "string" ||
      typeof parsed.state !== "string" ||
      typeof parsed.codeVerifier !== "string" ||
      typeof parsed.memberId !== "string" ||
      typeof parsed.expiresAt !== "string" ||
      (parsed.exchanging !== undefined && parsed.exchanging !== true)
    ) {
      return null;
    }
    return parsed as T;
  } catch {
    return null;
  }
}

/**
 * Remove a pending sign-in that ended without connecting (#5518 review): it
 * holds the club's client secret, and the screen has no other way to remove
 * it. Claimed on the version read: a newer start, or another callback's mark,
 * stands, and then this removes nothing.
 */
export async function removeEndedSignIn(
  slot: PendingSignInSlot,
  version: string,
  actor: AdminActor,
  request: CredentialRequestContext | undefined,
): Promise<void> {
  await withCredentialTransaction([slot.provider], (tx) =>
    deleteIntegrationCredentialInTransaction({
      tx,
      provider: slot.provider,
      key: slot.key,
      actor,
      expect: { expect: "version", version },
      request,
    }),
  ).catch((error: unknown) => {
    if (error instanceof StaleCredentialWriteError) return;
    throw error;
  });
}

/**
 * Mark the pending sign-in as exchanging its code, claimed on the version
 * read, and answer the marked version, or null when another callback (or a
 * newer start, a save or a turn-off) changed it first. The winner alone asks
 * the provider: a code is good for one exchange, and a provider may revoke
 * what it issued from a code used twice.
 */
export async function markExchanging(
  slot: PendingSignInSlot,
  read: { pending: PendingMailboxSignIn; version: string },
  actor: AdminActor,
  request: CredentialRequestContext | undefined,
): Promise<string | null> {
  try {
    const written = await withCredentialTransaction([slot.provider], (tx) =>
      setIntegrationCredentialInTransaction({
        tx,
        provider: slot.provider,
        key: slot.key,
        value: JSON.stringify({ ...read.pending, exchanging: true } satisfies PendingMailboxSignIn),
        actor,
        expect: { expect: "version", version: read.version },
        request,
      }),
    );
    return written.version;
  } catch (error) {
    if (error instanceof StaleCredentialWriteError) return null;
    throw error;
  }
}
