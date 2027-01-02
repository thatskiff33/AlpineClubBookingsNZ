/**
 * The member-money trial run's command (#4521, Ledger M9): where it may run, and which of its two parts each option
 * tries. The parts are stubs here; `member-money-back-post*.test.ts` prove what each decides.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PrismaClient } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ role: "NON_PRODUCTION", bookings: vi.fn(), bills: vi.fn(), otherOrganisation: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/environment-role", () => ({ resolveEnvironmentRole: async () => ({ role: h.role }) }));
vi.mock("@/lib/club-format-settings", async (original) => ({ ...(await original<object>()), getClubFormat: async () => (await import("./support/club-format-fixture")).CLUB_FORMAT_TEST }));
vi.mock("@/lib/member-money-back-post", async (original) => ({ ...(await original<object>()), runMemberMoneyTrial: h.bookings }));
vi.mock("@/lib/member-money-back-post-subscriptions", async (original) => ({ ...(await original<object>()), runMembershipTrial: h.bills, refuseAnotherOrganisationsFile: h.otherOrganisation }));

import { trialRunCommand } from "@/lib/member-money-back-post-command";
import type { MembershipOutcome } from "@/lib/member-money-back-post-subscriptions-report";

// Built, not quoted: a made-up password in an address reads as a real one to the secret scan.
const COPY = `postgresql://postgres:${["made", "up"].join("-")}@127.0.0.1:55443/postgres`;
/** Who this database knows, and who of them has account credit. */
const client = {
  member: { findMany: async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.filter((id) => ["sam", "kim"].includes(id)).map((id) => ({ id })) },
  memberCredit: { findMany: async ({ where }: { where: { memberId: { in: string[] } } }) => where.memberId.in.filter((id) => id === "sam").map((memberId) => ({ memberId })) },
} as unknown as PrismaClient;

