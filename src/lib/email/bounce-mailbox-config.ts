import "server-only";

import type { BounceMailboxCheckOutcome, BounceMailboxSettings, Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import type { CredentialActor, CredentialRequestContext } from "@/lib/integration-credential-actor";
import { StaleCredentialWriteError, type CredentialVersion } from "@/lib/integration-credential-actor";
import {
  deleteIntegrationCredentialInTransaction,
  readIntegrationCredentialRow,
  setIntegrationCredentialInTransaction,
  withCredentialTransaction,
  type CredentialResolution,
} from "@/lib/integration-credentials";
import { prisma } from "@/lib/prisma";
import { isPrismaUniqueConstraintError } from "@/lib/prisma-errors";
import { cancelGoogleGrant, googleAccessCancelNext, readStoredGoogleGrant } from "./bounce-mailbox-google-access";
import { whyNotTheLiveSite } from "./bounce-mailbox-live-site";
import { bounceMailboxRedirectUri } from "./bounce-mailbox-oauth";
import {
  BOUNCE_MAILBOX_OAUTH_IMAP,
  type BounceMailboxGoogleAccess,
  type BounceMailboxOAuthProvider,
  type BounceMailboxSignInMethod,
} from "./bounce-mailbox-oauth-shared";
import {
  BOUNCE_MAILBOX_CLIENT_SECRET_KEY,
  BOUNCE_MAILBOX_CREDENTIAL_KEYS,
  BOUNCE_MAILBOX_DEFAULTS,
  BOUNCE_MAILBOX_OAUTH_CREDENTIAL_KEYS,
  BOUNCE_MAILBOX_PASSWORD_KEY,
  BOUNCE_MAILBOX_PENDING_SIGN_IN_KEY,
  BOUNCE_MAILBOX_PROVIDER,
  BOUNCE_MAILBOX_REFRESH_TOKEN_KEY,
  BOUNCE_MAILBOX_SETTINGS_ID,
  type BounceMailboxDraft,
  type BounceMailboxSecretState,
  type BounceMailboxStatus,
} from "./bounce-mailbox-settings-shared";
import type { ProviderFetch } from "./mailbox-oauth";

/**
 * #5517: THE BOUNCE MAILBOX'S STORED CONFIGURATION, its one reader and its
 * writers (`INV-INT-048`).
 *
 * The server, user name and folder are in the `BounceMailboxSettings`
 * singleton, the password in the encrypted credential store. A password is
 * meaningful only to the server and user it was entered for, and the job sends
 * it to whatever server the settings name, so the two move as ONE unit: a save
 * that changes the server or the user name must carry the password, in the
 * same transaction, and the job reads both in one snapshot, from the database
 * rather than the credential cache. No moment exists, in any process, when the
 * stored password is paired with a server it was not entered for.
 *
 * #5518: a Google or Microsoft mailbox signs in with OAuth instead
 * (`bounce-mailbox-sign-in.ts` writes it). The row then names the provider,
 * the account and the club's OAuth app, and the store holds the app's client
 * secret and the refresh token, never the password. A mailbox has one sign-in
 * method at a time: each writer that sets one removes the other's secrets in
 * the same transaction.
 */

type AdminActor = Extract<CredentialActor, { kind: "admin" }>;

/**
 * Which mailbox a run read, as its write is guarded on: how it signed in,
 * the account, the folder, and the server (which counts only for a password
 * mailbox, `rowHostIsRead`).
 */
export type BounceMailboxIdentity = Pick<BounceMailboxDraft, "host" | "username" | "folder"> & {
  signIn: BounceMailboxSignInMethod;
};

/**
 * Whether a row's own `host` is where its mailbox is read: only for a
 * password mailbox. A Google or Microsoft mailbox is read on the provider's
 * own server whatever the row says, so a server written by anything else (an
 * older release saving a password over it) is never where its token is sent.
 * The one rule behind what the readers read (`storedDraft`) and what the
 * job's write is guarded on (`mailboxWhere`), so the two name one mailbox.
 */
function rowHostIsRead(signIn: BounceMailboxSignInMethod): signIn is "PASSWORD" {
  return signIn === "PASSWORD";
}

/** The stored draft, or null while no mailbox is named. */
function storedDraft(row: BounceMailboxSettings | null): BounceMailboxDraft | null {
  if (!row?.username) return null;
  const folder = row.folder ?? BOUNCE_MAILBOX_DEFAULTS.folder;
  if (!rowHostIsRead(row.signIn)) return { ...BOUNCE_MAILBOX_OAUTH_IMAP[row.signIn], username: row.username, folder };
  if (!row.host || !row.port || !row.tls) return null;
  return { host: row.host, port: row.port, tls: row.tls, username: row.username, folder };
}

/** The settings row that still names the mailbox a run read. */
function mailboxWhere(identity: BounceMailboxIdentity) {
  return {
    id: BOUNCE_MAILBOX_SETTINGS_ID,
    signIn: identity.signIn,
    username: identity.username,
    folder: identity.folder,
    ...(rowHostIsRead(identity.signIn) ? { host: identity.host } : {}),
  };
}

/**
 * The state of a sign-in's stored secrets, as the card shows it and the job
 * acts on it: any secret missing is "not set" (nothing to read with, so the
 * job skips), otherwise any unreadable one is "needs re-entry" (the job
 * records a failed sign-in), otherwise "set". One rule for both, so the card
 * never asks for a new sign-in while the job quietly skips.
 */
function secretState(...resolutions: CredentialResolution[]): BounceMailboxSecretState {
  if (resolutions.some((resolution) => resolution.status === "not_configured")) return "not-set";
  return resolutions.some((resolution) => resolution.status === "needs_reentry") ? "needs-reentry" : "set";
}

/**
 * Lock the settings row before anything else a writer touches, creating it
 * when there is none (#5518 review). Every writer of the mailbox (a save, a
 * turn-off, a sign-in's finish) calls this first in its transaction, so the
 * order "the settings row, then the credential rows" holds on a first-ever
 * setup too, when there was no row to lock. One upsert, which PostgreSQL runs
 * as `INSERT ... ON CONFLICT DO UPDATE`: a writer racing another's first
 * creation waits for it to commit, then locks the row it made. A row created
 * here names no mailbox; each caller commits it only with a mailbox written,
 * or deletes it. A creation it loses some other way is the stale-write
 * refusal, `BounceMailboxChangedError`.
 */
export async function lockBounceMailboxSettingsRow(tx: Prisma.TransactionClient, memberId: string): Promise<void> {
  await tx.bounceMailboxSettings
    .upsert({
      where: { id: BOUNCE_MAILBOX_SETTINGS_ID },
      create: { id: BOUNCE_MAILBOX_SETTINGS_ID, updatedByMemberId: memberId },
      update: { updatedByMemberId: memberId },
    })
    .catch((error: unknown) => {
      if (isPrismaUniqueConstraintError(error)) throw new BounceMailboxChangedError();
      throw error;
    });
}

/** Every stored secret of the bounce mailbox, read through the database on one client. */
async function readBounceMailboxSecrets(db: Pick<Prisma.TransactionClient, "integrationCredential">) {
  const read = (key: string) => readIntegrationCredentialRow(db, BOUNCE_MAILBOX_PROVIDER, key);
  return {
    password: await read(BOUNCE_MAILBOX_PASSWORD_KEY),
    clientSecret: await read(BOUNCE_MAILBOX_CLIENT_SECRET_KEY),
    refreshToken: await read(BOUNCE_MAILBOX_REFRESH_TOKEN_KEY),
  };
}

export async function getBounceMailboxStatus(): Promise<BounceMailboxStatus> {
  const [row, secrets, pending, notReadBecause] = await Promise.all([
    prisma.bounceMailboxSettings.findUnique({ where: { id: BOUNCE_MAILBOX_SETTINGS_ID } }),
    readBounceMailboxSecrets(prisma),
    readIntegrationCredentialRow(prisma, BOUNCE_MAILBOX_PROVIDER, BOUNCE_MAILBOX_PENDING_SIGN_IN_KEY),
    whyNotTheLiveSite(),
  ]);
  const signIn = row?.signIn ?? "PASSWORD";
  return {
    settings: storedDraft(row),
    signIn,
    password: secretState(secrets.password),
    oauth:
      signIn === "PASSWORD"
        ? null
        : {
            clientId: row?.oauthClientId ?? null,
            tenant: row?.oauthTenant ?? null,
            access: secretState(secrets.clientSecret, secrets.refreshToken),
          },
    oauthRedirectUri: bounceMailboxRedirectUri(),
    // Stored at all, readable or not: a turn-off removes either.
    pendingSignIn: pending.status !== "not_configured",
    lastCheckedAt: row?.lastCheckedAt?.toISOString() ?? null,
    lastCheckOutcome: row?.lastCheckOutcome ?? null,
    lastBouncesApplied: row?.lastBouncesApplied ?? null,
    nonBounceMessagesSeen: row?.nonBounceMessagesSeen ?? 0,
    notReadBecause,
  };
}

/** A save that would leave a server or user name without a password entered for it. */
export class BounceMailboxPasswordRequiredError extends Error {
  constructor() {
    super("Enter the mailbox's password: it is needed whenever the server or user name is new.");
    this.name = "BounceMailboxPasswordRequiredError";
  }
}

/** Someone else changed or removed the mailbox while this save was being made. */
export class BounceMailboxChangedError extends Error {
  constructor() {
    super("Someone else changed the bounce mailbox at the same time. Reload the page and try again.");
    this.name = "BounceMailboxChangedError";
  }
}

/** What a save changed, for the audit row and the screen. */
export type BounceMailboxSaveResult = {
  changedFields: string[];
  passwordReplaced: boolean;
  readPositionReset: boolean;
  /** What became of the Google access this save replaced, or null when there was none. */
  googleAccess: BounceMailboxGoogleAccess | null;
};

/**
 * Save a validated draft and, when given, a new password, as one transaction
 * with its audit row. The password is required when no readable one is stored
 * or the server or user name changed. A new server, user name or folder is a
 * different mailbox, so the read position, the last check and the count of
 * messages that were not bounce reports are cleared, and the job reads that
 * mailbox from its start.
 *
 * The write is claimed on the server, user name and sign-in method it read:
 * a save racing another that moved the server would otherwise put this
 * save's old server back beside the other save's new password. The loser
 * changes nothing and throws `BounceMailboxChangedError`. The row is locked
 * (`lockBounceMailboxSettingsRow`) before the claim and before any
 * credential, created if there was none, so a first save is claimed on "no
 * mailbox" in the same way.
 *
 * A save over a Google sign-in asks Google to cancel that access once the
 * transaction has committed (`cancelGoogleGrant`).
 */
export async function saveBounceMailboxSettings(params: {
  draft: BounceMailboxDraft;
  password: string | null;
  actor: AdminActor;
  request?: CredentialRequestContext;
  fetchImpl?: ProviderFetch;
}): Promise<BounceMailboxSaveResult> {
  const { draft, password, actor } = params;
  const { droppedGrant, ...saved } = await withCredentialTransaction([BOUNCE_MAILBOX_PROVIDER], async (tx) => {
    const row = await tx.bounceMailboxSettings.findUnique({ where: { id: BOUNCE_MAILBOX_SETTINGS_ID } });
    const before = storedDraft(row);
    const stored = await readIntegrationCredentialRow(tx, BOUNCE_MAILBOX_PROVIDER, BOUNCE_MAILBOX_PASSWORD_KEY);
    // From a Google or Microsoft sign-in, the password is new whatever the server.
    const serverChanged = before?.host !== draft.host || before?.username !== draft.username || (row !== null && row.signIn !== "PASSWORD");
    if (password === null && (serverChanged || stored.status !== "configured")) {
      throw new BounceMailboxPasswordRequiredError();
    }

    const changedFields = (Object.keys(draft) as Array<keyof BounceMailboxDraft>).filter(
      (field) => before?.[field] !== draft[field],
    );
    const readPositionReset = serverChanged || before?.folder !== draft.folder;
    // A new password makes the last check's result stale too (a sign-in
    // failure it fixes would otherwise still show); the position stays.
    const lastCheckCleared = readPositionReset || password !== null;
    const data = {
      ...draft,
      signIn: "PASSWORD" as const,
      oauthClientId: null,
      oauthTenant: null,
      updatedByMemberId: actor.memberId,
      ...(readPositionReset ? { uidValidity: null, lastSeenUid: null, nonBounceMessagesSeen: 0 } : {}),
      ...(lastCheckCleared ? { lastCheckedAt: null, lastCheckOutcome: null, lastBouncesApplied: null } : {}),
    };
    await lockBounceMailboxSettingsRow(tx, actor.memberId);
    // Claimed on what was read before the lock: with no row then, on the
    // empty row the lock made, which a racing first save that committed
    // first no longer leaves.
    const { count } = await tx.bounceMailboxSettings.updateMany({
      where: {
        id: BOUNCE_MAILBOX_SETTINGS_ID,
        host: row?.host ?? null,
        username: row?.username ?? null,
        signIn: row?.signIn ?? "PASSWORD",
      },
      data,
    });
    if (count !== 1) throw new BounceMailboxChangedError();
    if (password !== null) {
      // The form posts the password it wants stored outright; the server and
      // user name it was entered for are written in this same transaction.
      await setIntegrationCredentialInTransaction({
        tx,
        provider: BOUNCE_MAILBOX_PROVIDER,
        key: BOUNCE_MAILBOX_PASSWORD_KEY,
        value: password,
        actor,
        expect: { expect: "any" },
        request: params.request,
      });
    }
    // One sign-in method at a time: a password mailbox keeps no OAuth access,
    // and a sign-in started before this save cannot finish over it.
    const droppedGrant = await readStoredGoogleGrant(tx, row);
    await deleteOAuthSecrets(tx, actor, params.request);

    await createAuditLog(
      {
        action: "email.bounce_mailbox.update",
        category: "admin",
        severity: "info",
        outcome: "success",
        memberId: actor.memberId,
        actorMemberId: actor.memberId,
        entityType: "BounceMailboxSettings",
        entityId: BOUNCE_MAILBOX_SETTINGS_ID,
        summary: "Updated the bounce mailbox",
        // The server and user name are not secret, and where the password now
        // goes is what a reader of this row needs to know.
        details:
          `changed: ${changedFields.join(", ") || "none"}; mailbox ${draft.username} at ${draft.host}:${draft.port}, folder ${draft.folder}` +
          (password !== null ? "; password replaced" : "") +
          (droppedGrant ? `; ${googleAccessCancelNext(droppedGrant)}` : ""),
      },
      tx,
    );
    return { changedFields, passwordReplaced: password !== null, readPositionReset, droppedGrant };
  });
  return {
    ...saved,
    googleAccess: droppedGrant
      ? await cancelGoogleGrant({ grant: droppedGrant, memberId: actor.memberId, fetchImpl: params.fetchImpl })
      : null,
  };
}

/**
 * Stop reading bounces: the settings row and every stored secret (the
 * password, or a Google or Microsoft sign-in, finished or not) go together,
 * with an audit row. Google is then asked to cancel its grant, once they have
 * gone and whatever it answers (`cancelGoogleGrant`). Microsoft offers no way
 * to ask: the club removes that access itself, and the guide says where.
 */
export async function turnOffBounceMailbox(params: {
  actor: AdminActor;
  request?: CredentialRequestContext;
  fetchImpl?: ProviderFetch;
}): Promise<{ googleAccess: BounceMailboxGoogleAccess | null }> {
  const droppedGrant = await withCredentialTransaction([BOUNCE_MAILBOX_PROVIDER], async (tx) => {
    // The settings row first, then the credentials, the order a save and a
    // sign-in's finish take them in, so none of the three can deadlock. Locked
    // even when there is no row (the lock makes one, deleted at once), so a
    // turn-off racing a first-ever setup queues behind it, or it behind this.
    await lockBounceMailboxSettingsRow(tx, params.actor.memberId);
    const row = await tx.bounceMailboxSettings.findUnique({ where: { id: BOUNCE_MAILBOX_SETTINGS_ID } });
    const grant = await readStoredGoogleGrant(tx, row);
    await tx.bounceMailboxSettings.deleteMany({ where: { id: BOUNCE_MAILBOX_SETTINGS_ID } });
    for (const key of BOUNCE_MAILBOX_CREDENTIAL_KEYS) {
      await deleteIntegrationCredentialInTransaction({
        tx,
        provider: BOUNCE_MAILBOX_PROVIDER,
        key,
        actor: params.actor,
        expect: { expect: "any" },
        request: params.request,
      });
    }
    await createAuditLog(
      {
        action: "email.bounce_mailbox.turn_off",
        category: "admin",
        severity: "info",
        outcome: "success",
        memberId: params.actor.memberId,
        actorMemberId: params.actor.memberId,
        entityType: "BounceMailboxSettings",
        entityId: BOUNCE_MAILBOX_SETTINGS_ID,
        summary: "Turned off bounce mailbox reading and removed its password or sign-in",
        details: grant ? googleAccessCancelNext(grant) : undefined,
      },
      tx,
    );
    return grant;
  });
  return {
    googleAccess: droppedGrant
      ? await cancelGoogleGrant({ grant: droppedGrant, memberId: params.actor.memberId, fetchImpl: params.fetchImpl })
      : null,
  };
}

/** How the job signs in: the password, or the OAuth app and refresh token it turns into an access token. */
export type BounceMailboxAuth =
  | { kind: "password"; password: string }
  | {
      kind: "oauth";
      provider: BounceMailboxOAuthProvider;
      clientId: string;
      tenant: string | null;
      clientSecret: string;
      refreshToken: string;
      /** The stored refresh token's version, which a rotated one replaces only if it still holds. */
      refreshTokenVersion: CredentialVersion;
    };

/** Everything the job needs to read the mailbox once. */
export type BounceMailboxConnection = BounceMailboxDraft & {
  /** How the row says the job signs in: part of the mailbox its write is guarded on. */
  signIn: BounceMailboxSignInMethod;
  auth: BounceMailboxAuth;
  /** Where the last run got to in this mailbox, or nulls when it has not read it yet. */
  uidValidity: bigint | null;
  lastSeenUid: bigint | null;
};

export type BounceMailboxResolution =
  | { state: "not-configured" }
  /**
   * Settings are stored but a secret cannot be decrypted (its key changed): an
   * admin must enter the password, or sign in, again.
   */
  | { state: "secret-unreadable"; mailbox: BounceMailboxDraft & { signIn: BounceMailboxSignInMethod } }
  | { state: "ready"; connection: BounceMailboxConnection };

/**
 * The mailbox to read, from ONE snapshot of the settings and the password,
 * read through the database and never the credential cache, so a server and a
 * password saved together are read together.
 */
export async function resolveBounceMailboxConnection(): Promise<BounceMailboxResolution> {
  const [row, secrets] = await prisma.$transaction(
    async (tx) => [
      await tx.bounceMailboxSettings.findUnique({ where: { id: BOUNCE_MAILBOX_SETTINGS_ID } }),
      await readBounceMailboxSecrets(tx),
    ] as const,
    { isolationLevel: "RepeatableRead" },
  );
  const draft = storedDraft(row);
  if (!row || !draft) return { state: "not-configured" };
  const mailbox = { ...draft, signIn: row.signIn };
  const position = { uidValidity: row.uidValidity, lastSeenUid: row.lastSeenUid };

  if (row.signIn === "PASSWORD") {
    const { password } = secrets;
    if (secretState(password) === "not-set") return { state: "not-configured" };
    // Needs re-entry: its key changed, and only a password entered again helps.
    if (password.status !== "configured") return { state: "secret-unreadable", mailbox };
    return { state: "ready", connection: { ...mailbox, ...position, auth: { kind: "password", password: password.value } } };
  }

  const { clientSecret, refreshToken } = secrets;
  const access = secretState(clientSecret, refreshToken);
  if (!row.oauthClientId || access === "not-set") return { state: "not-configured" };
  // Needs re-entry (`access` is neither "not-set" nor "set" here): only a new sign-in helps.
  if (clientSecret.status !== "configured" || refreshToken.status !== "configured") {
    return { state: "secret-unreadable", mailbox };
  }
  return {
    state: "ready",
    connection: {
      ...mailbox,
      ...position,
      auth: {
        kind: "oauth",
        provider: row.signIn,
        clientId: row.oauthClientId,
        tenant: row.oauthTenant,
        clientSecret: clientSecret.value,
        refreshToken: refreshToken.value,
        refreshTokenVersion: refreshToken.version,
      },
    },
  };
}

/**
 * Remove a Google or Microsoft sign-in's secrets, finished or not, inside the
 * caller's transaction: the save of a password mailbox and a new sign-in both
 * leave one method behind. Each removal of a row that was there is audited
 * by the store.
 */
async function deleteOAuthSecrets(
  tx: Prisma.TransactionClient,
  actor: AdminActor,
  request: CredentialRequestContext | undefined,
): Promise<void> {
  for (const key of BOUNCE_MAILBOX_OAUTH_CREDENTIAL_KEYS) {
    await deleteIntegrationCredentialInTransaction({
      tx,
      provider: BOUNCE_MAILBOX_PROVIDER,
      key,
      actor,
      expect: { expect: "any" },
      request,
      cause: { kind: "oauth-disconnect" },
    });
  }
}

/**
 * Store the refresh token Microsoft returned in place of the one the job
 * spent (#5518). Microsoft replaces a refresh token on every use and the new
 * one carries a fresh lifetime, so keeping it is what keeps the mailbox
 * connected. Claimed on the version the job read: if an administrator signed
 * in again or turned reading off meanwhile, theirs stands and this one is
 * dropped. True when it was stored.
 */
export async function saveRotatedBounceMailboxRefreshToken(params: {
  refreshToken: string;
  expectVersion: CredentialVersion;
}): Promise<boolean> {
  try {
    await withCredentialTransaction([BOUNCE_MAILBOX_PROVIDER], (tx) =>
      setIntegrationCredentialInTransaction({
        tx,
        provider: BOUNCE_MAILBOX_PROVIDER,
        key: BOUNCE_MAILBOX_REFRESH_TOKEN_KEY,
        value: params.refreshToken,
        actor: { kind: "system", actor: "bounce-mailbox-token-refresh" },
        expect: { expect: "version", version: params.expectVersion },
        cause: { kind: "token-refresh" },
      }),
    );
    return true;
  } catch (error) {
    if (error instanceof StaleCredentialWriteError) return false;
    throw error;
  }
}

/** How far a run read, from where, and what it passed on the way. */
export type BounceMailboxReadProgress = {
  /** The stored position the run started from: its write is claimed on it. */
  from: { uidValidity: bigint | null; lastSeenUid: bigint | null };
  uidValidity: bigint;
  lastSeenUid: bigint;
  /** Messages it read past that were not bounce reports. A number, and nothing about them. */
  nonBounceMessages: number;
};

/**
 * Record what a run found, and how far it read. Guarded on the mailbox the run
 * read, as the readers name it (`mailboxWhere`: the sign-in method, account
 * and folder, and the server only for a password mailbox): if an admin named
 * another mailbox meanwhile, or switched how it signs in, that change's fresh
 * start wins and this run's record is dropped.
 *
 * The position and the count of messages that were not bounce reports move
 * together, in one write claimed on the position the run started from. A
 * message is therefore counted once: a run that stopped part-way saves the
 * count with how far it got, and of two runs that read the same messages only
 * the first moves either. A folder whose UIDVALIDITY changed is read again
 * from its start, so its count starts again with it.
 */
export async function recordBounceMailboxCheck(params: {
  mailbox: BounceMailboxIdentity;
  checkedAt: Date;
  outcome: BounceMailboxCheckOutcome;
  bouncesApplied: number | null;
  progress?: BounceMailboxReadProgress;
}): Promise<boolean> {
  const mailbox = mailboxWhere(params.mailbox);
  const check = {
    lastCheckedAt: params.checkedAt,
    lastCheckOutcome: params.outcome,
    lastBouncesApplied: params.bouncesApplied,
  };
  if (params.progress) {
    const { from, uidValidity, lastSeenUid, nonBounceMessages } = params.progress;
    const moved = await prisma.bounceMailboxSettings.updateMany({
      where: { ...mailbox, uidValidity: from.uidValidity, lastSeenUid: from.lastSeenUid },
      data: {
        ...check,
        uidValidity,
        lastSeenUid,
        nonBounceMessagesSeen: from.uidValidity === uidValidity ? { increment: nonBounceMessages } : nonBounceMessages,
      },
    });
    if (moved.count === 1) return true;
    // Another run moved the position first and counted what it read; this
    // one records only that it checked.
  }
  const { count } = await prisma.bounceMailboxSettings.updateMany({ where: mailbox, data: check });
  return count === 1;
}
