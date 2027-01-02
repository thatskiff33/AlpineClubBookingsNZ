/**
 * The command that reads old membership invoices on the live site (#4521, Ledger M9 part 4a): which database it
 * takes, where it writes and for whom, and what it says at the end. The read is a stub here; what it asks Xero is
 * `old-membership-invoice-read.test.ts`.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PrismaClient } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ ids: [] as string[], read: vi.fn(), list: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/member-money-back-post-subscriptions", () => ({ listOldInvoiceIds: h.list }));
vi.mock("@/lib/old-membership-invoice-read", async (original) => ({ ...(await original<object>()), readOldInvoices: h.read }));

import { readOldInvoicesCommand } from "@/lib/old-membership-invoice-command";
import type { OldInvoiceFile, readOldInvoices } from "@/lib/old-membership-invoice-read";

// Built, not quoted: a made-up password in an address reads as a real one to the secret scan.
const PASSWORD = ["made", "up"].join("-");
const LIVE = `postgresql://tac:${PASSWORD}@postgres:5432/tacbookings`;
const READ_AT = "2027-01-02T03:04:05.000Z";
const fileOf = (states: Record<string, "read" | "not-read">): OldInvoiceFile => ({ version: 1, tenantId: "tenant-1", yearEndMonth: 3,
  invoices: Object.fromEntries(Object.entries(states).map(([id, state]) => [id, state === "read" ? { state, readAt: READ_AT, invoice: {} } : { state, readAt: READ_AT, reason: "Xero answered 500" }])) });

let root: string;
let repository: string;
let kept: string;
let printed: string[];
beforeEach(() => {
  vi.clearAllMocks();
  root = realpathSync(mkdtempSync(join(tmpdir(), "old-invoices-")));
  repository = join(root, "app");
  kept = join(root, "private");
  mkdirSync(join(repository, "docs"), { recursive: true });
  mkdirSync(kept, { mode: 0o700 });
  writeFileSync(join(repository, ".env"), `DATABASE_URL=${LIVE}\n`);
  printed = [];
  h.list.mockResolvedValue(["a", "b"]);
  answers({ a: "read", b: "read" });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The read ends `stopped` with these answers, saving them unless `saves` is false. */
function answers(states: Record<string, "read" | "not-read">, stopped: Awaited<ReturnType<typeof readOldInvoices>>["stopped"] = "done", saves = true) {
  h.read.mockImplementation(async ({ save }: Parameters<typeof readOldInvoices>[0]) => {
    const file = fileOf(states);
    if (saves) save(file);
    return { file, stopped, requests: 1 };
  });
}
const run = (argv: string[], databaseUrl = LIVE) => readOldInvoicesCommand({ argv, databaseUrl, folder: repository, repository, client: {} as PrismaClient, openSession: vi.fn(), print: (line) => { printed.push(line); } });
const out = () => join(kept, "old.json");
const untouched = () => {
  expect(h.list).not.toHaveBeenCalled();
  expect(h.read).not.toHaveBeenCalled();
};

