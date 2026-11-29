import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #5517 (INV-INT-045): what the IMAP connection to the bounce mailbox is
 * allowed to do, against a stand-in for the IMAP library: TLS only, a public
 * server only, the folder opened read-only, bodies fetched only for delivery
 * reports, and failures read into the app's own words.
 */

vi.mock("server-only", () => ({}));

const imap = vi.hoisted(() => ({
  options: null as Record<string, unknown> | null,
  connect: vi.fn(),
  mailboxOpen: vi.fn(),
  search: vi.fn(),
  fetch: vi.fn(),
  fetchOne: vi.fn(),
  logout: vi.fn(),
  close: vi.fn(),
}));
const dns = vi.hoisted(() => ({ lookup: vi.fn() }));

vi.mock("node:dns/promises", () => ({ lookup: dns.lookup }));
vi.mock("imapflow", () => ({
  ImapFlow: class {
    constructor(options: Record<string, unknown>) {
      imap.options = options;
    }
    on() {}
    connect = imap.connect;
    mailboxOpen = imap.mailboxOpen;
    search = imap.search;
    fetch = imap.fetch;
    fetchOne = imap.fetchOne;
    logout = imap.logout;
    close = imap.close;
  },
}));

const { BounceMailboxOpenError, openBounceMailbox } = await import("../bounce-mailbox-reader");

const CONNECTION = {
  host: "mail.club.example.org",
  port: 993,
  tls: "IMPLICIT" as const,
  username: "bounces@club.example.org",
  folder: "INBOX",
  password: "secret",
  uidValidity: null,
  lastSeenUid: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  imap.options = null;
  dns.lookup.mockResolvedValue([{ address: "203.0.113.25", family: 4 }]);
  imap.connect.mockResolvedValue(undefined);
  imap.mailboxOpen.mockResolvedValue({ uidValidity: 77n });
  imap.logout.mockResolvedValue(undefined);
});

describe("openBounceMailbox", () => {
  it("connects over TLS to the address it checked, verifying the certificate against the club's server name", async () => {
    await openBounceMailbox(CONNECTION);
    expect(imap.options).toMatchObject({
      host: "203.0.113.25",
      servername: "mail.club.example.org",
      port: 993,
      secure: true,
      auth: { user: "bounces@club.example.org", pass: "secret" },
      logger: false,
    });
    expect(imap.options?.tls).not.toHaveProperty("rejectUnauthorized", false);
  });

  it("insists on the STARTTLS upgrade when the club chose it, so the password never goes in cleartext", async () => {
    await openBounceMailbox({ ...CONNECTION, port: 143, tls: "STARTTLS" });
    expect(imap.options).toMatchObject({ secure: false, doSTARTTLS: true });
  });

  it("opens the folder read-only", async () => {
    const session = await openBounceMailbox(CONNECTION);
    expect(imap.mailboxOpen).toHaveBeenCalledWith("INBOX", { readOnly: true });
    expect(session.uidValidity).toBe(77n);
  });

  it.each([
    ["a loopback address", [{ address: "127.0.0.1", family: 4 }]],
    ["a private address among public ones", [{ address: "203.0.113.25", family: 4 }, { address: "10.0.0.8", family: 4 }]],
    ["no address", []],
  ])("refuses a server name that resolves to %s, before connecting", async (_label, addresses) => {
    dns.lookup.mockResolvedValue(addresses);
    await expect(openBounceMailbox(CONNECTION)).rejects.toMatchObject({ outcome: "UNREACHABLE" });
    expect(imap.options).toBeNull();
  });

  it("reads a refused sign-in as SIGN_IN_FAILED and anything else on connect as UNREACHABLE", async () => {
    imap.connect.mockRejectedValueOnce(Object.assign(new Error("server said no"), { authenticationFailed: true }));
    await expect(openBounceMailbox(CONNECTION)).rejects.toEqual(new BounceMailboxOpenError("SIGN_IN_FAILED"));
    imap.connect.mockRejectedValueOnce(Object.assign(new Error("timeout"), { code: "CONNECT_TIMEOUT" }));
    await expect(openBounceMailbox(CONNECTION)).rejects.toEqual(new BounceMailboxOpenError("UNREACHABLE"));
  });

  it("reads a missing folder as FOLDER_NOT_FOUND, and signs out", async () => {
    imap.mailboxOpen.mockRejectedValueOnce(Object.assign(new Error("no such folder"), { mailboxMissing: true }));
    await expect(openBounceMailbox(CONNECTION)).rejects.toEqual(new BounceMailboxOpenError("FOLDER_NOT_FOUND"));
    expect(imap.logout).toHaveBeenCalled();
  });
});

describe("a bounce mailbox session", () => {
  it("lists only UIDs after the given one, oldest first and capped, though the server's n:* answer includes the newest", async () => {
    imap.search.mockResolvedValue([12, 9, 10, 11]);
    const session = await openBounceMailbox(CONNECTION);
    await expect(session.uidsAfter(10n, 1)).resolves.toEqual([11n]);
    await expect(session.uidsAfter(12n, 5)).resolves.toEqual([]);
    expect(imap.search).toHaveBeenCalledWith({ uid: "11:*" }, { uid: true });
  });

  it("tells delivery reports apart by their content type header alone", async () => {
    imap.fetch.mockImplementation(async function* () {
      yield { uid: 11, headers: Buffer.from("Content-Type: multipart/report; report-type=delivery-status;\r\n boundary=x\r\n\r\n") };
      yield { uid: 12, headers: Buffer.from("Content-Type: text/plain\r\n\r\n") };
    });
    const session = await openBounceMailbox(CONNECTION);
    await expect(session.deliveryReports([11n, 12n])).resolves.toEqual(new Set([11n]));
    expect(imap.fetch).toHaveBeenCalledWith("11,12", { uid: true, headers: ["content-type"] }, { uid: true });
  });

  it("fetches at most the bytes asked for of one message", async () => {
    imap.fetchOne.mockResolvedValue({ uid: 11, source: Buffer.from("raw") });
    const session = await openBounceMailbox(CONNECTION);
    await expect(session.source(11n, 1024)).resolves.toEqual(Buffer.from("raw"));
    expect(imap.fetchOne).toHaveBeenCalledWith("11", { uid: true, source: { start: 0, maxLength: 1024 } }, { uid: true });
  });
});
