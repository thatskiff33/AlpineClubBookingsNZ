/**
 * Show, turn on or turn off Stripe fee and payout postings (#4520).
 *
 * `pnpm run member-money:stripe-postings` prints whether they are on.
 * `pnpm run member-money:stripe-postings --enable [--from <ISO-8601 instant>] [--previous-colour-drained]`
 * turns them on and freezes the payout start. A second run does not move it.
 * `--from` must be on or after the journal's first card capture.
 * While the club records fee tax as input GST, `--enable` refuses unless
 * `--previous-colour-drained` is passed: the previous version cannot read an
 * input-GST journal line.
 * `pnpm run member-money:stripe-postings --disable` turns them off and leaves
 * that start where it is.
 * Leave this off until the owner-captured Stripe sandbox recordings exist, the
 * whole-payout question is settled, and the owner has confirmed the fee-tax
 * treatment. That treatment is a setting on Finance → GST and defaults to
 * keeping the tax inside the fee (`docs/MAINTENANCE.md`).
 */
import { requireInstant } from "../src/lib/club-time";
import { prisma } from "../src/lib/prisma";
import { stripePostingsEnableRefusal } from "../src/lib/stripe-fee-tax-treatment";
import { readStripeFeeTaxTreatment } from "../src/lib/stripe-fee-tax-treatment-settings";
import {
  disableStripeProviderPostings,
  enableStripeProviderPostings,
  readStripeProviderPostingSwitch,
} from "../src/lib/stripe-provider-posting-settings";

const USAGE = "member-money:stripe-postings [--enable [--from <ISO-8601 instant>] [--previous-colour-drained] | --disable]";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log(USAGE);
    return;
  }
  const enable = args.includes("--enable");
  const disable = args.includes("--disable");
  const drained = args.includes("--previous-colour-drained");
  const fromAt = args.indexOf("--from");
  const from = fromAt === -1 ? undefined : args[fromAt + 1];
  const unexpected = args.filter((arg, index) =>
    arg !== "--enable" && arg !== "--disable" && arg !== "--from" && arg !== "--previous-colour-drained" && args[index - 1] !== "--from");
  if (unexpected.length > 0 || (fromAt !== -1 && !from) || (from && !enable) || (enable && disable) || (disable && fromAt !== -1) || (drained && !enable)) {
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
  const treatment = await readStripeFeeTaxTreatment(prisma);
  const refusal = stripePostingsEnableRefusal(treatment, drained);
  if (refusal) throw new Error(refusal);
  const payoutsFrom = from ? requireInstant(new Date(from)) : undefined;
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
