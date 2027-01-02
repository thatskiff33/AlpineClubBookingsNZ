// Entry module for the booking-vs-Xero audit and self-repair tool. This is a
// MANUAL diagnostic/repair tool (invoked only by scripts/xero-booking-repair.ts
// and its test, not on any live route/cron/webhook path). #1208 item 2 split
// its ~2,700 lines of private helpers into cohesive xero-booking-repair-*
// sub-modules; this module keeps the orchestrator + human-summary formatter and
// re-exports the types its consumers name.
// Import xero source modules directly, never the @/lib/xero facade (#1208).
export type {
  BookingXeroRepairRunReport,
  BookingXeroRepairScope,
} from "./xero-booking-repair-types";

import { assertXeroModuleOn } from "@/lib/xero-invoicing-guard";
import type {
  BookingXeroRepairPassReport,
  BookingXeroRepairRunReport,
  BookingXeroRepairRunSummary,
  BookingXeroRepairScope,
} from "./xero-booking-repair-types";
import type { RepairDependencies } from "./xero-booking-repair-deps";
import { getDependencies } from "./xero-booking-repair-deps";
import { loadAuditData } from "./xero-booking-repair-load";
import { classifyBookingContext } from "./xero-booking-repair-classify";
import {
  applyActionsForPass,
  buildPassReport,
} from "./xero-booking-repair-passes";
import { createCountMap } from "./xero-booking-repair-utils";
import { getCapturedRepairTransactions } from "./xero-booking-repair-payments";
import { readLateCaptureRefundsPaidAnotherWay } from "@/lib/late-capture-paid-another-way";
import { loadKeptChangeCaptureEvidence } from "./xero-booking-repair-kept-change-evidence";
import type { ClubFormat } from "@/lib/club-format";
import { formatCents } from "@/lib/utils";
import { labelPaidBackRefundRequests } from "./xero-booking-repair-request-notes";
import { classifyOrganiserBillingRepair, withOrganiserBillingFindings } from "./xero-booking-repair-organiser-billing";
import { HISTORICAL_CARD_REFUND_NOTE_ACTION_PREFIX, historicalCardRefundRepair } from "./xero-booking-repair-historical-card-refunds";
import { assertHistoricalCardRefundRecording, refuseUnknownHistoricalCardRefundActor } from "./xero-booking-repair-historical-card-refund-record";

const MAX_APPLY_PASSES = 3;

/**
 * #3924 round 7 (money M2, `INV-PAY-122`): each APPROVED capture's close of its
 * card refund as paid another way, on its approval task's entry, for the
 * receipt finding (`PAID_ANOTHER_WAY_LATE_CAPTURE_WITHOUT_XERO_RECEIPT`).
 * Round 8: with, for a close whose note waits for the receipt, where the
 * receipt and the note stand (`PAID_ANOTHER_WAY_REFUND_NOTE_NOT_QUEUED`).
 * Round 9: and the close's amount in the club's format
 * (`PAID_ANOTHER_WAY_REFUND_NOTE_RECORD_BY_HAND`). Round 11: for every close
 * of an approved capture, and the amount is what is left to record by hand.
 */
async function withPaidAnotherWayCloses(
  contexts: Awaited<ReturnType<typeof loadAuditData>>,
  deps: RepairDependencies,
  format: ClubFormat,
) {
  const approved = contexts.flatMap((context) =>
    [...context.lateCaptureTasks].filter(([, task]) => task.status === "COMPLETED").map(([intent]) => intent),
  );
  const closes = await readLateCaptureRefundsPaidAnotherWay(approved, deps.prisma);
  for (const context of contexts) {
    for (const [intent, task] of context.lateCaptureTasks) {
      const close = closes.get(intent);
      if (!close) continue;
      if (task.status !== "COMPLETED") {
        task.paidAnotherWayClose = close;
        continue;
      }
      // Round 11: every approved capture's close, whatever its plan - the
      // close's finding, not the kept invoice's, answers its capture.
      const receiptState = await deps.readPaidAnotherWayReceiptState(intent);
      // #4381 (`INV-PAY-144`): a closed change capture is split by its change's evidence, as a kept one is.
      await withKeptChangeCaptureEvidence(context, { paymentIntentId: intent, taskId: task.taskId }, deps);
      task.paidAnotherWayClose = {
        ...close,
        receiptState,
        // Round 9: named in the club's format by the record-by-hand finding;
        // round 11: what is left to record by hand.
        amountLabel: formatCents(receiptState.recordByHandCents, format),
        // Round 14: named apart, to check in Xero first.
        cardNoteMayBeInXeroLabel: formatCents(receiptState.cardNoteMayBeInXeroCents, format),
        // #4381: named by the finding for a close with no note raised and none queued.
        paidBackLabel: formatCents(receiptState.close?.amountCents ?? 0, format),
      };
    }
  }
  return contexts;
}

