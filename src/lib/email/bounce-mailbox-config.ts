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
import { bounceMailboxRedirectUri } from "./bounce-mailbox-oauth";
import { BOUNCE_MAILBOX_OAUTH_IMAP, type BounceMailboxOAuthProvider } from "./bounce-mailbox-oauth-shared";
import {
  BOUNCE_MAILBOX_CLIENT_SECRET_KEY,
  BOUNCE_MAILBOX_CREDENTIAL_KEYS,
  BOUNCE_MAILBOX_DEFAULTS,
  BOUNCE_MAILBOX_PASSWORD_KEY,
  BOUNCE_MAILBOX_PENDING_SIGN_IN_KEY,
  BOUNCE_MAILBOX_PROVIDER,
  BOUNCE_MAILBOX_REFRESH_TOKEN_KEY,
  BOUNCE_MAILBOX_SETTINGS_ID,
  type BounceMailboxDraft,
  type BounceMailboxSecretState,
  type BounceMailboxStatus,
} from "./bounce-mailbox-settings-shared";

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
 * The stored draft, or null while no mailbox is named. A Google or Microsoft
 * mailbox reads the provider's own server, whatever the row says, so a
 * server written by anything else is never where its token is sent.
 */
function storedDraft(row: BounceMailboxSettings | null): BounceMailboxDraft | null {
  if (!row?.username) return null;
  const folder = row.folder ?? BOUNCE_MAILBOX_DEFAULTS.folder;
  if (row.signIn !== "PASSWORD") return { ...BOUNCE_MAILBOX_OAUTH_IMAP[row.signIn], username: row.username, folder };
  if (!row.host || !row.port || !row.tls) return null;
  return { host: row.host, port: row.port, tls: row.tls, username: row.username, folder };
}

function secretState(...resolutions: CredentialResolution[]): BounceMailboxSecretState {
  if (resolutions.some((resolution) => resolution.status === "needs_reentry")) return "needs-reentry";
  return resolutions.every((resolution) => resolution.status === "configured") ? "set" : "not-set";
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
  const [row, secrets] = await Promise.all([
    prisma.bounceMailboxSettings.findUnique({ where: { id: BOUNCE_MAILBOX_SETTINGS_ID } }),
    readBounceMailboxSecrets(prisma),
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
    lastCheckedAt: row?.lastCheckedAt?.toISOString() ?? null,
    lastCheckOutcome: row?.lastCheckOutcome ?? null,
    lastBouncesApplied: row?.lastBouncesApplied ?? null,
    nonBounceMessagesSeen: row?.nonBounceMessagesSeen ?? 0,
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
export type BounceMailboxSaveResult = { changedFields: string[]; passwordReplaced: boolean; readPositionReset: boolean };

/**
 * Save a validated draft and, when given, a new password, as one transaction
 * with its audit row. The password is required when no readable one is stored
 * or the server or user name changed. A new server, user name or folder is a
 * different mailbox, so the read position, the last check and the count of
 * messages that were not bounce reports are cleared, and the job reads that
 * mailbox from its start.
 *
 * The write is claimed on the server and user name it read: a save racing
 * another that moved the server would otherwise put this save's old server
 * back beside the other save's new password. The loser changes nothing and
 * throws `BounceMailboxChangedError`.
 */
export async function saveBounceMailboxSettings(params: {
  draft: BounceMailboxDraft;
  password: string | null;
  actor: AdminActor;
  request?: CredentialRequestContext;
}): Promise<BounceMailboxSaveResult> {
  const { draft, password, actor } = params;
  return withCredentialTransaction([BOUNCE_MAILBOX_PROVIDER], async (tx) => {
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
    if (row) {
      const { count } = await tx.bounceMailboxSettings.updateMany({
        where: { id: BOUNCE_MAILBOX_SETTINGS_ID, host: row.host, username: row.username, signIn: row.signIn },
        data,
      });
      if (count !== 1) throw new BounceMailboxChangedError();
    } else {
      // A racing first save makes this create fail on the primary key.
      await tx.bounceMailboxSettings.create({ data: { id: BOUNCE_MAILBOX_SETTINGS_ID, ...data } }).catch((error: unknown) => {
        if (isPrismaUniqueConstraintError(error)) throw new BounceMailboxChangedError();
        throw error;
      });
    }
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
          (password !== null ? "; password replaced" : ""),
      },
      tx,
    );
    return { changedFields, passwordReplaced: password !== null, readPositionReset };
  });
}

/**
 * Stop reading bounces: the settings row and every stored secret (the
 * password, or a Google or Microsoft sign-in, finished or not) go together,
 * with an audit row. The provider's own grant is revoked by the club at the
 * provider; the guide says where.
 */
export async function turnOffBounceMailbox(params: { actor: AdminActor; request?: CredentialRequestContext }): Promise<void> {
  await withCredentialTransaction([BOUNCE_MAILBOX_PROVIDER], async (tx) => {
    // The settings row first, then the password, the order a save takes them
    // in, so a save and a turn-off cannot deadlock.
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
      },
      tx,
    );
  });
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
  | { state: "secret-unreadable"; mailbox: BounceMailboxDraft }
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
  const mailbox = storedDraft(row);
  if (!row || !mailbox) return { state: "not-configured" };
  const position = { uidValidity: row.uidValidity, lastSeenUid: row.lastSeenUid };

  if (row.signIn === "PASSWORD") {
    const { password } = secrets;
    if (password.status === "not_configured") return { state: "not-configured" };
    if (password.status === "needs_reentry") return { state: "secret-unreadable", mailbox };
    return { state: "ready", connection: { ...mailbox, ...position, auth: { kind: "password", password: password.value } } };
  }

  const { clientSecret, refreshToken } = secrets;
  if (!row.oauthClientId || clientSecret.status === "not_configured" || refreshToken.status === "not_configured") {
    return { state: "not-configured" };
  }
  if (clientSecret.status === "needs_reentry" || refreshToken.status === "needs_reentry") {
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
  for (const key of [BOUNCE_MAILBOX_CLIENT_SECRET_KEY, BOUNCE_MAILBOX_REFRESH_TOKEN_KEY, BOUNCE_MAILBOX_PENDING_SIGN_IN_KEY]) {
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
 * read: if an admin named another mailbox meanwhile, that save's fresh start
 * wins and this run's record is dropped.
 *
 * The position and the count of messages that were not bounce reports move
 * together, in one write claimed on the position the run started from. A
 * message is therefore counted once: a run that stopped part-way saves the
 * count with how far it got, and of two runs that read the same messages only
 * the first moves either. A folder whose UIDVALIDITY changed is read again
 * from its start, so its count starts again with it.
 */
export async function recordBounceMailboxCheck(params: {
  mailbox: Pick<BounceMailboxDraft, "host" | "username" | "folder">;
  checkedAt: Date;
  outcome: BounceMailboxCheckOutcome;
  bouncesApplied: number | null;
  progress?: BounceMailboxReadProgress;
}): Promise<boolean> {
  const mailbox = {
    id: BOUNCE_MAILBOX_SETTINGS_ID,
    host: params.mailbox.host,
    username: params.mailbox.username,
    folder: params.mailbox.folder,
  };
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
