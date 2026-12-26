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
import { RECENT_AUTH_WINDOW_MS } from "@/lib/recent-auth";
import { createOAuthState, getOAuthStateCookieOptions, isSameOAuthState } from "@/lib/xero-oauth-state";
import { BounceMailboxChangedError, lockBounceMailboxSettingsRow } from "./bounce-mailbox-config";
import { cancelGoogleGrant, googleAccessCancelNext, readStoredGoogleGrant } from "./bounce-mailbox-google-access";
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
  isBounceMailboxOAuthProvider,
  isSameBounceMailboxApp,
  type BounceMailboxGoogleAccess,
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
 * START (a Full Admin, recently signed in, with at least
 * `BOUNCE_MAILBOX_SIGN_IN_MIN_PROOF_MS` of that proof left): the club's app
 * and its client secret, a fresh `state` and PKCE verifier, who started it
 * and until when are stored as ONE encrypted credential, the pending sign-in.
 * It lasts until the proof runs out, never longer than the recent-auth
 * window, because the callback must pass the same recent-auth check. Nothing
 * the job reads changes: a mailbox already connected keeps working until the
 * sign-in finishes. The `state` also goes to the browser in a cookie that
 * lasts as long.
 *
 * FINISH (the provider sends the browser back): the `state` in the address
 * must match the cookie and the pending sign-in, which must be this
 * administrator's. From then on every way the sign-in ends removes the pending
 * sign-in, claimed on the version read (it has expired, the person cancelled,
 * the provider refused or could not be asked); a mismatch removes nothing, so
 * nobody can cancel another administrator's sign-in. Before the code is
 * exchanged the pending sign-in is marked as exchanging, claimed on the
 * version read, so a second callback for the same code (a reload) loses there
 * and asks the provider nothing. The code is exchanged outside any
 * transaction, then ONE transaction locks the settings row, claims the marked
 * pending sign-in on its version, writes the settings row (the provider's
 * server, the account that signed in, the app), the client secret and the
 * refresh token, removes any password, and records the audit row. A finish
 * that lost to another (a second tab, a save, a turn-off) changes nothing.
 *
 * Once that has committed, a Google grant it replaced is cancelled at Google
 * (`cancelGoogleGrant`), but never when the same Google account signed in
 * again: Google cancels every token of an account's grant to a project at
 * once, the one just stored included (ALP-1172).
 *
 * The client secret is never sent back to the screen. A sign-in again with
 * the same app may leave it out: the stored one is used.
 */

/** The cookie that carries a sign-in's `state` from its start to its callback, and nowhere else. */
export const BOUNCE_MAILBOX_SIGN_IN_STATE_COOKIE = "bounce_mailbox_oauth_state";

/**
 * How much of the administrator's recent-auth proof must be left to start a
 * sign-in: time to get through the provider's sign-in page. With less, the
 * start answers the typed recent-auth refusal and the screen asks them to
 * confirm it's them first.
 */
export const BOUNCE_MAILBOX_SIGN_IN_MIN_PROOF_MS = 4 * 60 * 1000;

/**
 * The state cookie's options: sent only to the sign-in's routes, and lasting
 * `maxAgeSeconds`, as long as the pending sign-in it must match. 0 clears it.
 */
export function bounceMailboxSignInCookieOptions(maxAgeSeconds: number) {
  return getOAuthStateCookieOptions(BOUNCE_MAILBOX_SIGN_IN_PATH, undefined, maxAgeSeconds);
}

type AdminActor = Extract<CredentialActor, { kind: "admin" }>;

