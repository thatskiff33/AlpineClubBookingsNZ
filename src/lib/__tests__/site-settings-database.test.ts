/**
 * Which database an owner's command is pointed at, against what the site says of itself (#4521): the live read
 * of old invoices runs on the site's own database only, and the trial run on a declared copy only.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const role = vi.hoisted(() => ({ value: "NON_PRODUCTION" }));
vi.mock("@/lib/environment-role", () => ({ resolveEnvironmentRole: async () => ({ role: role.value }) }));

import { describeSiteDatabase, readSiteSettings, refuseUnlessCopy, type SiteSettings } from "@/lib/site-settings-database";

// Built, not quoted: a made-up password in an address reads as a real one to the secret scan.
const PASSWORD = ["made", "up"].join("-");
const LIVE = `postgresql://tac:${PASSWORD}@postgres:5432/tacbookings?connection_limit=5`;
const COPY = `postgresql://postgres:${PASSWORD}@127.0.0.1:55443/postgres`;
const none: SiteSettings = { databaseUrl: null, declares: null };
const live: SiteSettings = { databaseUrl: LIVE, declares: "production" };

let folder: string;
beforeEach(() => {
  role.value = "NON_PRODUCTION";
  folder = mkdtempSync(join(tmpdir(), "site-settings-"));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe("what the site's settings file says", () => {
  it("names the database and whether it is the live site; no file, and a file with neither, say nothing", () => {
    expect(readSiteSettings(folder)).toEqual(none);
    writeFileSync(join(folder, ".env"), "DB_PASSWORD=x\nDATABASE_URL=\n");
    expect(readSiteSettings(folder)).toEqual(none);
    writeFileSync(join(folder, ".env"), `APP_ENVIRONMENT_ROLE=production\nDATABASE_URL="${LIVE}"\n`);
    expect(readSiteSettings(folder)).toEqual(live);
    writeFileSync(join(folder, ".env"), `APP_ENVIRONMENT_ROLE=non-production\nDATABASE_URL=${COPY}\n`);
    expect(readSiteSettings(folder)).toEqual({ databaseUrl: COPY, declares: "non-production" });
  });

  it.skipIf(process.getuid?.() === 0)("one that is there and cannot be read stops the command", () => {
    writeFileSync(join(folder, ".env"), "APP_ENVIRONMENT_ROLE=production\n");
    chmodSync(join(folder, ".env"), 0o000);
    expect(() => readSiteSettings(folder)).toThrow("could not be read");
  });
});

describe("the live read's database", () => {
  const described = (databaseUrl: string, settings: SiteSettings, siteDatabase: string | null = null) => describeSiteDatabase({ databaseUrl, settings, siteDatabase });

  it("is printed without the password where it is the one .env names, whoever signs in and however the address is written", () => {
    expect(described(LIVE, live)).toBe("Target: host postgres:5432, database tacbookings");
    expect(described("postgresql://other:pw@POSTGRES/tacbookings", live)).toBe("Target: host postgres, database tacbookings");
  });

  it("is refused where it is another one, naming both and neither password", () => {
    const refused = (() => { try { described(COPY, live); return ""; } catch (error) { return (error as Error).message; } })();
    expect(refused).toContain("host 127.0.0.1:55443, database postgres");
    expect(refused).toContain("This site's own database is postgres:5432/tacbookings");
    expect(refused).not.toContain(PASSWORD);
  });

  it.each([
    ["another host", "postgresql://a@elsewhere:5432/tacbookings"],
    ["another port", "postgresql://a@postgres:5433/tacbookings"],
    ["another database", "postgresql://a@postgres:5432/tacbookings_copy"],
    ["a host in the query, which the driver follows", "postgresql://a@postgres:5432/tacbookings?host=elsewhere"],
    ["a port in the query, which the driver follows", "postgresql://a@postgres:5432/tacbookings?port=5433"],
  ])("is another one with %s", (_name, url) => {
    expect(() => described(url, live)).toThrow("this is another one");
    expect(() => described(url, none, "postgres:5432/tacbookings")).toThrow("this is another one");
  });

  it("has to be given where no .env names it, as in a container, and is then held to what was given", () => {
    expect(() => described(LIVE, none)).toThrow("--site-database <host>:<port>/<database>");
    expect(described(LIVE, none, "postgres:5432/tacbookings")).toContain("database tacbookings");
    expect(described(LIVE, none, "postgres/tacbookings")).toContain("database tacbookings");
    expect(() => described(COPY, none, "postgres:5432/tacbookings")).toThrow("this is another one");
    expect(() => described(LIVE, none, "not an address")).toThrow("--site-database needs");
    // Typing an address does not stand in for the one .env names.
    expect(() => described(COPY, live, "127.0.0.1:55443/postgres")).toThrow("this is another one");
  });
});

describe("the trial run's database", () => {
  const refuse = (databaseUrl: string, settings: SiteSettings, copyDatabase: string | null = null) => refuseUnlessCopy({ databaseUrl, settings, copyDatabase });
  const NAMED = "127.0.0.1:55443/postgres";

  it.each(["PRODUCTION", "UNKNOWN"])("is refused where the installation's role is %s, whatever is typed", async (value) => {
    role.value = value;
    await expect(refuse(COPY, none, NAMED)).rejects.toThrow("not declared one");
  });

  it("has to be typed where no .env names a database, and is then held to what was typed", async () => {
    await expect(refuse(COPY, none)).rejects.toThrow("--copy-database <host>:<port>/<database>");
    await expect(refuse(COPY, none, NAMED)).resolves.toBeUndefined();
    await expect(refuse(LIVE, none, NAMED)).rejects.toThrow("is not the database this would run on");
    await expect(refuse(COPY, none, "not an address")).rejects.toThrow("--copy-database needs");
  });

  it("needs no typing where .env says it: another database than its own, or its own and a copy", async () => {
    await expect(refuse(COPY, live)).resolves.toBeUndefined();
    await expect(refuse(COPY, { databaseUrl: COPY, declares: "non-production" })).resolves.toBeUndefined();
    await expect(refuse(COPY, live, "127.0.0.1:55443/another")).rejects.toThrow("is not the database this would run on");
  });

  it("is refused where a live site's .env names it, whatever is typed, and has to be typed where that .env declares no role", async () => {
    await expect(refuse(LIVE, live, "postgres:5432/tacbookings")).rejects.toThrow("declares the club's live site");
    await expect(refuse(COPY, { databaseUrl: COPY, declares: null })).rejects.toThrow("--copy-database");
    await expect(refuse(COPY, { databaseUrl: COPY, declares: null }, NAMED)).resolves.toBeUndefined();
  });
});
