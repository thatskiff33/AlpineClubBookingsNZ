import "server-only";

import { lookup } from "node:dns/promises";
import { ImapFlow, type ImapFlowError } from "imapflow";
import type { BounceMailboxCheckOutcome } from "@prisma/client";

import { isBlockedDestinationHost } from "@/lib/private-destination-hosts";
import type { BounceMailboxConnection } from "./bounce-mailbox-config";
import { isDeliveryStatusReportHeaders } from "./delivery-status-notification";

/**
 * #5517: THE ONE CONNECTION TO THE CLUB'S BOUNCE MAILBOX, over IMAP
 * (`INV-INT-045`). The job sees only `BounceMailboxSession`, so it is tested
 * without a mail server; this module is the IMAP behind it.
 *
 * What the connection may do, and nothing more:
 * - TLS always: from the first byte, or a STARTTLS upgrade the server must
 *   offer (`doSTARTTLS: true`), so the password never crosses in cleartext.
 *   The server's certificate is checked against the name the club gave.
 * - Only a public server: the name is resolved here, refused if any address
 *   it gives is loopback or private, and the connection goes to the address
 *   checked, so a name that later re-resolves cannot redirect it.
 * - The folder is opened READ-ONLY (IMAP `EXAMINE`) and every fetch is a
 *   `BODY.PEEK`, so nothing in the mailbox changes, not even the read flag:
 *   the job leaves every message where it found it, and remembers where it got
 *   to instead (`BounceMailboxSettings.lastSeenUid`).
 * - Of a message it reads the headers first, and its body only when they say
 *   it is a delivery status notification, and then at most the first bytes
 *   the caller asks for. Other mail in the mailbox is never opened.
 * - Every wait and every response is bounded, so a slow or hostile server can
 *   hold the job for minutes at most and cannot make it buffer without limit.
 */

/** What the job may ask of an open mailbox. */
export interface BounceMailboxSession {
  /** The folder's UIDVALIDITY: when it changes, earlier UIDs mean nothing. */
  readonly uidValidity: bigint;
  /** The UIDs of messages after `afterUid`, oldest first, at most `limit`. */
  uidsAfter(afterUid: bigint, limit: number): Promise<bigint[]>;
  /** Which of these messages are delivery status notifications, by their headers alone. */
  deliveryReports(uids: readonly bigint[]): Promise<Set<bigint>>;
  /** The first `maxBytes` of one message, or null when it is gone. */
  source(uid: bigint, maxBytes: number): Promise<Buffer | null>;
  close(): Promise<void>;
}

export type OpenBounceMailbox = (connection: BounceMailboxConnection) => Promise<BounceMailboxSession>;

/** The mailbox could not be opened; `outcome` says why, in the app's own words. */
export class BounceMailboxOpenError extends Error {
  constructor(readonly outcome: Exclude<BounceMailboxCheckOutcome, "OK">) {
    super(`The bounce mailbox could not be opened: ${outcome}`);
    this.name = "BounceMailboxOpenError";
  }
}

const KIB = 1024;
const MIB = 1024 * KIB;

/** Bounds on the connection, well above a DSN's size and a SEARCH answer for a large folder. */
const IMAP_LIMITS = {
  connectionTimeout: 30_000,
  greetingTimeout: 15_000,
  socketTimeout: 60_000,
  maxLineLength: 4 * MIB,
  maxLiteralSize: 1 * MIB,
  maxResponseSize: 8 * MIB,
  maxResponseTokens: 200_000,
} as const;

/** How a failed connect or sign-in reads on the admin screen. Never the server's own text. */
function connectOutcome(error: unknown): Exclude<BounceMailboxCheckOutcome, "OK"> {
  const imapError = error as ImapFlowError | null;
  if (imapError?.authenticationFailed || imapError?.serverResponseCode === "AUTHENTICATIONFAILED") return "SIGN_IN_FAILED";
  return "UNREACHABLE";
}

/** A public address the server's name resolves to, or null when it resolves to none or to any private one. */
async function publicAddressOf(host: string): Promise<string | null> {
  try {
    const addresses = await lookup(host, { all: true, verbatim: true });
    if (addresses.length === 0 || addresses.some(({ address }) => isBlockedDestinationHost(address))) return null;
    return addresses[0].address;
  } catch {
    return null;
  }
}

export const openBounceMailbox: OpenBounceMailbox = async (connection) => {
  const address = await publicAddressOf(connection.host);
  if (!address) throw new BounceMailboxOpenError("UNREACHABLE");
  const client = new ImapFlow({
    host: address,
    servername: connection.host,
    port: connection.port,
    secure: connection.tls === "IMPLICIT",
    doSTARTTLS: connection.tls === "STARTTLS" ? true : undefined,
    tls: { minVersion: "TLSv1.2" },
    auth: { user: connection.username, pass: connection.password },
    // Its own logger would write protocol lines, which carry mail headers.
    logger: false,
    disableAutoIdle: true,
    ...IMAP_LIMITS,
  });
  // A socket error after connect is surfaced by the command it breaks; an
  // unhandled 'error' event would otherwise crash the process.
  client.on("error", () => undefined);

  try {
    await client.connect();
  } catch (error) {
    client.close();
    throw new BounceMailboxOpenError(connectOutcome(error));
  }

  let uidValidity: bigint;
  try {
    const mailbox = await client.mailboxOpen(connection.folder, { readOnly: true });
    uidValidity = mailbox.uidValidity;
  } catch (error) {
    await client.logout().catch(() => client.close());
    throw new BounceMailboxOpenError((error as ImapFlowError | null)?.mailboxMissing ? "FOLDER_NOT_FOUND" : "FAILED");
  }

  return {
    uidValidity,
    async uidsAfter(afterUid, limit) {
      const found = await client.search({ uid: `${afterUid + 1n}:*` }, { uid: true });
      // `n:*` always includes the newest message, even when its UID is below n.
      return (found || [])
        .map((uid) => BigInt(uid))
        .filter((uid) => uid > afterUid)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .slice(0, limit);
    },
    async deliveryReports(uids) {
      const reports = new Set<bigint>();
      if (uids.length === 0) return reports;
      for await (const message of client.fetch(uids.join(","), { uid: true, headers: ["content-type"] }, { uid: true })) {
        if (message.headers && isDeliveryStatusReportHeaders(message.headers)) reports.add(BigInt(message.uid));
      }
      return reports;
    },
    async source(uid, maxBytes) {
      const message = await client.fetchOne(String(uid), { uid: true, source: { start: 0, maxLength: maxBytes } }, { uid: true });
      return message ? (message.source ?? null) : null;
    },
    async close() {
      await client.logout().catch(() => client.close());
    },
  };
};
