import "server-only";

import { createAuditLog } from "@/lib/audit";
import {
  StaleCredentialWriteError,
  type CredentialActor,
  type CredentialRequestContext,
} from "@/lib/integration-credential-actor";
import {
  deleteIntegrationCredentialInTransaction,
  readIntegrationCredentialRow,
  setIntegrationCredentialInTransaction,
  withCredentialTransaction,
} from "@/lib/integration-credentials";
import { prisma } from "@/lib/prisma";
import { createOAuthState, getOAuthStateCookieOptions, isSameOAuthState } from "@/lib/xero-oauth-state";
import { isPrismaUniqueConstraintError } from "@/lib/prisma-errors";
import {
  bounceMailboxAuthorizationUrl,
  BounceMailboxSignInFailure,
  createPkcePair,
  exchangeBounceMailboxCode,
  type ProviderFetch,
} from "./bounce-mailbox-oauth";
import {
  BOUNCE_MAILBOX_OAUTH_IMAP,
  BOUNCE_MAILBOX_PROVIDER_LABEL,
  BOUNCE_MAILBOX_SIGN_IN_PATH,
  BOUNCE_MAILBOX_SIGN_IN_TTL_MINUTES,
  isBounceMailboxOAuthProvider,
  type BounceMailboxOAuthDraft,
  type BounceMailboxOAuthProvider,
} from "./bounce-mailbox-oauth-shared";
import {
  BOUNCE_MAILBOX_CLIENT_SECRET_KEY,
  BOUNCE_MAILBOX_PASSWORD_KEY,
  BOUNCE_MAILBOX_PENDING_SIGN_IN_KEY,
  BOUNCE_MAILBOX_PROVIDER,
  BOUNCE_MAILBOX_REFRESH_TOKEN_KEY,
  BOUNCE_MAILBOX_SETTINGS_ID,
} from "./bounce-mailbox-settings-shared";

/**
 * #5518: CONNECTING A GOOGLE OR MICROSOFT BOUNCE MAILBOX (`INV-INT-052`), in
 * two halves around the provider's sign-in page.
 *
 * START (a Full Admin, recently signed in): the club's app and its client
 * secret, a fresh `state` and PKCE verifier, who started it and until when
 * are stored as ONE encrypted credential, the pending sign-in. Nothing the
 * job reads changes: a mailbox already connected keeps working until the
 * sign-in finishes. The `state` also goes to the browser in a cookie.
 *
 * FINISH (the provider sends the browser back): the `state` in the address
 * must match the cookie and the pending sign-in, which must be this
 * administrator's and under 10 minutes old. The code is exchanged outside any
 * transaction, then ONE transaction claims the pending sign-in on the version
 * it read, writes the settings row (the provider's server, the account that
 * signed in, the app), the client secret and the refresh token, removes any
 * password, and records the audit row. A finish that lost to another (a
 * second tab, a save, a turn-off) changes nothing.
 *
 * The client secret is never sent back to the screen. A sign-in again with
 * the same app may leave it out: the stored one is used.
 */

/** The cookie that carries a sign-in's `state` from its start to its callback, and nowhere else. */
export const BOUNCE_MAILBOX_SIGN_IN_STATE_COOKIE = "bounce_mailbox_oauth_state";

const SIGN_IN_TTL_MS = BOUNCE_MAILBOX_SIGN_IN_TTL_MINUTES * 60 * 1000;

/**
 * The state cookie's options: sent only to the sign-in's routes, and lasting
 * exactly as long as the pending sign-in it must match. `expired` clears it.
 */
export function bounceMailboxSignInCookieOptions(expired = false) {
  return getOAuthStateCookieOptions(BOUNCE_MAILBOX_SIGN_IN_PATH, undefined, expired ? 0 : SIGN_IN_TTL_MS / 1000);
}

type AdminActor = Extract<CredentialActor, { kind: "admin" }>;

/** What the pending sign-in holds, encrypted, under `BOUNCE_MAILBOX_PENDING_SIGN_IN_KEY`. */
type PendingSignIn = BounceMailboxOAuthDraft & {
  clientSecret: string;
  state: string;
  codeVerifier: string;
  memberId: string;
  expiresAt: string;
};

function parsePending(value: string): PendingSignIn | null {
  try {
    const parsed = JSON.parse(value) as Partial<PendingSignIn> | null;
    if (
      !parsed ||
      !isBounceMailboxOAuthProvider(parsed.provider) ||
      typeof parsed.clientId !== "string" ||
      (parsed.tenant !== null && typeof parsed.tenant !== "string") ||
      typeof parsed.folder !== "string" ||
      typeof parsed.clientSecret !== "string" ||
      typeof parsed.state !== "string" ||
      typeof parsed.codeVerifier !== "string" ||
      typeof parsed.memberId !== "string" ||
      typeof parsed.expiresAt !== "string"
    ) {
      return null;
    }
    return parsed as PendingSignIn;
  } catch {
    return null;
  }
}

