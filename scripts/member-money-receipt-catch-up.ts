/** Owner-run M4b catch-up and read-only M6a and M6b group census. Execute posts only M4b's missing receipts unapplied, and repairs merged-debtor residue on organiser-extra receipts already posted. */
import { Prisma } from "@prisma/client";
import { groupSettlementPopulationIds, postBookingReceipts, readBookingReceiptCensus, readGroupSettlementCensus, receiptPopulationPaymentIds } from "../src/lib/member-money";
import { resolveBookingMoneyPostingContext, isBookingJournalInactive } from "../src/lib/member-money/doors";
import { prisma } from "../src/lib/prisma";

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help")) { console.log("member-money:receipt-catch-up [--dry-run | --execute]\nDefault: read-only census. Execute: missing booking receipts and exact reversals only, no applications or provider calls. Group and organiser-extra receipts are never posted here: both modes report them, and execute only moves a merged member's balance on an organiser-extra receipt already posted. Historical gaps belong to M9."); return; }
  if (args.some((arg) => !["--execute", "--dry-run"].includes(arg)) || args.includes("--execute") && args.includes("--dry-run")) throw new Error("Choose --dry-run or --execute.");
  const context = await resolveBookingMoneyPostingContext();
  if (isBookingJournalInactive(context)) throw new Error("Member-money journal is inactive; no receipt catch-up can run.");
  const execute = args.includes("--execute");
  const paymentIds = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    return receiptPopulationPaymentIds(tx);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60_000 });
  let posted = 0;
  if (execute) for (const paymentId of paymentIds) {
    posted += await prisma.$transaction((tx) => postBookingReceipts(tx, context, { paymentId, repairExtraResidue: true }));
  }
  const { findings, groupFindings, settlements } = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const findings = [];
    for (const id of paymentIds) findings.push(...await readBookingReceiptCensus(tx, id));
    const settlementIds = await groupSettlementPopulationIds(tx);
    const groupFindings = [];
    for (const id of settlementIds) groupFindings.push(...await readGroupSettlementCensus(tx, id));
    return { findings, groupFindings, settlements: settlementIds.length };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60_000 });
  console.log(JSON.stringify({ mode: execute ? "execute" : "dry-run", payments: paymentIds.length, posted, findings, settlements, groupFindings }, null, 2));
  if (findings.some((f) => f.kind === "RECEIPT_WITHOUT_EVENT")) process.exitCode = 2;
  else if (groupFindings.length > 0) process.exitCode = 3;
}
main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Receipt catch-up failed");
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