/** What the pending sign-in holds, encrypted, under `BOUNCE_MAILBOX_PENDING_SIGN_IN_KEY`. */
type PendingSignIn = BounceMailboxOAuthDraft & {
  clientSecret: string;
  state: string;
  codeVerifier: string;
  memberId: string;
  expiresAt: string;
  /** Set by the callback just before it exchanges the code: a second callback for it then stops. */
  exchanging?: true;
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
      typeof parsed.expiresAt !== "string" ||
      (parsed.exchanging !== undefined && parsed.exchanging !== true)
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
 * Start a sign-in: store it as pending and return where to send the browser,
 * the `state` its cookie must carry back, and how long both last.
 */
export async function startBounceMailboxSignIn(params: {
  draft: BounceMailboxOAuthDraft;
  /** Null to reuse the stored secret of the app already connected. */
  clientSecret: string | null;
  redirectUri: string;
  actor: AdminActor;
  request?: CredentialRequestContext;
  now: Date;
  /**
   * When the administrator's recent-auth proof runs out (`requireRecentAuth`),
   * or null while officer sign-in is rolled back and there is none. The
   * sign-in ends then, or at the end of one window from now if sooner.
   */
  proofEndsAtMs: number | null;
}): Promise<{ state: string; authorizationUrl: string; maxAgeSeconds: number }> {
  const { draft, actor } = params;
  const state = createOAuthState();
  const pkce = createPkcePair();
  const nowMs = params.now.getTime();
  const expiresAtMs = Math.min(nowMs + RECENT_AUTH_WINDOW_MS, params.proofEndsAtMs ?? Number.POSITIVE_INFINITY);
  await withCredentialTransaction([BOUNCE_MAILBOX_PROVIDER], async (tx) => {
    let clientSecret = params.clientSecret;
    if (clientSecret === null) {
      const row = await tx.bounceMailboxSettings.findUnique({ where: { id: BOUNCE_MAILBOX_SETTINGS_ID } });
      const stored = await readIntegrationCredentialRow(tx, BOUNCE_MAILBOX_PROVIDER, BOUNCE_MAILBOX_CLIENT_SECRET_KEY);
      const sameApp = isSameBounceMailboxApp(
        { signIn: row?.signIn, clientId: row?.oauthClientId, tenant: row?.oauthTenant },
        draft,
      );
      if (!sameApp || stored.status !== "configured") throw new BounceMailboxClientSecretRequiredError();
      clientSecret = stored.value;
    }
    const pending: PendingSignIn = {
      ...draft,
      clientSecret,
      state,
      codeVerifier: pkce.verifier,
      memberId: actor.memberId,
      expiresAt: new Date(expiresAtMs).toISOString(),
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
    maxAgeSeconds: Math.max(0, Math.floor((expiresAtMs - nowMs) / 1000)),
    authorizationUrl: bounceMailboxAuthorizationUrl(
      { provider: draft.provider, clientId: draft.clientId, tenant: draft.tenant },
      { redirectUri: params.redirectUri, state, codeChallenge: pkce.challenge },
    ),
  };
}

/** The pending sign-in, as `completeBounceMailboxSignIn` read it. */
type ReadPending = { pending: PendingSignIn; version: string };

/**
 * Remove a pending sign-in that ended without connecting (#5518 review): it
 * holds the club's client secret, and the screen has no other way to remove
 * it. Claimed on the version read: a newer start, or another callback's mark,
 * stands, and then this removes nothing.
 */
async function removeEndedSignIn(
  version: string,
  actor: AdminActor,
  request: CredentialRequestContext | undefined,
): Promise<void> {
  await withCredentialTransaction([BOUNCE_MAILBOX_PROVIDER], (tx) =>
    deleteIntegrationCredentialInTransaction({
      tx,
      provider: BOUNCE_MAILBOX_PROVIDER,
      key: BOUNCE_MAILBOX_PENDING_SIGN_IN_KEY,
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
async function markExchanging(
  read: ReadPending,
  actor: AdminActor,
  request: CredentialRequestContext | undefined,
): Promise<string | null> {
  try {
    const written = await withCredentialTransaction([BOUNCE_MAILBOX_PROVIDER], (tx) =>
      setIntegrationCredentialInTransaction({
        tx,
        provider: BOUNCE_MAILBOX_PROVIDER,
        key: BOUNCE_MAILBOX_PENDING_SIGN_IN_KEY,
        value: JSON.stringify({ ...read.pending, exchanging: true } satisfies PendingSignIn),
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

/** Whether the stored pending sign-in is still this one, marked as exchanging by another callback. */
async function isBeingFinished(state: string | null): Promise<boolean> {
  const stored = await readIntegrationCredentialRow(prisma, BOUNCE_MAILBOX_PROVIDER, BOUNCE_MAILBOX_PENDING_SIGN_IN_KEY);
  const pending = stored.status === "configured" ? parsePending(stored.value) : null;
  return pending !== null && pending.exchanging === true && isSameOAuthState(pending.state, state);
}

/**
 * Finish a sign-in the provider sent back. Returns the provider, the account
 * now read and what became of any Google access it replaced; throws
 * `BounceMailboxSignInFailure` with the screen's reason. `providerError` is
 * the provider's own `error` parameter, present when the person cancelled or
 * the provider refused.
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
}): Promise<{ provider: BounceMailboxOAuthProvider; address: string; googleAccess: BounceMailboxGoogleAccess | null }> {
  const { state, cookieState, actor } = params;
  if (!isSameOAuthState(cookieState, state)) throw new BounceMailboxSignInFailure("not-started");

  const stored = await readIntegrationCredentialRow(prisma, BOUNCE_MAILBOX_PROVIDER, BOUNCE_MAILBOX_PENDING_SIGN_IN_KEY);
  const pending = stored.status === "configured" ? parsePending(stored.value) : null;
  if (
    stored.status !== "configured" ||
    !pending ||
    !isSameOAuthState(pending.state, state) ||
    pending.memberId !== actor.memberId
  ) {
    // Not this administrator's sign-in from this browser: it is left alone.
    throw new BounceMailboxSignInFailure("not-started");
  }
  // From here the sign-in is theirs, and every way it ends without
  // connecting removes it.
  const read: ReadPending = { pending, version: stored.version };
  const end = async (reason: BounceMailboxSignInFailure["reason"], version: string): Promise<never> => {
    await removeEndedSignIn(version, actor, params.request);
    throw new BounceMailboxSignInFailure(reason);
  };
  if (!(Date.parse(pending.expiresAt) > params.now.getTime())) return end("not-started", read.version);
  // Another callback for this sign-in is exchanging its code: it finishes it.
  if (pending.exchanging) throw new BounceMailboxSignInFailure("in-progress");
  if (params.providerError || !params.code) return end("cancelled", read.version);

  const markedVersion = await markExchanging(read, actor, params.request);
  if (markedVersion === null) {
    // The mark lost. It is "finishing" only when another callback of this
    // same sign-in holds the mark; a newer start, a save or a turn-off
    // replaced or removed it, and then it will never finish.
    throw new BounceMailboxSignInFailure((await isBeingFinished(state)) ? "in-progress" : "changed");
  }

  // The provider call, outside any transaction.
  let granted: Awaited<ReturnType<typeof exchangeBounceMailboxCode>>;
  try {
    granted = await exchangeBounceMailboxCode(
      { provider: pending.provider, clientId: pending.clientId, tenant: pending.tenant, clientSecret: pending.clientSecret },
      { code: params.code, codeVerifier: pending.codeVerifier, redirectUri: params.redirectUri },
      params.fetchImpl,
    );
  } catch (error) {
    if (error instanceof BounceMailboxSignInFailure) return end(error.reason, markedVersion);
    throw error;
  }

  // The provider has now given access: a sign-in that loses from here on leaves
  // it live, so at Google, which has a page for it, the reason says to remove it.
  const lost = () => new BounceMailboxSignInFailure(pending.provider === "GOOGLE" ? "changed-google" : "changed");
  const { replacedGrant, sameGoogleAccount } = await withCredentialTransaction([BOUNCE_MAILBOX_PROVIDER], async (tx) => {
    // The settings row first, created if there is none, the order a save and
    // a turn-off take their rows in, so a finish racing either queues behind
    // it rather than deadlocking, even on a first-ever setup.
    await lockBounceMailboxSettingsRow(tx, actor.memberId).catch((error: unknown) => {
      if (error instanceof BounceMailboxChangedError) throw lost();
      throw error;
    });
    // The claim: this pending sign-in as this callback marked it. A newer
    // start, a password save or a turn-off removed or replaced it during the
    // exchange, and then this one changes nothing.
    const claimed = await deleteIntegrationCredentialInTransaction({
      tx,
      provider: BOUNCE_MAILBOX_PROVIDER,
      key: BOUNCE_MAILBOX_PENDING_SIGN_IN_KEY,
      actor,
      expect: { expect: "version", version: markedVersion },
      request: params.request,
      cause: { kind: "oauth-connect" },
    }).catch((error: unknown) => {
      if (error instanceof StaleCredentialWriteError) return false;
      throw error;
    });
    if (!claimed) throw lost();

    const row = await tx.bounceMailboxSettings.findUnique({ where: { id: BOUNCE_MAILBOX_SETTINGS_ID } });
    const replacedGrant = await readStoredGoogleGrant(tx, row);
    // Whichever app it signed in through: two apps may share a Google project.
    const sameGoogleAccount = pending.provider === "GOOGLE" && replacedGrant?.address === granted.address;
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
    // The row exists: the lock above made it if there was none.
    await tx.bounceMailboxSettings.update({ where: { id: BOUNCE_MAILBOX_SETTINGS_ID }, data });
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
          (sameMailbox ? "" : "; read position reset") +
          (!replacedGrant
            ? ""
            : sameGoogleAccount
              ? "; earlier Google access not cancelled, as that could cancel this sign-in too"
              : `; ${googleAccessCancelNext(replacedGrant)}`),
      },
      tx,
    );
    return { replacedGrant, sameGoogleAccount };
  });
  const googleAccess = !replacedGrant
    ? null
    : sameGoogleAccount
      ? ("kept-same-account" as const)
      : await cancelGoogleGrant({ grant: replacedGrant, memberId: actor.memberId, fetchImpl: params.fetchImpl });
  return { provider: pending.provider, address: granted.address, googleAccess };
}