/** A sign-in again that leaves the client secret out, for an app other than the one connected. */
export class BounceMailboxClientSecretRequiredError extends Error {
  constructor() {
    super("Enter the client secret: it is needed for an app that is not the one already connected.");
    this.name = "BounceMailboxClientSecretRequiredError";
  }
}

/**
 * Start a sign-in: store it as pending and return where to send the browser
 * and the `state` its cookie must carry back.
 */
export async function startBounceMailboxSignIn(params: {
  draft: BounceMailboxOAuthDraft;
  /** Null to reuse the stored secret of the app already connected. */
  clientSecret: string | null;
  redirectUri: string;
  actor: AdminActor;
  request?: CredentialRequestContext;
  now: Date;
}): Promise<{ state: string; authorizationUrl: string }> {
  const { draft, actor } = params;
  const state = createOAuthState();
  const pkce = createPkcePair();
  await withCredentialTransaction([BOUNCE_MAILBOX_PROVIDER], async (tx) => {
    let clientSecret = params.clientSecret;
    if (clientSecret === null) {
      const row = await tx.bounceMailboxSettings.findUnique({ where: { id: BOUNCE_MAILBOX_SETTINGS_ID } });
      const stored = await readIntegrationCredentialRow(tx, BOUNCE_MAILBOX_PROVIDER, BOUNCE_MAILBOX_CLIENT_SECRET_KEY);
      const sameApp =
        row?.signIn === draft.provider && row.oauthClientId === draft.clientId && (row.oauthTenant ?? null) === draft.tenant;
      if (!sameApp || stored.status !== "configured") throw new BounceMailboxClientSecretRequiredError();
      clientSecret = stored.value;
    }
    const pending: PendingSignIn = {
      ...draft,
      clientSecret,
      state,
      codeVerifier: pkce.verifier,
      memberId: actor.memberId,
      expiresAt: new Date(params.now.getTime() + SIGN_IN_TTL_MS).toISOString(),
    };
    // A newer start replaces an unfinished one: only the latest can finish.
    await setIntegrationCredentialInTransaction({
      tx,
      provider: BOUNCE_MAILBOX_PROVIDER,
      key: BOUNCE_MAILBOX_PENDING_SIGN_IN_KEY,
      value: JSON.stringify(pending),
      actor,
      expect: { expect: "any" },
      request: params.request,
    });
    await createAuditLog(
      {
        action: "email.bounce_mailbox.sign_in_started",
        category: "admin",
        severity: "info",
        outcome: "success",
        memberId: actor.memberId,
        actorMemberId: actor.memberId,
        entityType: "BounceMailboxSettings",
        entityId: BOUNCE_MAILBOX_SETTINGS_ID,
        summary: `Started signing in to a ${BOUNCE_MAILBOX_PROVIDER_LABEL[draft.provider]} bounce mailbox`,
        details: `app client id ${draft.clientId}${draft.tenant ? `, directory ${draft.tenant}` : ""}; client secret ${params.clientSecret === null ? "kept" : "entered"}`,
      },
      tx,
    );
  });
  return {
    state,
    authorizationUrl: bounceMailboxAuthorizationUrl(
      { provider: draft.provider, clientId: draft.clientId, tenant: draft.tenant },
      { redirectUri: params.redirectUri, state, codeChallenge: pkce.challenge },
    ),
  };
}

/**
 * Finish a sign-in the provider sent back. Returns the provider and the
 * account now read; throws `BounceMailboxSignInFailure` with the screen's
 * reason. `providerError` is the provider's own `error` parameter, present
 * when the person cancelled or the provider refused.
 */
