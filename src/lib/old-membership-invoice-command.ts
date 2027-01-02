import "server-only";

/**
 * `pnpm run member-money:read-old-invoices`, all but its process: what it is told,
 * where it may run and write, and what it says at the end (#4521, Ledger M9 part 4;
 * the owner's guide is `docs/MAINTENANCE.md`). The read itself is
 * `old-membership-invoice-read.ts`, which checks the declared role.
 *
 * BEFORE ANYTHING IS READ. The file may not be inside the repository, where it could
 * be committed or built into an image. And the database has to be this site's own:
 * the Xero login is the one in that database, and renewing it from a copy's stops the
 * live site's.
 */
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { PrismaClient } from "@prisma/client";

import { listOldInvoiceIds } from "@/lib/member-money-back-post-subscriptions";
import { parseOldInvoiceFile, readOldInvoices, type OldInvoiceFile, type OldInvoiceRead } from "@/lib/old-membership-invoice-read";
import { describeSiteDatabase, readSiteSettings } from "@/lib/site-settings-database";

const USAGE = `Usage:
  pnpm run member-money:read-old-invoices --out <file.json> [--site-database <host>:<port>/<database>]

  Reads old subscription and joining fee invoices from Xero into <file>, for
  pnpm run member-money:back-post --read-xero <file>. RUN IT ON THE LIVE SITE:
  it is refused on a copy, and with any database but the site's own. It only
  reads.

  --out <file>  Where to keep the invoices, outside the repository. If the file
                exists, the run carries on from it, and asks only for what it
                does not hold yet and for what it read more than three days ago.
  --site-database <host>:<port>/<database>
                This site's own database, as docker-compose.yml has it. Needed
                only where no .env here names DATABASE_URL, as in a container.
  --help, -h    Show this help.

  Exit status: 0 every invoice has an answer; 2 it stopped early, or an invoice
  could not be read (run it again); 1 the run itself failed.`;

function parseArgs(argv: readonly string[]): { out: string; siteDatabase: string | null } | "help" {
  let out: string | null = null;
  let siteDatabase: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--out" && argv[index + 1]) out = argv[(index += 1)]!;
    else if (arg === "--site-database" && argv[index + 1]) siteDatabase = argv[(index += 1)]!;
    else throw new Error(`Unknown argument: ${arg}\n\n${USAGE}`);
  }
  if (!out) throw new Error(`--out <file> is required\n\n${USAGE}`);
  return { out, siteDatabase };
}

/** The file's full path, by its folder's real one, so a link into the repository is seen for what it is. */
function privatePath(out: string, folder: string, repository: string): string {
  const asked = resolve(folder, out);
  let real: string;
  try {
    real = realpathSync(dirname(asked));
  } catch {
    throw new Error(`There is no folder ${dirname(asked)}. Make one only you can open (mkdir -m 700 <folder>), then run this again. Nothing was read.`);
  }
  const from = relative(realpathSync(repository), real);
  if (from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from)) {
    throw new Error("--out is inside the repository. The file holds members' invoices, so keep it in a private folder outside it. Nothing was read.");
  }
  return join(real, basename(asked));
}

/** Written beside the file and moved over it, for its owner alone, so a stopped run never leaves half a file. */
function save(path: string, file: OldInvoiceFile): void {
  const draft = `${path}.part`;
  // A new file each time: one left behind could be open to others.
  rmSync(draft, { force: true });
  writeFileSync(draft, `${JSON.stringify(file, null, 1)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(draft, path);
}

/** What happened, in the order the owner needs it: whether every invoice is answered, what is in the file, and what to do. */
function closingWords(args: { stopped: OldInvoiceRead["stopped"]; unanswered: number; out: string; saved: boolean; heldBefore: boolean }): string[] {
  const { stopped, unanswered, out, saved, heldBefore } = args;
  const hasFile = saved || heldBefore;
  const again = hasFile ? "it carries on from the file" : "it starts from the beginning";
  const ending = {
    done: unanswered === 0 ? "Every invoice has an answer." : `Every invoice was asked for, and ${unanswered} could not be read. Run it again: it asks for those again.`,
    "days-share-spent": `Stopped: today's share of Xero calls for work that can wait is spent. ${unanswered} invoice(s) have no answer yet. Run it again tomorrow; ${again}.`,
    "xero-said-wait": `Stopped: Xero said to wait. ${unanswered} invoice(s) have no answer yet. Run it again later; ${again}.`,
  }[stopped];
  if (!hasFile) return [ending, "Nothing was saved, so there is no file."];
  return [ending, `${saved ? `The file is ${out}.` : `Nothing new was saved. The file is ${out}, as it was before this run.`} It holds members' invoices: keep it private, and delete it after the trial.`];
}

/** The whole command. Returns its exit status; a failure is thrown. */
export async function readOldInvoicesCommand(args: {
  argv: readonly string[];
  databaseUrl: string;
  /** Where the command was started: `.env` and a relative `--out` are read from here. */
  folder: string;
  /** The repository's own folder. */
  repository: string;
  client: PrismaClient;
  openSession: Parameters<typeof readOldInvoices>[0]["openSession"];
  print: (line: string) => void;
}): Promise<0 | 2> {
  const { print } = args;
  const options = parseArgs(args.argv);
  if (options === "help") {
    print(USAGE);
    return 0;
  }
  const out = privatePath(options.out, args.folder, args.repository);
  print(describeSiteDatabase({ databaseUrl: args.databaseUrl, settings: readSiteSettings(args.folder), siteDatabase: options.siteDatabase }));
  const earlier = existsSync(out) ? parseOldInvoiceFile(readFileSync(out, "utf8")) : null;
  const ids = await listOldInvoiceIds(args.client);
  print(`${ids.length} invoice(s) named by old subscription bills, season rows, joining fees and what may cover a voided bill.${earlier ? ` The file already holds ${Object.keys(earlier.invoices).length}.` : ""}`);
  let saved = false;
  const read = await readOldInvoices({ ids, earlier, openSession: args.openSession, save: (file) => {
    save(out, file);
    saved = true;
  } });
  const entries = ids.map((id) => read.file.invoices[id]);
  const count = (state: string) => entries.filter((entry) => entry?.state === state).length;
  const unanswered = entries.filter((entry) => !entry || entry.state === "not-read").length;
  print(`${read.requests} request(s) made. Read: ${count("read")}. Xero holds none by that id: ${count("not-found")}. Not read: ${unanswered}.`);
  for (const line of closingWords({ stopped: read.stopped, unanswered, out, saved, heldBefore: earlier !== null })) print(line);
  return read.stopped === "done" && unanswered === 0 ? 0 : 2;
}
