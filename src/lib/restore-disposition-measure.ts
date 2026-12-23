/**
 * #3879 PR 1: READ-ONLY MEASUREMENT of what routing
 * `ACCOUNT_CREDIT_DISPOSITION_WHERE` through the one restore rule would change.
 *
 * Today the constant tells a cancellation's credit restore apart by the
 * `restoredFromBookingId` marker alone, so a restore written before the marker
 * (8 Jul 2026, #1636) counts as account credit the booking issued. The fix
 * (#3879's second PR) makes it `ACCOUNT_CREDIT_DISPOSITION_ONE_RESTORE_RULE_WHERE`.
 * This module measures, before that, which bookings move and what each of the
 * five readers of the constant would answer differently:
 *
 * 1. legacy cash and the refund-note gap the nightly self-heal asks for
 *    (`legacyMirrorCashRefundCents`, `refundNoteUncoveredCents`);
 * 2. the refund-reversal floor (`expectedRefundedFloorCents` over
 *    `readPaymentRefundedFloorInputs`);
 * 3. the refunded-total shortfall audit (`deriveRefundedTotalShortfall`);
 * 4. the capacity-race correction's account-credit refusal
 *    (`capacityRaceRefusesForAccountCredit`);
 * 5. the card-refund cap-overflow alert's wording
 *    (`paidAnotherWayByAccountCredit`, `countPaidAnotherWayHandBacks`).
 *
 * Each is the reader's own rule asked twice, with today's disposition figure and
 * the one-rule figure: no rule is copied here (`INV-SSOT`). Every read runs in
 * one read-only snapshot (`withReadOnlySnapshot`), which the server refuses to
 * write in; it takes no lock and calls no provider. No member names or emails
 * are read or printed. The owner runs it on a restored backup
 * (`pnpm run payments:audit-restore-disposition`, `docs/MAINTENANCE.md`).
 */
import type { Prisma, PrismaClient } from "@prisma/client";

import { capacityRaceRefusesForAccountCredit } from "@/lib/capacity-race-refunded-total-correction";
import { capacityRaceShortfallIntentId } from "@/lib/capacity-race-shortfall-task-key";
import { countPaidAnotherWayHandBacks, paidAnotherWayFrom } from "@/lib/card-refund-cap-overflow";
import { readPaidAnotherWayCash, type PaidAnotherWayCash } from "@/lib/card-refund-paid-another-way-cash";
import { clubCalendarDateOf, parseInstant, type ClubTimeZone } from "@/lib/club-time";
import { compareOrdinal } from "@/lib/ordinal-order";
import { expectedRefundedFloorCents } from "@/lib/payment-transaction-status";
import { readPaymentRefundedFloorInputs } from "@/lib/payment-refunded-floor-inputs";
import { loadPaymentWithTransactions } from "@/lib/payment-transactions";
import { withReadOnlySnapshot } from "@/lib/read-only-snapshot";
import { refundNoteUncoveredCents } from "@/lib/refund-note-eligible-cash";
import {
  auditRefundedTotalShortfallsInSnapshot,
  deriveRefundedTotalShortfall,
  type RefundedTotalShortfallFinding,
} from "@/lib/refunded-total-shortfall-audit";
import {
  ACCOUNT_CREDIT_DISPOSITION_ONE_RESTORE_RULE_WHERE,
  ACCOUNT_CREDIT_DISPOSITION_WHERE,
  legacyMirrorCashRefundCents,
  resolveStripeCashRefundEvidence,
} from "@/lib/stripe-cash-refund-evidence";
import { isRefundNoteGapPayment } from "@/lib/xero-refund-note-gap-standing";
import { readResolvedRefundCreditNoteCoverage, sumRefundCreditNoteCoverageCents } from "@/lib/xero-resolved-in-xero-fences";
import { formatCentsPlain } from "@/lib/utils";

/** A booking whose account-credit disposition the one restore rule changes. */
export interface RestoreDispositionBooking {
  bookingId: string;
  /** The club calendar day it was cancelled, or null when it carries none. */
  cancelledOn: string | null;
  todayCents: number;
  afterCents: number;
}

/** One `groupBy` row of dispositions by source booking. */
export interface DispositionGroup {
  sourceBookingId: string | null;
  _sum: { amountCents: number | null };
}

/**
 * The bookings whose disposition differs between today's rule and the one rule,
 * each never negative as `accountCreditDispositionCents` reads it. Sorted by id.
 */