let folder: string;
let printed: string[];
beforeEach(() => {
  vi.clearAllMocks();
  h.role = "NON_PRODUCTION";
  folder = mkdtempSync(join(tmpdir(), "back-post-"));
  printed = [];
  h.bookings.mockResolvedValue({ outcomes: [], locks: [], acknowledgementsNotFound: [] });
  h.bills.mockResolvedValue({ outcomes: [], invoicesReadAt: null, locks: [] });
  writeFileSync(join(folder, "invoices.json"), JSON.stringify({ version: 1, tenantId: "tenant-1", yearEndMonth: 3, invoices: {} }));
  writeFileSync(join(folder, "signed.json"), "[]");
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const run = (...argv: string[]) => typed("--copy-database", "127.0.0.1:55443/postgres", ...argv);
const typed = (...argv: string[]) => trialRunCommand({ argv: argv.map((arg) => (arg.endsWith(".json") ? join(folder, arg) : arg)), databaseUrl: COPY, folder, client, print: (text) => { printed.push(text); } });
/** What each part was asked to try; null where it was not run. */
const asked = () => {
  const [bookings, bills] = [h.bookings.mock.calls[0]?.[0], h.bills.mock.calls[0]?.[0]];
  return {
    bookings: bookings ? { bookingIds: bookings.bookingIds, memberIds: bookings.memberIds, limit: bookings.limit } : null,
    bills: bills ? { season: bills.seasonYear, memberIds: bills.memberIds, file: bills.invoices !== null } : null,
  };
};

describe("where it may run", () => {
  it.each(["PRODUCTION", "UNKNOWN"])("is refused where the installation's role is %s, before anything is tried", async (role) => {
    h.role = role;
    await expect(run()).rejects.toThrow("for a restored copy only");
    expect(asked()).toEqual({ bookings: null, bills: null });
    expect(printed).toEqual(["Target: host 127.0.0.1:55443, database postgres"]);
  });

  it("asks for the database by name where no settings file names one, and refuses another", async () => {
    await expect(typed()).rejects.toThrow("--copy-database <host>:<port>/<database>");
    await expect(typed("--copy-database", "127.0.0.1:55443/another")).rejects.toThrow("is not the database this would run on");
    expect(asked()).toEqual({ bookings: null, bills: null });
  });

  it("is refused on the database a live site's .env names, whatever role the shell gives", async () => {
    writeFileSync(join(folder, ".env"), `APP_ENVIRONMENT_ROLE=production\nDATABASE_URL=${COPY}\n`);
    await expect(run()).rejects.toThrow("declares the club's live site");
    expect(asked()).toEqual({ bookings: null, bills: null });
  });
});

describe("which parts each option tries", () => {
  const everything = { bookingIds: [], memberIds: [], limit: null };
  it.each<[string, string[], ReturnType<typeof asked>]>([
    ["nothing named: both, whole", [], { bookings: everything, bills: { season: null, memberIds: [], file: false } }],
    ["--read-xero: both, the bills from the file", ["--read-xero", "invoices.json"], { bookings: everything, bills: { season: null, memberIds: [], file: true } }],
    ["--booking: bookings only", ["--booking", "b-1", "--booking", "b-2"], { bookings: { bookingIds: ["b-1", "b-2"], memberIds: [], limit: null }, bills: null }],
    ["--limit: bookings only", ["--limit", "5"], { bookings: { ...everything, limit: 5 }, bills: null }],
    ["--season: that season's bills only", ["--season", "2025", "--read-xero", "invoices.json"], { bookings: null, bills: { season: 2025, memberIds: [], file: true } }],
    ["--member with credit: both", ["--member", "sam"], { bookings: { ...everything, memberIds: ["sam"] }, bills: { season: null, memberIds: ["sam"], file: false } }],
    ["--member with no credit: bills only, and never every booking", ["--member", "kim"], { bookings: null, bills: { season: null, memberIds: ["kim"], file: false } }],
    ["two members, one with credit: each where they have something", ["--member", "sam", "--member", "kim"], { bookings: { ...everything, memberIds: ["sam"] }, bills: { season: null, memberIds: ["sam", "kim"], file: false } }],
    ["--member with --read-xero", ["--member", "sam", "--read-xero", "invoices.json"], { bookings: { ...everything, memberIds: ["sam"] }, bills: { season: null, memberIds: ["sam"], file: true } }],
    ["--member with --acknowledged", ["--member", "sam", "--acknowledged", "signed.json"], { bookings: { ...everything, memberIds: ["sam"] }, bills: { season: null, memberIds: ["sam"], file: false } }],
    ["--member with --season: that member's bills of it", ["--member", "sam", "--season", "2025"], { bookings: null, bills: { season: 2025, memberIds: ["sam"], file: false } }],
    ["--member with --booking: the booking, then both parts of the member", ["--booking", "b-1", "--member", "kim", "--read-xero", "invoices.json"], { bookings: { bookingIds: ["b-1"], memberIds: [], limit: null }, bills: { season: null, memberIds: ["kim"], file: true } }],
  ])("%s", async (_name, argv, tried) => {
    expect(await run(...argv)).toBe(0);
    expect(asked()).toEqual(tried);
  });

  it.each([
    ["--limit with --booking", ["--limit", "5", "--booking", "b-1"]],
    ["--limit with --member", ["--limit", "5", "--member", "sam"]],
    ["--limit with --season", ["--limit", "5", "--season", "2025"]],
    ["--season with --booking", ["--season", "2025", "--booking", "b-1"]],
    ["--season with --acknowledged", ["--season", "2025", "--acknowledged", "signed.json"]],
    ["--read-xero with --booking alone", ["--read-xero", "invoices.json", "--booking", "b-1"]],
    ["--read-xero with --limit", ["--read-xero", "invoices.json", "--limit", "5"]],
  ])("refuses %s, which the chosen part would not read", async (_name, argv) => {
    await expect(run(...argv)).rejects.toThrow("Usage:");
    expect(asked()).toEqual({ bookings: null, bills: null });
  });

  it("says a member has no account credit, and refuses one this database does not know before anything is tried", async () => {
    await run("--member", "sam", "--member", "kim");
    expect(printed.at(-1)).toContain("Only a whole run, without --member, shows an old joining fee or bill left under a record that is gone");
    expect(printed.filter((line) => line.includes("no account credit"))).toEqual(["Member kim has no account credit, so there is none to try."]);
    vi.clearAllMocks();
    await expect(run("--member", "nobody")).rejects.toThrow("No member nobody in this database.");
    expect(asked()).toEqual({ bookings: null, bills: null });
  });

  it("ends 2 where either part needs a person, and --json holds both", async () => {
    h.bills.mockResolvedValue({ outcomes: [{ kind: "SEASON_ROW_WAITS", seasonYear: 2025, subscriptionId: "row", why: "MARKED_PAID_BY_HAND", xeroInvoiceIds: [] } satisfies MembershipOutcome], invoicesReadAt: null, locks: [] });
    expect(await run("--member", "sam", "--json")).toBe(2);
    expect(JSON.parse(printed.at(-1)!)).toMatchObject({ outcomes: [], membership: { outcomes: [{ kind: "SEASON_ROW_WAITS" }] } });
    h.bills.mockResolvedValue({ outcomes: [], invoicesReadAt: null, locks: [] });
    h.bookings.mockResolvedValue({ outcomes: [{ kind: "CREDIT_NOT_TRIED", memberId: "sam", reason: "LOCK_TIMEOUT", detail: "held" }], locks: [], acknowledgementsNotFound: [] });
    expect(await run("--member", "sam")).toBe(2);
  });
});
