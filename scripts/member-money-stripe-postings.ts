/**
 * Show, turn on or turn off Stripe fee and payout postings (#4520).
 *
 * `pnpm run member-money:stripe-postings` prints whether they are on.
 * `pnpm run member-money:stripe-postings --enable [--from <ISO-8601 instant>]`
 * turns them on and freezes the payout start. A second run does not move it.
 * `--from` must be on or after the journal's first card capture.
 * `pnpm run member-money:stripe-postings --disable` turns them off and leaves
 * that start where it is.
 * Leave this off until the owner-captured Stripe sandbox recordings exist and
 * the whole-payout question and the fee's tax treatment are settled
 * (`docs/MAINTENANCE.md`).
 */
import { requireInstant } from "../src/lib/club-time";
import { prisma } from "../src/lib/prisma";
import {
  assertPayoutStartOnOrAfterFirstCapture,
  disableStripeProviderPostings,
  enableStripeProviderPostings,
  readStripeProviderPostingSwitch,
} from "../src/lib/stripe-provider-posting-settings";

const USAGE = "member-money:stripe-postings [--enable [--from <ISO-8601 instant>] | --disable]";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log(USAGE);
    return;
  }
  const enable = args.includes("--enable");
  const disable = args.includes("--disable");
  const fromAt = args.indexOf("--from");
  const from = fromAt === -1 ? undefined : args[fromAt + 1];
  const unexpected = args.filter((arg, index) => arg !== "--enable" && arg !== "--disable" && arg !== "--from" && args[index - 1] !== "--from");
  if (unexpected.length > 0 || (fromAt !== -1 && !from) || (from && !enable) || (enable && disable) || (disable && fromAt !== -1)) {
    throw new Error(USAGE);
  }
  if (disable) {
    console.log(JSON.stringify(await disableStripeProviderPostings(prisma)));
    return;
  }
  if (!enable) {
    console.log(JSON.stringify(await readStripeProviderPostingSwitch(prisma)));
    return;
  }
  const payoutsFrom = requireInstant(from ? new Date(from) : new Date());
  if (from) await assertPayoutStartOnOrAfterFirstCapture(prisma, payoutsFrom);
  console.log(JSON.stringify({ enabled: true, ...(await enableStripeProviderPostings(prisma, payoutsFrom)) }));
}

main()
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