export function changedDispositions(
  today: readonly DispositionGroup[],
  after: readonly DispositionGroup[],
): Array<{ bookingId: string; todayCents: number; afterCents: number }> {
  const sums = (groups: readonly DispositionGroup[]) => {
    const byBooking = new Map<string, number>();
    for (const group of groups) {
      if (group.sourceBookingId) byBooking.set(group.sourceBookingId, Math.max(0, group._sum.amountCents ?? 0));
    }
    return byBooking;
  };
  const todayBy = sums(today);
  const afterBy = sums(after);
  return [...new Set([...todayBy.keys(), ...afterBy.keys()])]
    .map((bookingId) => ({ bookingId, todayCents: todayBy.get(bookingId) ?? 0, afterCents: afterBy.get(bookingId) ?? 0 }))
    .filter((row) => row.todayCents !== row.afterCents)
    .sort((a, b) => compareOrdinal(a.bookingId, b.bookingId));
}

/** Reader 1, per legacy-mirror payment: its cash and its refund-note gap, today and after. */
export function legacyCashChange(input: {
  mirrorCents: number;
  paidAnotherWay: Pick<PaidAnotherWayCash, "unnotedCents" | "awaitingReceiptCents">;
  coveredCents: number;
  todayCreditCents: number;
  afterCreditCents: number;
}) {
  const cash = (accountCreditCents: number) =>
    legacyMirrorCashRefundCents({ mirrorCents: input.mirrorCents, accountCreditCents, paidAnotherWay: input.paidAnotherWay });
  const cashTodayCents = cash(input.todayCreditCents);
  const cashAfterCents = cash(input.afterCreditCents);
  return {
    cashTodayCents,
    cashAfterCents,
    gapTodayCents: refundNoteUncoveredCents(cashTodayCents, input.coveredCents),
    gapAfterCents: refundNoteUncoveredCents(cashAfterCents, input.coveredCents),
  };
}

/** Reader 3: does the shortfall-audit finding drop, and its shortfall cents after (0 when it drops). */
export function shortfallChange(finding: RefundedTotalShortfallFinding, afterCreditCents: number) {
  const after = deriveRefundedTotalShortfall({ ...finding, accountCreditCents: afterCreditCents });
  return { drops: after === null, shortfallTodayCents: finding.shortfallCents, shortfallAfterCents: after?.shortfallCents ?? 0 };
}

export interface RestoreDispositionMeasure {
  bookings: RestoreDispositionBooking[];
  legacyCash: Array<{ paymentId: string; bookingId: string } & ReturnType<typeof legacyCashChange>>;
  reversalFloor: Array<{ paymentId: string; bookingId: string; floorTodayCents: number; floorAfterCents: number }>;
  shortfallAudit: Array<{ paymentId: string; bookingId: string } & ReturnType<typeof shortfallChange>>;
  capacityRace: Array<{ taskId: string; bookingId: string; refusesToday: boolean; refusesAfter: boolean }>;
  capOverflow: Array<{ paymentId: string; bookingId: string; paidAnotherWayToday: boolean; paidAnotherWayAfter: boolean }>;
}

