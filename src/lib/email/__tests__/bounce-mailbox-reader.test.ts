import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #5517 (INV-INT-048): what the IMAP connection to the bounce mailbox is
 * allowed to do, against a stand-in for the IMAP library: TLS only, a public
 * server only, bodies fetched only for delivery reports, the read flag on one
 * named message as the only change it can make, and failures read into the
 * app's own words.
 */

vi.mock("server-only", () => ({}));

const imap = vi.hoisted(() => ({
  options: null as Record<string, unknown> | null,
  connect: vi.fn(),
  mailboxOpen: vi.fn(),
  search: vi.fn(),
  fetch: vi.fn(),
  fetchOne: vi.fn(),
  messageFlagsAdd: vi.fn(),
  // What the connection must never use: any other way to change a message.
  otherChanges: vi.fn(),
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
    messageFlagsAdd = imap.messageFlagsAdd;
    messageFlagsSet = imap.otherChanges;
    messageFlagsRemove = imap.otherChanges;
    messageDelete = imap.otherChanges;
    messageMove = imap.otherChanges;
    messageCopy = imap.otherChanges;
    append = imap.otherChanges;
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
  secret: { kind: "password" as const, password: "secret" },
};

const OPTIONS = { sessionDeadlineMs: 180_000 };

beforeEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  imap.options = null;
  dns.lookup.mockResolvedValue([{ address: "203.0.113.25", family: 4 }]);
  imap.connect.mockResolvedValue(undefined);
  imap.mailboxOpen.mockResolvedValue({ uidValidity: 77n });
  imap.logout.mockResolvedValue(undefined);
});