/**
 * #4381: the kept-change evidence (`loadKeptChangeCaptureEvidence`) of an
 * approved capture whose refund was closed paid another way, beside the kept
 * captures' the load read - the same reading, for the close's finding and
 * the change's supplementary-invoice check (`keptInvoiceBillsChange`).
 */
async function withKeptChangeCaptureEvidence(
  context: Awaited<ReturnType<typeof loadAuditData>>[number],
  { paymentIntentId, taskId }: { paymentIntentId: string; taskId: string },
  deps: RepairDependencies,
): Promise<void> {
  const tasks = new Map([[context.booking.id, new Map([[paymentIntentId, { id: taskId }]])]]);
  const loaded = await loadKeptChangeCaptureEvidence(deps.prisma, [context.booking], tasks);
  const found = loaded.get(context.booking.id)?.get(paymentIntentId);
  if (!found) return;
  context.keptChangeCaptures = new Map([...(context.keptChangeCaptures ?? []), [paymentIntentId, found]]);
}

/**
 * #3924 round 12 (`LATE_CAPTURE_CARD_REFUND_RECORD_BY_HAND`): on a cancelled
 * booking, each late capture's card refunds no note will answer
 * (`readLateCaptureCardRefundsByHand`), named in the club's format - round
 * 14: with, apart, those a card note sent without a reply may answer; #4383:
 * and those above what a capped receipt recorded.
 */
async function withLateCaptureCardRefundsByHand(
  contexts: Awaited<ReturnType<typeof loadAuditData>>,
  deps: RepairDependencies,
  format: ClubFormat,
) {
  for (const context of contexts) {
    const payment = context.booking.payment;
    if (context.booking.status !== "CANCELLED" || !payment) continue;
    const intents = getCapturedRepairTransactions(payment).flatMap((transaction) =>
      transaction.stripePaymentIntentId ? [transaction.stripePaymentIntentId] : [],
    );
    if (intents.length === 0) continue;
    const byHand = await deps.readLateCaptureCardRefundsByHand(payment.id, intents);
    context.lateCaptureCardRefundsByHand = new Map(
      [...byHand].map(([intent, { byHandCents, mayBeInXeroCents, aboveRecordedCents, sweptBeforeCutover }]) => [
        intent,
        {
          ...(sweptBeforeCutover ? { sweptBeforeCutover } : {}),
          cents: byHandCents,
          amountLabel: formatCents(byHandCents, format),
          mayBeInXeroCents,
          mayBeInXeroLabel: formatCents(mayBeInXeroCents, format),
          aboveRecordedCents,
          aboveRecordedLabel: formatCents(aboveRecordedCents, format),
        },
      ]),
    );
  }
  return contexts;
}