/** Every read, inside the caller's read-only snapshot. */
export async function readRestoreDispositionMeasure(
  db: Prisma.TransactionClient,
  zone: ClubTimeZone,
): Promise<RestoreDispositionMeasure> {
  const groupBy = (where: Prisma.MemberCreditWhereInput) =>
    db.memberCredit.groupBy({
      by: ["sourceBookingId"],
      where: { ...where, sourceBookingId: { not: null } },
      _sum: { amountCents: true },
    });
  const changed = changedDispositions(
    await groupBy(ACCOUNT_CREDIT_DISPOSITION_WHERE),
    await groupBy(ACCOUNT_CREDIT_DISPOSITION_ONE_RESTORE_RULE_WHERE),
  );
  const credit = new Map(changed.map((row) => [row.bookingId, row]));
  const bookingIds = changed.map((row) => row.bookingId);

  const cancelled = new Map(
    (await db.booking.findMany({ where: { id: { in: bookingIds } }, select: { id: true, cancelledAt: true } })).map(
      (row) => [row.id, row.cancelledAt],
    ),
  );
  const bookings = changed.map((row) => {
    const at = parseInstant(cancelled.get(row.bookingId) ?? "");
    return { ...row, cancelledOn: at ? String(clubCalendarDateOf(at, zone)) : null };
  });

  const payments = await db.payment.findMany({
    where: { bookingId: { in: bookingIds } },
    select: { id: true, bookingId: true, source: true, refundedAmountCents: true, xeroInvoiceId: true },
    orderBy: { id: "asc" },
  });

  const result: RestoreDispositionMeasure = {
    bookings,
    legacyCash: [],
    reversalFloor: [],
    shortfallAudit: [],
    capacityRace: [],
    capOverflow: [],
  };

  for (const payment of payments) {
    const { todayCents, afterCents } = credit.get(payment.bookingId)!;

    if (isRefundNoteGapPayment(payment)) {
      const evidence = await resolveStripeCashRefundEvidence(payment, db);
      if (evidence.source === "legacy-mirror") {
        const resolved = await readResolvedRefundCreditNoteCoverage(payment.id, db);
        result.legacyCash.push({
          paymentId: payment.id,
          bookingId: payment.bookingId,
          ...legacyCashChange({
            mirrorCents: Math.max(0, payment.refundedAmountCents),
            paidAnotherWay: await readPaidAnotherWayCash(db, payment.id),
            coveredCents: await sumRefundCreditNoteCoverageCents(payment.id, resolved, db),
            todayCreditCents: todayCents,
            afterCreditCents: afterCents,
          }),
        });
      }
    }

    const loaded = await loadPaymentWithTransactions(db, payment.id);
    if (loaded) {
      const inputs = await readPaymentRefundedFloorInputs(db, loaded);
      result.reversalFloor.push({
        paymentId: payment.id,
        bookingId: payment.bookingId,
        floorTodayCents: expectedRefundedFloorCents({ ...inputs, accountCreditCents: todayCents }),
        floorAfterCents: expectedRefundedFloorCents({ ...inputs, accountCreditCents: afterCents }),
      });
    }

    if (payment.source === "STRIPE") {
      const handBacks = await countPaidAnotherWayHandBacks(db, payment.id, payment.bookingId);
      result.capOverflow.push({
        paymentId: payment.id,
        bookingId: payment.bookingId,
        paidAnotherWayToday: paidAnotherWayFrom(handBacks, todayCents),
        paidAnotherWayAfter: paidAnotherWayFrom(handBacks, afterCents),
      });
    }
  }

  // A whole-table read, as the audit's own command makes it; only the changed bookings' findings are kept.
  for (const finding of (await auditRefundedTotalShortfallsInSnapshot(db)).findings) {
    const row = credit.get(finding.bookingId);
    if (!row) continue;
    result.shortfallAudit.push({ paymentId: finding.paymentId, bookingId: finding.bookingId, ...shortfallChange(finding, row.afterCents) });
  }

  const tasks = await db.manualRefundTask.findMany({
    where: { bookingId: { in: bookingIds }, status: "OPEN" },
    select: { id: true, kind: true, occurrenceKey: true, bookingId: true },
    orderBy: { id: "asc" },
  });
  for (const task of tasks) {
    if (capacityRaceShortfallIntentId(task) === null) continue;
    const { todayCents, afterCents } = credit.get(task.bookingId)!;
    result.capacityRace.push({
      taskId: task.id,
      bookingId: task.bookingId,
      refusesToday: capacityRaceRefusesForAccountCredit(todayCents),
      refusesAfter: capacityRaceRefusesForAccountCredit(afterCents),
    });
  }
  return result;
}

/** The measurement, in one read-only snapshot the server refuses to write in. */
export async function measureRestoreDisposition(
  client: Pick<PrismaClient, "$transaction">,
  zone: ClubTimeZone,
  read: typeof readRestoreDispositionMeasure = readRestoreDispositionMeasure,
): Promise<RestoreDispositionMeasure> {
  return withReadOnlySnapshot(client, (tx) => read(tx, zone), { maxWait: 10_000, timeout: 300_000 });
}

function sum<T>(rows: readonly T[], cents: (row: T) => number): number {
  return rows.reduce((total, row) => total + cents(row), 0);
}

/**
 * The `--json` output without `--list`: counts and cents per reader, no booking,
 * payment or task id, so it can be posted on the public issue as it stands.
 */
export function restoreDispositionAggregates(measure: RestoreDispositionMeasure) {
  const cash = measure.legacyCash.filter((row) => row.cashTodayCents !== row.cashAfterCents || row.gapTodayCents !== row.gapAfterCents);
  const floor = measure.reversalFloor.filter((row) => row.floorTodayCents !== row.floorAfterCents);
  return {
    bookings: measure.bookings.length,
    payments: new Set(measure.reversalFloor.map((row) => row.paymentId)).size,
    dispositionTodayCents: sum(measure.bookings, (row) => row.todayCents),
    dispositionAfterCents: sum(measure.bookings, (row) => row.afterCents),
    legacyCash: {
      payments: cash.length,
      cashTodayCents: sum(cash, (row) => row.cashTodayCents),
      cashAfterCents: sum(cash, (row) => row.cashAfterCents),
      gapTodayCents: sum(cash, (row) => row.gapTodayCents),
      gapAfterCents: sum(cash, (row) => row.gapAfterCents),
    },
    reversalFloor: {
      payments: floor.length,
      floorTodayCents: sum(floor, (row) => row.floorTodayCents),
      floorAfterCents: sum(floor, (row) => row.floorAfterCents),
    },
    shortfallAudit: {
      rows: measure.shortfallAudit.length,
      drops: measure.shortfallAudit.filter((row) => row.drops).length,
      shortfallTodayCents: sum(measure.shortfallAudit, (row) => row.shortfallTodayCents),
      shortfallAfterCents: sum(measure.shortfallAudit, (row) => row.shortfallAfterCents),
    },
    capacityRace: {
      openTasks: measure.capacityRace.length,
      wouldStopRefusingForAccountCredit: measure.capacityRace.filter((row) => row.refusesToday && !row.refusesAfter).length,
    },
    capOverflow: { paymentsReworded: measure.capOverflow.filter((row) => row.paidAnotherWayToday !== row.paidAnotherWayAfter).length },
  };
}

