import "server-only";

/**
 * WHICH DATABASE AN OWNER'S COMMAND IS POINTED AT, AGAINST WHAT THIS SITE SAYS OF
 * ITSELF (#4521). A command takes `DATABASE_URL` from its shell, or from a
 * container's own settings, and `.env` only fills in what is missing. So the
 * declared role (`environment-role.ts`) and the address can come from two places.
 * Two commands must not run on the wrong one: the live read of old invoices, which
 * may renew the Xero login the database holds, and the trial run, which holds the
 * club-wide booking lock.
 *
 * A server that runs the app in Docker has no `.env` inside the container. The
 * live read is then told the site's address (`--site-database`), which the guide
 * gives as the Compose file has it, and the trial run the copy's (`--copy-database`).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "dotenv";

import { databaseAddressOf, describeBackPostTarget } from "@/lib/booking-ledger-back-post-report";
import { resolveEnvironmentRole } from "@/lib/environment-role";
import { readEnvironmentRoleDeclaration } from "@/lib/environment-role-declaration";

/** What the site's own settings file says; nothing where there is no file. */
export interface SiteSettings {
  databaseUrl: string | null;
  /** The role it declares; null where it declares none, or one that is not a role. */
  declares: "production" | "non-production" | null;
}

/** The `.env` of `folder`, which is the one `dotenv/config` reads there. One that cannot be read stops the command. */
export function readSiteSettings(folder: string): SiteSettings {
  let text: string;
  try {
    text = readFileSync(join(folder, ".env"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { databaseUrl: null, declares: null };
    throw new Error("This site's settings file .env is there and could not be read, so nothing was tried.");
  }
  const settings = parse(text);
  const { kind } = readEnvironmentRoleDeclaration(settings);
  return { databaseUrl: settings.DATABASE_URL?.trim() || null, declares: kind === "production" || kind === "non-production" ? kind : null };
}

/** `<host>:<port>/<database>`, as typed, in the form an address is compared in. */
function typedAddress(option: "--site-database" | "--copy-database", value: string): string {
  try {
    return databaseAddressOf(`postgresql://${value}`);
  } catch {
    throw new Error(`${option} needs <host>:<port>/<database>, such as postgres:5432/tacbookings.`);
  }
}

/**
 * The target line to print, without the password, where the database is this site's
 * own: the one its `.env` names and, where given, the one typed. Throws otherwise,
 * and where neither says which it is.
 */
export function describeSiteDatabase(args: { databaseUrl: string; settings: SiteSettings; siteDatabase: string | null }): string {
  const target = describeBackPostTarget(args.databaseUrl, { apply: false, confirmDatabase: null });
  const own = [...(args.settings.databaseUrl === null ? [] : [databaseAddressOf(args.settings.databaseUrl)]), ...(args.siteDatabase === null ? [] : [typedAddress("--site-database", args.siteDatabase)])];
  if (own.length === 0) throw new Error(`${target}. No .env here names this site's own database, so say which it is: --site-database <host>:<port>/<database>. Nothing was read.`);
  const other = own.find((address) => address !== databaseAddressOf(args.databaseUrl));
  if (other !== undefined) throw new Error(`${target}. This site's own database is ${other}, so this is another one. Take DATABASE_URL off the command and run it again. Nothing was read.`);
  return target;
}

/**
 * Refuses unless this installation is declared a copy, by the role every other
 * safety check asks (`INV-CONFIG-003`), and the database is known to be the copy's.
 * The role comes from the shell, so it says nothing of the address: where `.env`
 * names no database, or names this one without declaring a copy itself, the copy's
 * address is typed as well (`--copy-database`). The database of a `.env` that
 * declares the live site is refused whatever is typed.
 */
export async function refuseUnlessCopy({ databaseUrl, settings, copyDatabase }: { databaseUrl: string; settings: SiteSettings; copyDatabase: string | null }): Promise<void> {
  const { role } = await resolveEnvironmentRole();
  if (role !== "NON_PRODUCTION") {
    throw new Error("The trial run is for a restored copy only, and this installation is not declared one. It can hold the club-wide booking lock for up to 30 seconds at a time. Give the copy's DATABASE_URL and APP_ENVIRONMENT_ROLE=non-production (in a container, each with -e), then run it again. Nothing was tried.");
  }
  const address = databaseAddressOf(databaseUrl);
  const named = settings.databaseUrl === null ? null : databaseAddressOf(settings.databaseUrl);
  if (settings.declares === "production" && named === address) {
    throw new Error("DATABASE_URL is the database this site's .env names, and .env declares the club's live site. The trial run is for a restored copy only. Give the copy's DATABASE_URL. Nothing was tried.");
  }
  if (copyDatabase !== null && typedAddress("--copy-database", copyDatabase) !== address) {
    throw new Error("--copy-database is not the database this would run on, which is the Target above. Give the copy's DATABASE_URL (in a container, with -e). Nothing was tried.");
  }
  if (copyDatabase === null && (named === null || (named === address && settings.declares !== "non-production"))) {
    throw new Error("No settings file here says this database is a copy, so name the copy's database: --copy-database <host>:<port>/<database>. Nothing was tried.");
  }
}