async function runSinglePass(
  pass: number,
  scope: BookingXeroRepairScope,
  deps: RepairDependencies,
  format: ClubFormat,
) {
  const loaded = await withPaidAnotherWayCloses(await loadAuditData(scope, deps), deps, format);
  const contexts = await withLateCaptureCardRefundsByHand(loaded, deps, format);
  // #4231: each paid-back request's amount in the club's format, for its finding.
  const bookings = [];
  for (const context of contexts) {
    // #4299 (F5): an organiser-paid bank place's billing findings join its ordinary ones.
    const ordinary = classifyBookingContext(labelPaidBackRefundRequests(context, format));
    const withOrganiser = withOrganiserBillingFindings(ordinary, await classifyOrganiserBillingRepair(context, deps));
    // #5269: card refunds made before each one got its own note. Read-only here.
    const payment = context.booking.payment;
    if (!payment || payment.source !== "INTERNET_BANKING") {
      bookings.push(withOrganiser);
      continue;
    }
    const historical = await historicalCardRefundRepair({ bookingId: context.booking.id, paymentId: payment.id }, deps.prisma, format);
    bookings.push(historical.findings.length === 0 ? withOrganiser : {
      ...withOrganiser,
      findings: [...withOrganiser.findings, ...historical.findings],
      actions: [...withOrganiser.actions, ...historical.actions],
    });
  }
  return buildPassReport(pass, bookings);
}

export async function runBookingXeroRepair(
  format: ClubFormat,
  options?: {
  scope?: BookingXeroRepairScope;
  apply?: boolean;
  /**
   * #1491: exact action keys (from a prior dry-run report) an operator has
   * confirmed and wants executed even though they are not safeToAutoApply —
   * e.g. a verified genuine late capture's AUTO_REFUND_LATE_CAPTURED_PAYMENT.
   * Only honored in apply mode.
   */
  applyActionKeys?: string[];
  /** #5269: the Xero number of a credit note already raised by hand, for one historical card-refund action. */
  creditNoteNumber?: string;
  /** #5269: the member recording that note. Required with the historical action. */
  actorMemberId?: string;
  dependencies?: Partial<RepairDependencies>;
}): Promise<BookingXeroRepairRunReport> {
  const scope = options?.scope ?? { all: true };
  const apply = options?.apply ?? false;
  const forcedActionKeys = new Set(apply ? options?.applyActionKeys ?? [] : []);
  assertHistoricalCardRefundRecording({
    apply,
    actionKeys: [...forcedActionKeys],
    creditNoteNumber: options?.creditNoteNumber,
    actorMemberId: options?.actorMemberId,
  });
  if (apply && [...forcedActionKeys].some((key) => key.startsWith(HISTORICAL_CARD_REFUND_NOTE_ACTION_PREFIX))) {
    await refuseUnknownHistoricalCardRefundActor(options?.actorMemberId ?? "");
  }
  if ([...forcedActionKeys].filter((key) => key.startsWith("queue:organiser-historical:")).length > 50) {
    throw new Error("Review and apply at most 50 historical organiser invoices per run.");
  }
  // #5655 (`INV-INT-059`): applying sends; a dry run only reads, so it still works.
  if (apply) await assertXeroModuleOn();
  const deps = getDependencies(options?.dependencies);
  const startedAt = new Date();
  const xeroConnectionAvailable = await deps.isXeroConnected().catch(() => false);

  const passes: BookingXeroRepairPassReport[] = [];
  const maxPasses = apply ? MAX_APPLY_PASSES : 1;

  for (let pass = 1; pass <= maxPasses; pass += 1) {
    const passReport = await runSinglePass(pass, scope, deps, format);
    passes.push(passReport);

    if (!apply) {
      break;
    }

    const hasPlannedActions = passReport.bookings.some((booking) =>
      booking.actions.some(
        (action) =>
          (action.safeToAutoApply || forcedActionKeys.has(action.key)) &&
          action.status === "planned"
      )
    );
    if (!hasPlannedActions) {
      break;
    }

    const hasStateChanges = await applyActionsForPass(
      passReport.bookings,
      deps,
      xeroConnectionAvailable,
      format,
      forcedActionKeys,
      options?.creditNoteNumber,
      options?.actorMemberId,
    );
    if (!hasStateChanges) {
      break;
    }
  }

  // `maxPasses` is at least one, so the loop above always recorded a pass. A
  // report with no pass would have no scan to summarise and no findings to
  // count, and there is nothing to put in its place (#2800).
  const finalPass = passes.at(-1);
  if (finalPass === undefined) {
    throw new Error(
      "Booking Xero repair produced no pass report; the pass budget must be at least one.",
    );
  }
  const finalBookingsWithFindings = finalPass.bookings.filter(
    (booking) => booking.findings.length > 0
  );
  const allActions = passes.flatMap((pass) =>
    pass.bookings.flatMap((booking) => booking.actions)
  );
  const summary: BookingXeroRepairRunSummary = {
    bookingsScanned: finalPass.bookingsScanned,
    bookingsWithFindings: finalPass.bookingsWithFindings,
    findingsByCode: createCountMap(
      finalPass.bookings.flatMap((booking) =>
        booking.findings.map((finding) => finding.code)
      )
    ),
    actionsByType: createCountMap(allActions.map((action) => action.type)),
    actionStatuses: createCountMap(allActions.map((action) => action.status)),
    unmatchedForcedActionKeys: [...forcedActionKeys].filter(
      (key) => !allActions.some((action) => action.key === key)
    ),
    manualReviewBookings: finalBookingsWithFindings
      .filter((booking) =>
        booking.findings.some((finding) => finding.severity === "manual_review")
      )
      .map((booking) => booking.bookingId),
    xeroConnectionAvailable,
  };

  return {
    mode: apply ? "apply" : "dry-run",
    scope: {
      bookingId: scope.bookingId ?? null,
      // #2868: the scope now CARRIES the operator's `yyyy-MM-dd` days, so the
      // echo is the answer they gave rather than a re-derivation of it. It used
      // to run the scope's local-midnight `Date` back through `formatDateOnly`
      // — the canonical DATE-ONLY encoder, explicitly not for an instant — so a
      // sweep asked for `[1 Jul, 31 Jul]` under the `TZ=Pacific/Auckland` pin
      // printed `from=2026-06-30, to=2026-07-30` in its own header.
      from: scope.from ?? null,
      to: scope.to ?? null,
      all: Boolean(scope.all || (!scope.bookingId && !scope.from && !scope.to)),
    },
    startedAt: startedAt.toISOString(),
    completedAt: new Date().toISOString(),
    passes,
    summary,
  };
}

