/**
 * Owner-run M4c refund reservations command (#4516; plan section 8, the rollback rules). Default: a read-only census
 * of every population payment's card refund journal. `--reconcile` answers (or releases, REFUSED) the reservations a
 * recovery row marks made by an exact refund on record, through the one cash writer: the reconciliation a redeploy
 * after a rollback across M4c runs. `--release <reservationId> --note "<why>"` releases one reservation nothing can
 * answer (OPERATOR), with its funding, audited (`card-refund-reservation-operator.ts`). `--repair-refund-families`
 * (#5438) closes each refund debt withdrawn whole after a member merge on the survivor, for every booking the census
 * lists `REFUND_PAYABLE_UNBALANCED`, one transaction per booking (`repairBookingRefundFamilies`); journal-only, and a
 * second run posts nothing. No provider call; nothing is matched by amount or time.
 */
import { Prisma } from "@prisma/client";
import { releaseCardRefundReservationByOperator } from "../src/lib/card-refund-reservation-operator";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "../src/lib/db-transaction";
import { readBookingRefundCensus, reconcileMadeRefundReservations, receiptPopulationPaymentIds, repairBookingRefundFamilies } from "../src/lib/member-money";
import { isBookingJournalInactive, resolveBookingMoneyPostingContext } from "../src/lib/member-money/doors";
import { prisma } from "../src/lib/prisma";

const USAGE = "member-money:refund-reservations [--dry-run | --reconcile | --repair-refund-families | --release <reservationId> --note \"<why>\"]";

async function census(paymentIds: readonly string[]) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const findings = [];
    for (const id of paymentIds) findings.push(...await readBookingRefundCensus(tx, id));
    return findings;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60_000 });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help")) { console.log(USAGE); return; }
  const release = args.indexOf("--release");
  const note = args.indexOf("--note");
  const reconcile = args.includes("--reconcile");
  const repair = args.includes("--repair-refund-families");
  const known = new Set(["--dry-run", "--reconcile", "--repair-refund-families", "--release", "--note"]);
  const values = new Set([release + 1, note + 1].filter((index) => index > 0));
  const modes = [release >= 0, reconcile, repair, args.includes("--dry-run")].filter(Boolean).length;
  if (args.some((arg, index) => !known.has(arg) && !values.has(index)) || modes > 1) throw new Error(`Choose one mode. ${USAGE}`);
  const context = await resolveBookingMoneyPostingContext();
  if (isBookingJournalInactive(context)) throw new Error("Member-money journal is inactive; nothing to reconcile or release.");

  if (release >= 0) {
    const reservationId = args[release + 1];
    const why = note >= 0 ? args[note + 1]?.trim() : "";
    if (!reservationId || !why) throw new Error(`--release needs a reservation id and a --note saying why. ${USAGE}`);
    const released = await releaseCardRefundReservationByOperator(context, { reservationId, note: why });
    console.log(JSON.stringify({ mode: "release", reservationId, ...released }, null, 2));
    return;
  }

  const paymentIds = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    return receiptPopulationPaymentIds(tx);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60_000 });
  let posted = 0;
  if (reconcile) for (const paymentId of paymentIds) {
    posted += await prisma.$transaction((tx) => reconcileMadeRefundReservations(tx, context, paymentId), { timeout: 30_000 });
  }
  if (repair) {
    // #5438: only the bookings the read-only census lists; each re-read under its own locks before anything posts.
    const listed = new Set((await census(paymentIds)).filter((f) => f.kind === "REFUND_PAYABLE_UNBALANCED").map((f) => f.bookingId));
    for (const bookingId of [...listed].sort()) {
      // INV-LOCK-006: it waits for lock(1) behind the same holders the withdrawal doors do.
      posted += await prisma.$transaction((tx) => repairBookingRefundFamilies(tx, context, bookingId), LOCK1_HOLDER_TRANSACTION_BUDGET);
    }
  }
  const findings = await census(paymentIds);
  console.log(JSON.stringify({ mode: reconcile ? "reconcile" : repair ? "repair-refund-families" : "dry-run", payments: paymentIds.length, posted, findings }, null, 2));
  if (findings.some((f) => f.kind === "STRANDED_RESERVATION" || f.kind === "ANSWERABLE_RESERVATION" || f.kind === "REFUND_PAYABLE_UNBALANCED")) process.exitCode = 2;
}
main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Refund reservations command failed");
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
