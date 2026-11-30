import "server-only";

import type { BounceMailboxCheckOutcome, BounceMailboxSettings } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import type { CredentialActor, CredentialRequestContext } from "@/lib/integration-credential-actor";
import {
  deleteIntegrationCredentialInTransaction,
  readIntegrationCredentialRow,
  setIntegrationCredentialInTransaction,
  withCredentialTransaction,
} from "@/lib/integration-credentials";
import { prisma } from "@/lib/prisma";
import { isPrismaUniqueConstraintError } from "@/lib/prisma-errors";
import {
  BOUNCE_MAILBOX_DEFAULTS,
  BOUNCE_MAILBOX_PASSWORD_KEY,
  BOUNCE_MAILBOX_PROVIDER,
  BOUNCE_MAILBOX_SETTINGS_ID,
  type BounceMailboxDraft,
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
 */

type AdminActor = Extract<CredentialActor, { kind: "admin" }>;

/** The stored draft, or null while no mailbox is named. */
function storedDraft(row: BounceMailboxSettings | null): BounceMailboxDraft | null {
  if (!row?.host || !row.username || !row.port || !row.tls) return null;
  return { host: row.host, port: row.port, tls: row.tls, username: row.username, folder: row.folder ?? BOUNCE_MAILBOX_DEFAULTS.folder };
}

export async function getBounceMailboxStatus(): Promise<BounceMailboxStatus> {
  const [row, password] = await Promise.all([
    prisma.bounceMailboxSettings.findUnique({ where: { id: BOUNCE_MAILBOX_SETTINGS_ID } }),
    readIntegrationCredentialRow(prisma, BOUNCE_MAILBOX_PROVIDER, BOUNCE_MAILBOX_PASSWORD_KEY),
  ]);
  return {
    settings: storedDraft(row),
    password:
      password.status === "configured" ? "set" : password.status === "needs_reentry" ? "needs-reentry" : "not-set",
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
    const serverChanged = before?.host !== draft.host || before?.username !== draft.username;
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
      updatedByMemberId: actor.memberId,
      ...(readPositionReset ? { uidValidity: null, lastSeenUid: null, nonBounceMessagesSeen: 0 } : {}),
      ...(lastCheckCleared ? { lastCheckedAt: null, lastCheckOutcome: null, lastBouncesApplied: null } : {}),
    };
    if (row) {
      const { count } = await tx.bounceMailboxSettings.updateMany({
        where: { id: BOUNCE_MAILBOX_SETTINGS_ID, host: row.host, username: row.username },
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

/** Stop reading bounces: the settings row and the password go together, with an audit row. */
export async function turnOffBounceMailbox(params: { actor: AdminActor; request?: CredentialRequestContext }): Promise<void> {
  await withCredentialTransaction([BOUNCE_MAILBOX_PROVIDER], async (tx) => {
    // The settings row first, then the password, the order a save takes them
    // in, so a save and a turn-off cannot deadlock.
    await tx.bounceMailboxSettings.deleteMany({ where: { id: BOUNCE_MAILBOX_SETTINGS_ID } });
    await deleteIntegrationCredentialInTransaction({
      tx,
      provider: BOUNCE_MAILBOX_PROVIDER,
      key: BOUNCE_MAILBOX_PASSWORD_KEY,
      actor: params.actor,
      expect: { expect: "any" },
      request: params.request,
    });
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
        summary: "Turned off bounce mailbox reading and removed its password",
      },
      tx,
    );
  });
}

/** Everything the job needs to read the mailbox once. */
export type BounceMailboxConnection = BounceMailboxDraft & {
  password: string;
  /** Where the last run got to in this mailbox, or nulls when it has not read it yet. */
  uidValidity: bigint | null;
  lastSeenUid: bigint | null;
};

export type BounceMailboxResolution =
  | { state: "not-configured" }
  /** Settings are stored but the password cannot be decrypted (its key changed): an admin must enter it again. */
  | { state: "password-unreadable"; mailbox: BounceMailboxDraft }
  | { state: "ready"; connection: BounceMailboxConnection };

/**
 * The mailbox to read, from ONE snapshot of the settings and the password,
 * read through the database and never the credential cache, so a server and a
 * password saved together are read together.
 */
export async function resolveBounceMailboxConnection(): Promise<BounceMailboxResolution> {
  const [row, password] = await prisma.$transaction(
    async (tx) => [
      await tx.bounceMailboxSettings.findUnique({ where: { id: BOUNCE_MAILBOX_SETTINGS_ID } }),
      await readIntegrationCredentialRow(tx, BOUNCE_MAILBOX_PROVIDER, BOUNCE_MAILBOX_PASSWORD_KEY),
    ] as const,
    { isolationLevel: "RepeatableRead" },
  );
  const mailbox = storedDraft(row);
  if (!mailbox || password.status === "not_configured") return { state: "not-configured" };
  if (password.status === "needs_reentry") return { state: "password-unreadable", mailbox };
  return {
    state: "ready",
    connection: { ...mailbox, password: password.value, uidValidity: row?.uidValidity ?? null, lastSeenUid: row?.lastSeenUid ?? null },
  };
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
