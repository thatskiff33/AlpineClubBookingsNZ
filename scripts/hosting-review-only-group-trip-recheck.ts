/**
 * After-deploy repair for #5572 (INV-HOST-045; owner decision 29 Nov 2026,
 * "re-queue after deploy").
 *
 * While the old colour drains, it queues no cover re-check at a review-only
 * (ADMIN_REVIEW_REQUIRED) lodge when a Group Trip sibling is reverted or an
 * adult's membership lapses. Run this once the old colour has stopped: it
 * queues one re-check for every Group Trip booking with a night ahead at each
 * review-only lodge with Group Trip cover on, and the hosting cron drains them.
 *
 * Dry run by default. Safe to re-run: a booking whose re-check is still
 * queued is skipped.
 *
 *   pnpm run hosting:review-only-group-trip-recheck            # dry run
 *   pnpm run hosting:review-only-group-trip-recheck --apply    # queue the re-checks
 */
import "dotenv/config";
import process from "node:process";

import { requeueReviewOnlyGroupTripCoverage } from "../src/lib/adult-member-hosting-policy-reconciliation";
import { prisma } from "../src/lib/prisma";

async function main() {
  // `pnpm run <script> -- --apply` hands the separator through as an argument.
  const given = process.argv.slice(2);
  const args = given[0] === "--" ? given.slice(1) : given;
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Usage: pnpm run hosting:review-only-group-trip-recheck [--apply]",
    );
    return;
  }
  const unknown = args.filter((arg) => arg !== "--apply" && arg !== "--dry-run");
  if (unknown.length > 0) throw new Error(`Unknown option: ${unknown.join(" ")}`);
  // The two contradict each other, and guessing which was meant could write.
  if (args.includes("--apply") && args.includes("--dry-run")) {
    throw new Error("Give --apply or --dry-run, not both.");
  }
  const dryRun = !args.includes("--apply");

  const result = await requeueReviewOnlyGroupTripCoverage(prisma, { dryRun });
  console.log(
    `${dryRun ? "Would queue" : "Queued"} ${result.queued} cover re-check(s); ` +
      `${result.alreadyPending} booking(s) already had one queued.`,
  );
  if (dryRun) console.log("Dry run: nothing written. Re-run with --apply.");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
