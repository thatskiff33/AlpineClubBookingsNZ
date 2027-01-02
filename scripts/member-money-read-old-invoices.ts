/**
 * `pnpm run member-money:read-old-invoices --out <file>` — reads from Xero the
 * invoices of old subscription bills and joining fees, for the member-money trial
 * run (#4521, Ledger M9 part 4; the owner's guide is `docs/MAINTENANCE.md`).
 *
 * FOR THE LIVE SITE ONLY, NEVER A COPY: a copy holds the live site's Xero login,
 * and renewing it there stops the live site's working. It is refused anywhere
 * else. It only reads: nothing changes in Xero, and nothing in this app's
 * database bar the count of Xero calls. The file holds members' invoices, so it
 * is written for its owner alone (mode 0600); keep it private and delete it
 * after the trial.
 *
 * Exit status 0 when every invoice has an answer; 2 when it stopped early or an
 * invoice could not be read (run it again: it carries on from the file); 1 when
 * the run itself failed.
 */
import "dotenv/config";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import process from "node:process";

import { listOldInvoiceIds } from "../src/lib/member-money-back-post-subscriptions";
import { parseOldInvoiceFile, readOldInvoices, type OldInvoiceFile } from "../src/lib/old-membership-invoice-read";
import { prisma } from "../src/lib/prisma";
import { getAuthenticatedXeroClient } from "../src/lib/xero-api-client";

const USAGE = `Usage:
  pnpm run member-money:read-old-invoices --out <file.json>

  Reads old subscription and joining fee invoices from Xero into <file>, for
  pnpm run member-money:back-post --read-xero <file>. RUN IT ON THE LIVE SITE:
  it is refused on a copy. It only reads.

  --out <file>  Where to keep the invoices. If the file exists, the run carries
                on from it, and asks only for what it does not hold yet and
                for what it read more than three days ago.
  --help, -h    Show this help.

  Exit status: 0 every invoice has an answer; 2 it stopped early, or an invoice
  could not be read (run it again); 1 the run itself failed.`;

function parseArgs(argv: readonly string[]): { out: string } {
  let out: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    }
    if (arg === "--out" && argv[index + 1]) out = argv[(index += 1)]!;
    else throw new Error(`Unknown argument: ${arg}\n\n${USAGE}`);
  }
  if (!out) throw new Error(`--out <file> is required\n\n${USAGE}`);
  return { out };
}

/** Written beside the file and moved over it, for its owner alone, so a stopped run never leaves half a file. */
function save(path: string, file: OldInvoiceFile): void {
  const draft = `${path}.part`;
  // A new file each time: one left behind could be open to others.
  rmSync(draft, { force: true });
  writeFileSync(draft, `${JSON.stringify(file, null, 1)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(draft, path);
}

const STOPPED = {
  done: "Every invoice has an answer.",
  "days-share-spent": "Stopped: today's share of Xero calls for work that can wait is spent. Run it again tomorrow; it carries on from the file.",
  "xero-said-wait": "Stopped: Xero said to wait. Run it again later; it carries on from the file.",
} as const;

async function main(): Promise<void> {
  const { out } = parseArgs(process.argv.slice(2));
  const earlier = existsSync(out) ? parseOldInvoiceFile(readFileSync(out, "utf8")) : null;
  const ids = await listOldInvoiceIds(prisma);
  process.stdout.write(`${ids.length} invoice(s) named by old subscription bills, season rows, joining fees and what may cover a voided bill.${earlier ? ` The file already holds ${Object.keys(earlier.invoices).length}.` : ""}\n`);
  const read = await readOldInvoices({ ids, earlier, openSession: getAuthenticatedXeroClient, save: (file) => save(out, file) });
  const entries = ids.map((id) => read.file.invoices[id]);
  const count = (state: string) => entries.filter((entry) => entry?.state === state).length;
  const unanswered = entries.filter((entry) => !entry || entry.state === "not-read").length;
  process.stdout.write(`${read.requests} request(s) made. Read: ${count("read")}. Xero holds none by that id: ${count("not-found")}. Not read: ${unanswered}.\n`);
  process.stdout.write(`${STOPPED[read.stopped]}\nThe file is ${out}. It holds members' invoices: keep it private, and delete it after the trial.\n`);
  if (read.stopped !== "done" || unanswered > 0) process.exitCode = 2;
}

main()
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
