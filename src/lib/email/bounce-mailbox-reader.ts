import "server-only";

import { lookup } from "node:dns/promises";
import { ImapFlow, type ImapFlowError } from "imapflow";
import type { BounceMailboxCheckOutcome } from "@prisma/client";

import { isBlockedDestinationHost } from "@/lib/private-destination-hosts";
import type { BounceMailboxDraft } from "./bounce-mailbox-settings-shared";
import { isDeliveryStatusReportHeaders } from "./delivery-status-notification";

/**
 * #5517: THE ONE CONNECTION TO THE CLUB'S BOUNCE MAILBOX, over IMAP
 * (`INV-INT-048`). The job sees only `BounceMailboxSession`, so it is tested
 * without a mail server; this module is the IMAP behind it.
 *
 * What the connection may do, and nothing more:
 * - TLS always: from the first byte, or a STARTTLS upgrade the server must
 *   offer (`doSTARTTLS: true`), so the password never crosses in cleartext.
 *   A Google or Microsoft mailbox (#5518) signs in with a short-lived OAuth
 *   access token instead of a password (SASL XOAUTH2 or OAUTHBEARER, which
 *   `imapflow` picks from what the server offers), to the provider's server.
 *   The server's certificate is checked against the name the club gave.
 * - Only a public server: the name is resolved here, refused if any address
 *   it gives is loopback or private (for IPv6, anything outside global
 *   unicast, and the 6to4 and Teredo ranges that carry an IPv4 address), and
 *   the connection goes to the address checked, IPv4 first, so a name that
 *   later re-resolves cannot redirect it.
 * - One change to the mailbox, and only one: `markSeen` adds the read flag
 *   (`\Seen`) to a single message, which the job asks for each bounce report
 *   it has handled (owner decision, 29 Nov 2026, #5517). The folder is opened
 *   read-write for that (IMAP `SELECT`), but every fetch is a `BODY.PEEK`, so
 *   reading flags nothing: other mail keeps the flags it had. Nothing is ever
 *   moved, deleted or otherwise flagged, and the job still remembers where it
 *   got to itself (`BounceMailboxSettings.lastSeenUid`).
 * - Of a message it reads the headers first, and its body only when they say
 *   it is a delivery status notification, and then at most the first bytes
 *   the caller asks for. Other mail in the mailbox is never opened.
 * - Every wait and every response is bounded, and the whole session has a
 *   deadline after which the connection is closed, so a slow or hostile
 *   server can hold the job for minutes at most and cannot make it buffer
 *   without limit.
 */

/** What the job may ask of an open mailbox. */
export interface BounceMailboxSession {
  /** The folder's UIDVALIDITY: when it changes, earlier UIDs mean nothing. */
  readonly uidValidity: bigint;
  /** The UIDs of messages after `afterUid` that arrived on or after `since`, oldest first, at most `limit`. */
  uidsAfter(afterUid: bigint, limit: number, since: Date): Promise<bigint[]>;
  /** Which of these messages are delivery status notifications, by their headers alone. */
  deliveryReports(uids: readonly bigint[]): Promise<Set<bigint>>;
  /** The first `maxBytes` of one message, or null when it is gone. */
  source(uid: bigint, maxBytes: number): Promise<Buffer | null>;
  /** Mark one message as read. False when the server would not, as for a user who may not set flags. */
  markSeen(uid: bigint): Promise<boolean>;
  close(): Promise<void>;
}

/** Where to sign in, and with what: the password, or an access token the job has just obtained. */
export type BounceMailboxLogin = BounceMailboxDraft & {
  secret: { kind: "password"; password: string } | { kind: "access-token"; accessToken: string };
};

export type OpenBounceMailbox = (
  connection: BounceMailboxLogin,
  options: {
    /** After this long the connection is closed, whatever is in flight; the pending call then fails. */
    sessionDeadlineMs: number;
  },
) => Promise<BounceMailboxSession>;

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