export function formatBookingXeroRepairHumanSummary(
  report: BookingXeroRepairRunReport
) {
  const lines: string[] = [];
  lines.push(`Mode: ${report.mode}`);
  lines.push(
    `Scope: booking=${report.scope.bookingId ?? "all"}, from=${report.scope.from ?? "-"}, to=${report.scope.to ?? "-"}`
  );
  lines.push(`Bookings scanned: ${report.summary.bookingsScanned}`);
  lines.push(`Bookings with findings: ${report.summary.bookingsWithFindings}`);
  lines.push(
    `Xero connected: ${report.summary.xeroConnectionAvailable ? "yes" : "no"}`
  );

  if (Object.keys(report.summary.findingsByCode).length > 0) {
    lines.push("");
    lines.push("Findings:");
    for (const [code, count] of Object.entries(report.summary.findingsByCode)) {
      lines.push(`- ${code}: ${count}`);
    }
  }

  if (Object.keys(report.summary.actionStatuses).length > 0) {
    lines.push("");
    lines.push("Action Statuses:");
    for (const [status, count] of Object.entries(report.summary.actionStatuses)) {
      lines.push(`- ${status}: ${count}`);
    }
  }

  const actionableBookings = report.passes[report.passes.length - 1]?.bookings.filter(
    (booking) => booking.findings.length > 0
  ) ?? [];

  if (actionableBookings.length > 0) {
    lines.push("");
    lines.push("Bookings:");
    for (const booking of actionableBookings) {
      lines.push(
        `- ${booking.bookingId} (${booking.memberName}, ${booking.bookingStatus}, payment=${booking.paymentStatus ?? "none"})`
      );
      for (const finding of booking.findings) {
        lines.push(`  ${finding.code}: ${finding.summary}`);
      }
      for (const action of booking.actions) {
        // #1491: non-auto planned actions print their exact key so an
        // operator can hand-apply them with --apply --apply-action <key>.
        const keyHint =
          !action.safeToAutoApply && action.status === "planned"
            ? ` [--apply-action ${action.key}]`
            : "";
        lines.push(`  action ${action.type}: ${action.status}${action.resultMessage ? ` - ${action.resultMessage}` : ""}${keyHint}`);
      }
    }
  }

  return lines.join("\n");
}
