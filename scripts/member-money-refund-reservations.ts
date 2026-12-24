/**
 * Owner-run M4c refund reservations command (#4516; plan section 8, the rollback rules). Default: a read-only census
 * of every population payment's card refund journal. `--reconcile` answers (or releases, REFUSED) the reservations a
 * recovery row marks made by an exact refund on record, through the one cash writer: the reconciliation a redeploy
 * after a rollback across M4c runs. On every population payment that writer also posts any refund cash it missed and
 * applies or reverses a dashboard refund's answer to match its record (#5535). Each payment is its own transaction, and one
 * that fails posts nothing and never stops the rest: each is printed in `failed` with its error, and the run exits 1
 * (`reconcileRefundReservations`). `--release <reservationId> --note "<why>"` releases one
 * reservation nothing can answer (OPERATOR), with its funding, audited (`card-refund-reservation-operator.ts`).
 * `--repair-refund-families` (#5438) closes each refund debt withdrawn whole after a member merge on the survivor, for
 * every booking the census lists with a `repairable` `REFUND_PAYABLE_UNBALANCED` family, one transaction per booking
 * (`repairRefundFamilies`); journal-only, and a second run posts nothing. It prints each booking's closes (each closed
 * booking audited), each booking the journal refused (the run carries on past it, then exits 1), the booking a fault
 * stopped the run at (`failed`, with every booking before it committed and printed; exits 1), and the findings left. No
 * provider call; nothing is matched by amount or time.
 */
import { Prisma } from "@prisma/client";
import { releaseCardRefundReservationByOperator } from "../src/lib/card-refund-reservation-operator";
import { readBookingRefundCensus, receiptPopulationPaymentIds } from "../src/lib/member-money";
import { isBookingJournalInactive, resolveBookingMoneyPostingContext } from "../src/lib/member-money/doors";
import { prisma } from "../src/lib/prisma";
import { repairRefundFamilies, type RefundFamilyRepairRun } from "../src/lib/refund-family-repair";
import { reconcileRefundReservations, type RefundReconcileRun } from "../src/lib/refund-reservation-reconcile";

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
  let reconciled: Omit<RefundReconcileRun, "posted"> | undefined;
  if (reconcile) {
    const run = await reconcileRefundReservations(context, paymentIds);
    posted += run.posted;
    reconciled = { failed: run.failed };
  }
  let repaired: Omit<RefundFamilyRepairRun, "posted"> | undefined;
  if (repair) {
    // #5438: only the bookings the read-only census lists as repairable; each re-read under its own locks before anything posts.
    const listed = (await census(paymentIds)).filter((f) => f.kind === "REFUND_PAYABLE_UNBALANCED" && f.repairable).map((f) => f.bookingId);
    const run = await repairRefundFamilies(context, listed);
    posted += run.posted;
    repaired = { closed: run.closed, refused: run.refused, failed: run.failed };
  }
  const mode = reconcile ? "reconcile" : repair ? "repair-refund-families" : "dry-run";
  let findings: Awaited<ReturnType<typeof census>>;
  try {
    findings = await census(paymentIds);
  } catch (error) {
    // What a repair or a reconcile committed is printed even when the census after it fails, so the owner can record it.
    if (!repaired && !reconcile) throw error;
    console.log(JSON.stringify({ mode, payments: paymentIds.length, posted, ...reconciled, ...repaired, findings: null,
      censusError: error instanceof Error ? error.message : String(error) }, null, 2));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify({ mode, payments: paymentIds.length, posted, ...reconciled, ...repaired, findings }, null, 2));
  if (findings.some((f) => f.kind === "STRANDED_RESERVATION" || f.kind === "ANSWERABLE_RESERVATION" || f.kind === "REFUND_PAYABLE_UNBALANCED"
    || f.kind === "DASHBOARD_ANSWER_DISAGREES")) process.exitCode = 2;
  if ((reconciled?.failed.length ?? 0) > 0 || (repaired?.refused.length ?? 0) > 0 || repaired?.failed) process.exitCode = 1;
}
main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Refund reservations command failed");
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