export async function completeBounceMailboxSignIn(params: {
  state: string | null;
  cookieState: string | null;
  code: string | null;
  providerError: string | null;
  redirectUri: string;
  actor: AdminActor;
  request?: CredentialRequestContext;
  now: Date;
  fetchImpl?: ProviderFetch;
}): Promise<{ provider: BounceMailboxOAuthProvider; address: string }> {
  const { state, cookieState, actor } = params;
  if (!isSameOAuthState(cookieState, state)) throw new BounceMailboxSignInFailure("not-started");

  const stored = await readIntegrationCredentialRow(prisma, BOUNCE_MAILBOX_PROVIDER, BOUNCE_MAILBOX_PENDING_SIGN_IN_KEY);
  const pending = stored.status === "configured" ? parsePending(stored.value) : null;
  if (
    stored.status !== "configured" ||
    !pending ||
    !isSameOAuthState(pending.state, state) ||
    pending.memberId !== actor.memberId ||
    !(Date.parse(pending.expiresAt) > params.now.getTime())
  ) {
    throw new BounceMailboxSignInFailure("not-started");
  }
  if (params.providerError || !params.code) throw new BounceMailboxSignInFailure("cancelled");

  // The provider call, outside any transaction.
  const granted = await exchangeBounceMailboxCode(
    { provider: pending.provider, clientId: pending.clientId, tenant: pending.tenant, clientSecret: pending.clientSecret },
    { code: params.code, codeVerifier: pending.codeVerifier, redirectUri: params.redirectUri },
    params.fetchImpl,
  );

  await withCredentialTransaction([BOUNCE_MAILBOX_PROVIDER], async (tx) => {
    // The settings row first, the order a save and a turn-off take their rows
    // in, so a finish racing either queues behind it rather than deadlocking.
    await tx.bounceMailboxSettings.updateMany({ where: { id: BOUNCE_MAILBOX_SETTINGS_ID }, data: { updatedByMemberId: actor.memberId } });
    // The claim: this pending sign-in, unchanged since it was read. A second
    // finish, a newer start, a password save or a turn-off removed or
    // replaced it, and then this one changes nothing.
    const claimed = await deleteIntegrationCredentialInTransaction({
      tx,
      provider: BOUNCE_MAILBOX_PROVIDER,
      key: BOUNCE_MAILBOX_PENDING_SIGN_IN_KEY,
      actor,
      expect: { expect: "version", version: stored.version },
      request: params.request,
      cause: { kind: "oauth-connect" },
    }).catch((error: unknown) => {
      if (error instanceof StaleCredentialWriteError) return false;
      throw error;
    });
    if (!claimed) throw new BounceMailboxSignInFailure("changed");

    const row = await tx.bounceMailboxSettings.findUnique({ where: { id: BOUNCE_MAILBOX_SETTINGS_ID } });
    const imap = BOUNCE_MAILBOX_OAUTH_IMAP[pending.provider];
    // The same account and folder through the same provider is the same
    // mailbox: its read position stands. Anything else is read from its start.
    const sameMailbox = row?.signIn === pending.provider && row.username === granted.address && row.folder === pending.folder;
    const data = {
      ...imap,
      username: granted.address,
      folder: pending.folder,
      signIn: pending.provider,
      oauthClientId: pending.clientId,
      oauthTenant: pending.tenant,
      updatedByMemberId: actor.memberId,
      // A new sign-in makes the last check's result stale, whichever mailbox.
      lastCheckedAt: null,
      lastCheckOutcome: null,
      lastBouncesApplied: null,
      ...(sameMailbox ? {} : { uidValidity: null, lastSeenUid: null, nonBounceMessagesSeen: 0 }),
    };
    if (row) {
      await tx.bounceMailboxSettings.update({ where: { id: BOUNCE_MAILBOX_SETTINGS_ID }, data });
    } else {
      await tx.bounceMailboxSettings.create({ data: { id: BOUNCE_MAILBOX_SETTINGS_ID, ...data } }).catch((error: unknown) => {
        if (isPrismaUniqueConstraintError(error)) throw new BounceMailboxSignInFailure("changed");
        throw error;
      });
    }
    for (const [key, value] of [
      [BOUNCE_MAILBOX_CLIENT_SECRET_KEY, pending.clientSecret],
      [BOUNCE_MAILBOX_REFRESH_TOKEN_KEY, granted.refreshToken],
    ] as const) {
      await setIntegrationCredentialInTransaction({
        tx,
        provider: BOUNCE_MAILBOX_PROVIDER,
        key,
        value,
        actor,
        expect: { expect: "any" },
        request: params.request,
        cause: { kind: "oauth-connect" },
      });
    }
    // One sign-in method at a time: no password stays beside a sign-in.
    await deleteIntegrationCredentialInTransaction({
      tx,
      provider: BOUNCE_MAILBOX_PROVIDER,
      key: BOUNCE_MAILBOX_PASSWORD_KEY,
      actor,
      expect: { expect: "any" },
      request: params.request,
      cause: { kind: "oauth-connect" },
    });
    await createAuditLog(
      {
        action: "email.bounce_mailbox.connect",
        category: "admin",
        severity: "info",
        outcome: "success",
        memberId: actor.memberId,
        actorMemberId: actor.memberId,
        entityType: "BounceMailboxSettings",
        entityId: BOUNCE_MAILBOX_SETTINGS_ID,
        summary: `Connected the ${BOUNCE_MAILBOX_PROVIDER_LABEL[pending.provider]} bounce mailbox`,
        // The account and app are not secret, and which mailbox is now read is
        // what a reader of this row needs to know.
        details:
          `mailbox ${granted.address} at ${imap.host}, folder ${pending.folder}; app client id ${pending.clientId}` +
          (pending.tenant ? `, directory ${pending.tenant}` : "") +
          (sameMailbox ? "" : "; read position reset"),
      },
      tx,
    );
  });
  return { provider: pending.provider, address: granted.address };
}