/** Plain English, aggregates by default; booking, payment and task ids only with `list`. Never a name or email. */
export function formatRestoreDispositionMeasure(measure: RestoreDispositionMeasure, options?: { list?: boolean }): string {
  const money = formatCentsPlain;
  const list = options?.list ?? false;
  const lines: string[] = [];
  const { bookings } = measure;
  const paymentCount = new Set(measure.reversalFloor.map((row) => row.paymentId)).size;
  lines.push(
    `Bookings whose account-credit disposition changes under the one restore rule: ${bookings.length} (${paymentCount} payment(s) on them)`,
    `  Disposition today ${money(sum(bookings, (b) => b.todayCents))}, after ${money(sum(bookings, (b) => b.afterCents))}`,
  );
  if (list) for (const b of bookings) lines.push(`    booking ${b.bookingId}, cancelled ${b.cancelledOn ?? "(no date)"}: ${money(b.todayCents)} -> ${money(b.afterCents)}`);

  const cash = measure.legacyCash.filter((row) => row.cashTodayCents !== row.cashAfterCents || row.gapTodayCents !== row.gapAfterCents);
  lines.push(
    `1. Legacy cash and refund-note gap (nightly self-heal): ${cash.length} payment(s) change`,
    `  Cash today ${money(sum(cash, (r) => r.cashTodayCents))}, after ${money(sum(cash, (r) => r.cashAfterCents))}`,
    `  Uncovered refund-note gap (before the self-heal leaves a paid-another-way close's share to that close's own note): today ${money(sum(cash, (r) => r.gapTodayCents))}, after ${money(sum(cash, (r) => r.gapAfterCents))} (increase ${money(sum(cash, (r) => r.gapAfterCents - r.gapTodayCents))})`,
  );
  if (list) for (const r of cash) lines.push(`    payment ${r.paymentId} (booking ${r.bookingId}): cash ${money(r.cashTodayCents)} -> ${money(r.cashAfterCents)}, gap ${money(r.gapTodayCents)} -> ${money(r.gapAfterCents)}`);

  const floor = measure.reversalFloor.filter((row) => row.floorTodayCents !== row.floorAfterCents);
  lines.push(
    `2. Refund-reversal floor: ${floor.length} payment(s) change`,
    `  Floor today ${money(sum(floor, (r) => r.floorTodayCents))}, after ${money(sum(floor, (r) => r.floorAfterCents))} (floor lowered by at most ${money(sum(floor, (r) => r.floorTodayCents - r.floorAfterCents))})`,
  );
  if (list) for (const r of floor) lines.push(`    payment ${r.paymentId} (booking ${r.bookingId}): ${money(r.floorTodayCents)} -> ${money(r.floorAfterCents)}`);

  const drops = measure.shortfallAudit.filter((row) => row.drops);
  lines.push(
    `3. Refunded-total shortfall audit: ${drops.length} of ${measure.shortfallAudit.length} row(s) on these bookings drop`,
    `  Shortfall today ${money(sum(measure.shortfallAudit, (r) => r.shortfallTodayCents))}, after ${money(sum(measure.shortfallAudit, (r) => r.shortfallAfterCents))}`,
  );
  if (list) for (const r of measure.shortfallAudit) lines.push(`    payment ${r.paymentId} (booking ${r.bookingId}): ${money(r.shortfallTodayCents)} -> ${money(r.shortfallAfterCents)}${r.drops ? " (drops)" : ""}`);

  const unrefused = measure.capacityRace.filter((row) => row.refusesToday && !row.refusesAfter);
  lines.push(`4. Capacity-race correction: ${unrefused.length} of ${measure.capacityRace.length} open task(s) would stop refusing for account credit (the account-credit check only; an earlier check, such as a charge before the refund ledger, may still refuse)`);
  if (list) for (const r of unrefused) lines.push(`    task ${r.taskId} (booking ${r.bookingId})`);

  const reworded = measure.capOverflow.filter((row) => row.paidAnotherWayToday !== row.paidAnotherWayAfter);
  lines.push(`5. Card-refund cap-overflow alert: ${reworded.length} card payment(s) would change wording, from "paid back another way" to "record drift"`);
  if (list) for (const r of reworded) lines.push(`    payment ${r.paymentId} (booking ${r.bookingId})`);

  return lines.join("\n");
}