/** The eight 16-bit groups of an IPv6 address, or null when it is not one. */
function ipv6Groups(address: string): number[] | null {
  const halves = address.toLowerCase().split("::");
  if (halves.length > 2) return null;
  const toGroups = (part: string | undefined) => (part ? part.split(":") : []);
  const head = toGroups(halves[0]);
  const tail = toGroups(halves[1]);
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array<string>(Math.max(fill, 0)).fill("0"), ...tail];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.map((group) => parseInt(group, 16));
}

/**
 * True for an IPv6 address the job may connect to: global unicast
 * (2000::/3), but not 6to4 (2002::/16) or Teredo (2001::/32), whose embedded
 * IPv4 address could be a private one. Everything else, NAT64 and the
 * IPv4-compatible and site-local forms included, is refused, which is
 * stricter than `isBlockedDestinationHost` on purpose: this is where the
 * password is sent.
 */
function isPublicIpv6(address: string): boolean {
  const groups = ipv6Groups(address);
  const [first, second] = groups ?? [];
  if (first === undefined || second === undefined) return false;
  if (first < 0x2000 || first > 0x3fff) return false;
  return first !== 0x2002 && !(first === 0x2001 && second === 0);
}

/**
 * A public address the server's name resolves to, IPv4 first (the cron
 * container may have no IPv6 route), or null when it resolves to none or to
 * any private one.
 */
async function publicAddressOf(host: string): Promise<string | null> {
  try {
    const addresses = await lookup(host, { all: true, verbatim: true });
    const allowed = ({ address, family }: { address: string; family: number }) =>
      family === 6 ? isPublicIpv6(address) : !isBlockedDestinationHost(address);
    if (!addresses.every(allowed)) return null;
    return (addresses.find(({ family }) => family === 4) ?? addresses[0])?.address ?? null;
  } catch {
    return null;
  }
}

export const openBounceMailbox: OpenBounceMailbox = async (connection, { sessionDeadlineMs }) => {
  const address = await publicAddressOf(connection.host);
  if (!address) throw new BounceMailboxOpenError("UNREACHABLE");
  const client = new ImapFlow({
    host: address,
    servername: connection.host,
    port: connection.port,
    secure: connection.tls === "IMPLICIT",
    doSTARTTLS: connection.tls === "STARTTLS" ? true : undefined,
    tls: { minVersion: "TLSv1.2" },
    auth:
      connection.secret.kind === "password"
        ? { user: connection.username, pass: connection.secret.password }
        : { user: connection.username, accessToken: connection.secret.accessToken },
    // Its own logger would write protocol lines, which carry mail headers.
    logger: false,
    disableAutoIdle: true,
    ...IMAP_LIMITS,
  });
  // A socket error after connect is surfaced by the command it breaks; an
  // unhandled 'error' event would otherwise crash the process.
  client.on("error", () => undefined);
  const deadline = setTimeout(() => client.close(), sessionDeadlineMs);
  const signOut = async () => {
    try {
      await client.logout();
    } catch {
      client.close();
    } finally {
      clearTimeout(deadline);
    }
  };

  try {
    await client.connect();
  } catch (error) {
    clearTimeout(deadline);
    client.close();
    throw new BounceMailboxOpenError(connectOutcome(error));
  }

  let uidValidity: bigint;
  try {
    const mailbox = await client.mailboxOpen(connection.folder, { readOnly: false });
    uidValidity = mailbox.uidValidity;
  } catch (error) {
    await signOut();
    throw new BounceMailboxOpenError((error as ImapFlowError | null)?.mailboxMissing ? "FOLDER_NOT_FOUND" : "FAILED");
  }

  return {
    uidValidity,
    async uidsAfter(afterUid, limit, since) {
      const found = await client.search({ uid: `${afterUid + 1n}:*`, since }, { uid: true });
      // `n:*` always includes the newest message, even when its UID is below n.
      // A UID is a 32-bit number, so it sorts exactly as one.
      return (found || [])
        .sort((a, b) => a - b)
        .map((uid) => BigInt(uid))
        .filter((uid) => uid > afterUid)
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
    async markSeen(uid) {
      // `UID STORE <uid> +FLAGS.SILENT (\Seen)`: this message, this flag, added.
      return client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true, silent: true });
    },
    close: signOut,
  };
};