describe("where it may run and write", () => {
  it("prints the database without its password, and is refused on any but the one the site's settings name, before anything is read", async () => {
    expect(await run(["--out", out()])).toBe(0);
    expect(printed[0]).toBe("Target: host postgres:5432, database tacbookings");
    expect(printed.join("\n")).not.toContain(PASSWORD);
    vi.clearAllMocks();
    await expect(run(["--out", out()], "postgresql://postgres:copy@127.0.0.1:55443/postgres")).rejects.toThrow("this is another one");
    untouched();
  });

  it("with no .env, as in a container, runs only on the database it was told is the site's", async () => {
    rmSync(join(repository, ".env"));
    await expect(run(["--out", out()])).rejects.toThrow("--site-database");
    await expect(run(["--out", out(), "--site-database", "postgres:5432/other"])).rejects.toThrow("this is another one");
    untouched();
    expect(await run(["--out", out(), "--site-database", "postgres:5432/tacbookings"])).toBe(0);
  });

  it("refuses a path inside the repository, however it is written, and a folder that is not there", async () => {
    symlinkSync(join(repository, "docs"), join(root, "looks-outside"));
    for (const path of ["old.json", "docs/old.json", join(repository, "old.json"), join(kept, "..", "app", "old.json"), join(root, "looks-outside", "old.json")]) {
      await expect(run(["--out", path]), path).rejects.toThrow("inside the repository");
    }
    await expect(run(["--out", join(root, "nowhere", "old.json")])).rejects.toThrow("There is no folder");
    untouched();
    // A folder beside it whose name only begins like a way out is outside all the same.
    mkdirSync(join(root, "app-private"));
    expect(await run(["--out", "../app-private/old.json"])).toBe(0);
    expect(existsSync(join(root, "app-private", "old.json"))).toBe(true);
  });

  it("writes the file for its owner alone, even over one that was open to others, and leaves no draft", async () => {
    writeFileSync(out(), JSON.stringify(fileOf({})), { mode: 0o644 });
    writeFileSync(`${out()}.part`, "left by a stopped run", { mode: 0o666 });
    await run(["--out", out()]);
    expect(statSync(out()).mode & 0o777).toBe(0o600);
    expect(existsSync(`${out()}.part`)).toBe(false);
    expect(JSON.parse(readFileSync(out(), "utf8"))).toEqual(fileOf({ a: "read", b: "read" }));
  });

  it("says nothing of what a damaged file holds", async () => {
    writeFileSync(out(), "Sam Example owes $115.00 {");
    const refused = await run(["--out", out()]).catch((error: Error) => error);
    expect(refused).toBeInstanceOf(Error);
    expect(`${(refused as Error).stack}${String((refused as Error).cause)}`).not.toMatch(/Sam|115/);
    expect((refused as Error).message).toContain("It may be damaged");
    expect(h.read).not.toHaveBeenCalled();
  });
});

describe("what it says at the end", () => {
  const last = () => printed.slice(-2);

  it("every invoice answered: says so, where the file is, and ends 0", async () => {
    expect(await run(["--out", out()])).toBe(0);
    expect(last()).toEqual(["Every invoice has an answer.", `The file is ${out()}. It holds members' invoices: keep it private, and delete it after the trial.`]);
  });

  it("one could not be read: never says every invoice has an answer, and ends 2", async () => {
    answers({ a: "read", b: "not-read" });
    expect(await run(["--out", out()])).toBe(2);
    expect(last()[0]).toBe("Every invoice was asked for, and 1 could not be read. Run it again: it asks for those again.");
    expect(printed.join("\n")).not.toContain("Every invoice has an answer");
  });

  it("stopped before anything was saved: says there is no file, and not that it carries on from one", async () => {
    answers({}, "days-share-spent", false);
    expect(await run(["--out", out()])).toBe(2);
    expect(last()).toEqual(["Stopped: today's share of Xero calls for work that can wait is spent. 2 invoice(s) have no answer yet. Run it again tomorrow; it starts from the beginning.", "Nothing was saved, so there is no file."]);
    expect(existsSync(out())).toBe(false);
  });

  it("stopped part way: carries on from the file; and where this run added nothing, says the file is as it was", async () => {
    answers({ a: "read" }, "xero-said-wait");
    expect(await run(["--out", out()])).toBe(2);
    expect(last()[0]).toBe("Stopped: Xero said to wait. 1 invoice(s) have no answer yet. Run it again later; it carries on from the file.");
    expect(last()[1]).toContain(`The file is ${out()}.`);
    answers({ a: "read" }, "xero-said-wait", false);
    await run(["--out", out()]);
    expect(last()[1]).toContain(`Nothing new was saved. The file is ${out()}, as it was before this run.`);
  });
});