describe("openBounceMailbox", () => {
  it("connects over TLS to the address it checked, verifying the certificate against the club's server name", async () => {
    await openBounceMailbox(CONNECTION, OPTIONS);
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

  it("signs in to a Google or Microsoft mailbox with the access token, never a password (#5518)", async () => {
    await openBounceMailbox(
      { ...CONNECTION, host: "imap.gmail.com", secret: { kind: "access-token", accessToken: "access-1" } },
      OPTIONS,
    );
    expect(imap.options).toMatchObject({ servername: "imap.gmail.com", secure: true });
    expect(imap.options?.auth).toEqual({ user: "bounces@club.example.org", accessToken: "access-1" });
  });

  it("refuses a TLS version older than 1.2, whichever way the connection is encrypted", async () => {
    await openBounceMailbox(CONNECTION, OPTIONS);
    expect(imap.options?.tls).toEqual({ minVersion: "TLSv1.2" });
    await openBounceMailbox({ ...CONNECTION, port: 143, tls: "STARTTLS" }, OPTIONS);
    expect(imap.options?.tls).toEqual({ minVersion: "TLSv1.2" });
  });

  it("insists on the STARTTLS upgrade when the club chose it, so the password never goes in cleartext", async () => {
    await openBounceMailbox({ ...CONNECTION, port: 143, tls: "STARTTLS" }, OPTIONS);
    expect(imap.options).toMatchObject({ secure: false, doSTARTTLS: true });
  });

  it("opens the folder so a handled bounce report can be marked as read", async () => {
    const session = await openBounceMailbox(CONNECTION, OPTIONS);
    expect(imap.mailboxOpen).toHaveBeenCalledWith("INBOX", { readOnly: false });
    expect(session.uidValidity).toBe(77n);
  });

  it("connects to the IPv4 address when the name has both, as a container without IPv6 needs", async () => {
    dns.lookup.mockResolvedValue([
      { address: "2400:cb00::25", family: 6 },
      { address: "203.0.113.25", family: 4 },
    ]);
    await openBounceMailbox(CONNECTION, OPTIONS);
    expect(imap.options).toMatchObject({ host: "203.0.113.25" });
  });

  it.each([
    ["a loopback address", [{ address: "127.0.0.1", family: 4 }]],
    ["a private address among public ones", [{ address: "203.0.113.25", family: 4 }, { address: "10.0.0.8", family: 4 }]],
    ["no address", []],
    ["IPv6 loopback", [{ address: "::1", family: 6 }]],
    ["a NAT64 address wrapping loopback", [{ address: "64:ff9b::7f00:1", family: 6 }]],
    ["a 6to4 address wrapping loopback", [{ address: "2002:7f00:1::1", family: 6 }]],
    ["a Teredo address", [{ address: "2001:0:4136:e378::1", family: 6 }]],
    ["an IPv4-compatible private address", [{ address: "::a00:1", family: 6 }]],
    ["a site-local address", [{ address: "fec0::1", family: 6 }]],
    ["a unique-local address", [{ address: "fd00::1", family: 6 }]],
  ])("refuses a server name that resolves to %s, before connecting", async (_label, addresses) => {
    dns.lookup.mockResolvedValue(addresses);
    await expect(openBounceMailbox(CONNECTION, OPTIONS)).rejects.toMatchObject({ outcome: "UNREACHABLE" });
    expect(imap.options).toBeNull();
  });

  it("reads a refused sign-in as SIGN_IN_FAILED and anything else on connect as UNREACHABLE", async () => {
    imap.connect.mockRejectedValueOnce(Object.assign(new Error("server said no"), { authenticationFailed: true }));
    await expect(openBounceMailbox(CONNECTION, OPTIONS)).rejects.toEqual(new BounceMailboxOpenError("SIGN_IN_FAILED"));
    imap.connect.mockRejectedValueOnce(Object.assign(new Error("timeout"), { code: "CONNECT_TIMEOUT" }));
    await expect(openBounceMailbox(CONNECTION, OPTIONS)).rejects.toEqual(new BounceMailboxOpenError("UNREACHABLE"));
  });

  it("closes the connection at the session deadline, whatever is in flight", async () => {
    vi.useFakeTimers();
    await openBounceMailbox(CONNECTION, OPTIONS);
    expect(imap.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(OPTIONS.sessionDeadlineMs);
    expect(imap.close).toHaveBeenCalled();
  });

  it("stops the deadline once the session signs out", async () => {
    vi.useFakeTimers();
    const session = await openBounceMailbox(CONNECTION, OPTIONS);
    await session.close();
    vi.advanceTimersByTime(OPTIONS.sessionDeadlineMs);
    expect(imap.logout).toHaveBeenCalled();
    expect(imap.close).not.toHaveBeenCalled();
  });

  it("reads a missing folder as FOLDER_NOT_FOUND, and signs out", async () => {
    imap.mailboxOpen.mockRejectedValueOnce(Object.assign(new Error("no such folder"), { mailboxMissing: true }));
    await expect(openBounceMailbox(CONNECTION, OPTIONS)).rejects.toEqual(new BounceMailboxOpenError("FOLDER_NOT_FOUND"));
    expect(imap.logout).toHaveBeenCalled();
  });
});

describe("a bounce mailbox session", () => {
  it("lists only UIDs after the given one, oldest first and capped, though the server's n:* answer includes the newest", async () => {
    imap.search.mockResolvedValue([12, 9, 10, 11]);
    const session = await openBounceMailbox(CONNECTION, OPTIONS);
    const since = new Date("2026-06-01T00:00:00.000Z");
    await expect(session.uidsAfter(10n, 1, since)).resolves.toEqual([11n]);
    await expect(session.uidsAfter(12n, 5, since)).resolves.toEqual([]);
    expect(imap.search).toHaveBeenCalledWith({ uid: "11:*", since }, { uid: true });
  });

  it("tells delivery reports apart by their content type header alone", async () => {
    imap.fetch.mockImplementation(async function* () {
      yield { uid: 11, headers: Buffer.from("Content-Type: multipart/report; report-type=delivery-status;\r\n boundary=x\r\n\r\n") };
      yield { uid: 12, headers: Buffer.from("Content-Type: text/plain\r\n\r\n") };
    });
    const session = await openBounceMailbox(CONNECTION, OPTIONS);
    await expect(session.deliveryReports([11n, 12n])).resolves.toEqual(new Set([11n]));
    expect(imap.fetch).toHaveBeenCalledWith("11,12", { uid: true, headers: ["content-type"] }, { uid: true });
  });

  it("fetches at most the bytes asked for of one message", async () => {
    imap.fetchOne.mockResolvedValue({ uid: 11, source: Buffer.from("raw") });
    const session = await openBounceMailbox(CONNECTION, OPTIONS);
    await expect(session.source(11n, 1024)).resolves.toEqual(Buffer.from("raw"));
    expect(imap.fetchOne).toHaveBeenCalledWith("11", { uid: true, source: { start: 0, maxLength: 1024 } }, { uid: true });
  });

  it("marks only the one message it is asked to as read, adding that flag and no other", async () => {
    imap.messageFlagsAdd.mockResolvedValue(true);
    const session = await openBounceMailbox(CONNECTION, OPTIONS);
    await expect(session.markSeen(11n)).resolves.toBe(true);
    expect(imap.messageFlagsAdd).toHaveBeenCalledTimes(1);
    expect(imap.messageFlagsAdd).toHaveBeenCalledWith("11", ["\\Seen"], { uid: true, silent: true });
    expect(imap.otherChanges).not.toHaveBeenCalled();
  });

  it("says so, without failing, when the server will not set the flag", async () => {
    imap.messageFlagsAdd.mockResolvedValue(false);
    const session = await openBounceMailbox(CONNECTION, OPTIONS);
    await expect(session.markSeen(11n)).resolves.toBe(false);
  });

  it("changes nothing in the mailbox by listing or reading: other mail keeps the flags it had", async () => {
    imap.search.mockResolvedValue([11, 12]);
    imap.fetch.mockReturnValue(
      (async function* () {
        yield { uid: 11, headers: Buffer.from("Content-Type: multipart/report; report-type=delivery-status; boundary=b\r\n\r\n") };
        yield { uid: 12, headers: Buffer.from("Content-Type: text/plain\r\n\r\n") };
      })(),
    );
    imap.fetchOne.mockResolvedValue({ uid: 11, source: Buffer.from("raw") });
    const session = await openBounceMailbox(CONNECTION, OPTIONS);
    await session.uidsAfter(0n, 10, new Date("2026-06-01T00:00:00.000Z"));
    await session.deliveryReports([11n, 12n]);
    await session.source(11n, 1024);
    await session.close();
    expect(imap.messageFlagsAdd).not.toHaveBeenCalled();
    expect(imap.otherChanges).not.toHaveBeenCalled();
  });
});
