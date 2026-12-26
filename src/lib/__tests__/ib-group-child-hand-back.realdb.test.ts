/**
 * Real-PostgreSQL proof of #3949 (`INV-PAY-137`; owner decisions on #3949, 15
 * and 21 Oct 2026): an edit's or an approved appeal's bank-transfer refund on a
 * joiner's booking the group organiser paid for by internet banking is paid back
 * to the ORGANISER and recorded on the child's payment mirror - the way the
 * group cancel records its own refunds on a child - never through
 * `applyLocalRefundAllocation`, which finds no captured transaction behind the
 * mirror and used to refuse every amount.
 *
 * Driven through the real writers: the group settle (the paid combined
 * invoice's inbound reconcile), the edit's ledger rows and its hand-back raiser,
 * the completion door (`resolveManualRefundTask`), the reopen door, and the real
 * organiser cancel, including a re-drive of one interrupted after its plan was
 * frozen (the reaper's resume path calls the same function). After each step the
 * booking-ledger census reads the child as agreeing - nothing left in flight.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions, which
 * imports this file so CI reaches it; it owns and cleans its own `race-3949-`
 * fixtures.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { BookingLedgerCensusReport } from "@/lib/booking-ledger-projection-census-report";
import { HAND_BACK_CENSUS_CLASSES, memberMoneyEventKeys } from "@/lib/member-money";
import { HAND_BACK_DISMISS_REASON_REQUIRED } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { cleanHistories, historyNames, postHistoryEdit, seedHistoryFixtures } from "@/lib/__tests__/support/booking-ledger-history";
import {
  cancelGroupHistory,
  createGroupHistory,
  GROUP_CHILD_CENTS,
  GROUP_NIGHT_CENTS,
  groupHistory,
  settleGroupHistory,
  type GroupHistory,
} from "@/lib/__tests__/support/booking-ledger-group-history";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { memberMoneyTestContext } from "@/lib/__tests__/support/member-money-fixtures";
import { readMemberMoneyApplicationState } from "@/lib/member-money/internal/application-read";
import { memberMoneyConservationProblems } from "@/lib/member-money/internal/application-state";
import type { CalendarDate } from "@/lib/club-time";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-3949-";
const NAMES = historyNames(PREFIX);
const D2 = new Date("2027-10-02T00:00:00.000Z");
/** Who paid, as the refusals read it: the organiser, by internet banking. */
const GROUP_PAID = { organiserSettled: true, parentBookingId: "organiser", payment: { source: "INTERNET_BANKING" } };
/** The edit's reduction: one night $15 cheaper. */
const EDIT_CENTS = 1_500;
/** The journal context the raisers post their refund debt (R05) under. */
const JOURNAL = memberMoneyTestContext();

let prisma: PrismaClient;
let resolution: typeof import("@/lib/manual-refund-task-resolution");
let reopenDoor: typeof import("@/lib/manual-refund-task-reopen");
let copy: typeof import("@/lib/manual-refund-task-copy");
let censusStore: typeof import("@/lib/booking-ledger-projection-census-store");

async function census(): Promise<BookingLedgerCensusReport> {
  return censusStore.censusBookingLedgerProjection(prisma);
}

/**
 * #5185: the member-money journal's hand-back checks (the hand-back census, report v3) are read apart from the legacy
 * ledger's: `about` proves the legacy ledger, and `journalHandBackChecks` the journal where a case asserts it. Several
 * cases start from a row dismissed by a direct write (`dismissedBeforeRefusal`), which leaves its debt live as an
 * earlier release did, so the journal's checks are not asserted on every case.
 */
const JOURNAL_HAND_BACK_CHECKS: readonly string[] = [...HAND_BACK_CENSUS_CLASSES, "JOURNAL_REFUND_PAYABLE"];

/** #5480: what the journal's hand-back checks say about one booking: their findings and v3's disagreements. */
function journalHandBackChecks(report: BookingLedgerCensusReport, bookingId: string): string[] {
  return [
    ...report.integrity.findings.filter((finding) => finding.bookingId === bookingId && JOURNAL_HAND_BACK_CHECKS.includes(finding.kind)).map((finding) => `${finding.kind} ${finding.lineId}`),
    ...report.disagreements.filter((row) => row.bookingId === bookingId && JOURNAL_HAND_BACK_CHECKS.includes(row.identity)).map((row) => `${row.identity} ${row.columnCents}/${row.ledgerCents}`),
  ];
}

/** The booking's member-money journal by account, in cents: debits positive, credits negative, settled accounts left out. */
async function journalBalances(bookingId: string): Promise<Record<string, number>> {
  const lines = await prisma.memberMoneyLine.findMany({ where: { bookingId }, select: { account: true, side: true, amountCents: true } });
  const out: Record<string, number> = {};
  for (const line of lines) out[line.account] = (out[line.account] ?? 0) + (line.side === "DEBIT" ? 1 : -1) * line.amountCents;
  return Object.fromEntries(Object.entries(out).filter(([, cents]) => cents !== 0));
}

/** Everything the census says about one booking, the journal's hand-back checks aside. */
function about(report: BookingLedgerCensusReport, bookingId: string) {
  return {
    disagreements: report.disagreements.filter((row) => row.bookingId === bookingId && !JOURNAL_HAND_BACK_CHECKS.includes(row.identity)),
    coverage: Object.entries(report.coverage).flatMap(([kind, ids]) => (ids.includes(bookingId) ? [kind] : [])),
    integrity: report.integrity.findings.filter((finding) => finding.bookingId === bookingId && !JOURNAL_HAND_BACK_CHECKS.includes(finding.kind)).map((finding) => finding.kind),
    classes: Object.entries(report.classes).flatMap(([name, entry]) =>
      entry.instances.filter((instance) => instance.bookingId === bookingId).map((instance) => `${name}:${instance.identity}`),
    ),
  };
}
const NOTHING = { disagreements: [], coverage: [], integrity: [], classes: [] };
/** A hand-back paid back by bank transfer reads as every such completion does: its BANK_REFUND matched to its task. */
const PAID_BACK = { ...NOTHING, classes: ["REFUND_MIRROR_HAND_BACK:REFUNDED"] };

async function settledGroup(key: string): Promise<GroupHistory> {
  const g = groupHistory(PREFIX, key, "INTERNET_BANKING", 2);
  await createGroupHistory(prisma, NAMES, g);
  await settleGroupHistory(g);
  return g;
}

/** The edit door's own rows and lines, then its hand-back raiser on the child as it stands (#3827). */
async function editHandBack(childId: string, key: string): Promise<string> {
  const modificationId = `${childId}-${key}`;
  await postHistoryEdit(prisma, NAMES, childId, modificationId, {
    reprice: { guestId: `${childId}-g1`, stayDate: D2, priceCents: GROUP_NIGHT_CENTS - EDIT_CENTS },
    changeFeeCents: 0,
  });
  const { raiseEditRefundHandBackIfOwed } = await import("@/lib/edit-refund-hand-back");
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const booking = await tx.booking.findUniqueOrThrow({ where: { id: childId }, include: { payment: true } });
    expect(
      await raiseEditRefundHandBackIfOwed(tx, {
        bookingId: childId,
        paymentId: booking.payment!.id,
        bookingModificationId: modificationId,
        adjusted: { refundAmountCents: EDIT_CENTS, hasSucceededPayment: false, refundHeldForDispute: false },
        editLabel: "date change",
        booking,
        // #5480: with its refund debt (R05), as every real edit door raises it.
        journal: JOURNAL,
        actorMemberId: NAMES.officerId,
      }),
    ).toBe(true);
  });
  const task = await prisma.manualRefundTask.findUniqueOrThrow({ where: { occurrenceKey: `edit-refund-hand-back:${modificationId}` }, select: { id: true, reason: true } });
  // The officer is told whose account the money goes to (owner decision, 21 Oct 2026).
  expect(task.reason).toContain("to the group organiser by bank transfer");
  return task.id;
}

/** An approved appeal's bank-transfer part, raised by the approval's own writer under lock(1). */
async function appealHandBack(childId: string, cents: number): Promise<string> {
  const request = await prisma.refundRequest.create({
    data: { bookingId: childId, memberId: NAMES.memberId, reason: "race 3949 appeal", requestedAmountCents: cents, status: "APPROVED", approvedAmountCents: cents, reviewedBy: NAMES.officerId, reviewedAt: new Date("2026-06-20T00:00:00.000Z") },
    select: { id: true },
  });
  const { raiseRefundRequestHandBack } = await import("@/lib/edit-refund-hand-back");
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const booking = await tx.booking.findUniqueOrThrow({ where: { id: childId }, include: { payment: true } });
    expect(await raiseRefundRequestHandBack(tx, { bookingId: childId, paymentId: booking.payment!.id, refundRequestId: request.id, amountCents: cents, booking,
      journal: JOURNAL, actorMemberId: NAMES.officerId })).toBe(1); // #5480: with its R05, as the approval raises it
  });
  const task = await prisma.manualRefundTask.findUniqueOrThrow({ where: { occurrenceKey: `refund-request-hand-back:${request.id}` }, select: { id: true, reason: true } });
  expect(task.reason).toContain("to the group organiser by bank transfer");
  return task.id;
}

const complete = (taskId: string) =>
  resolution.resolveManualRefundTask(
    { taskId, resolution: "completed", note: null, actingMemberId: NAMES.officerId, confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", recordedNightPrices: null },
    CLUB_FORMAT_TEST,
  );
const dismiss = (taskId: string, dismissReason: "raised-in-error" | "club-keeps" | null = null) =>
  resolution.resolveManualRefundTask({ taskId, resolution: "dismissed", note: "settled another way", actingMemberId: NAMES.officerId, recordedNightPrices: null, dismissReason }, CLUB_FORMAT_TEST);
/**
 * #4516, #5355 (owner decisions, 14 and 15 Nov 2026): an officer's dismissal of a journal hand-back needs its reason.
 * The reopen cases below start from a row an earlier release (or the old colour mid-deploy) dismissed with none, so it
 * is written as that.
 */
const dismissedBeforeRefusal = async (taskId: string) => {
  await expect(dismiss(taskId)).rejects.toMatchObject({ status: 400, message: HAND_BACK_DISMISS_REASON_REQUIRED });
  expect((await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: taskId } })).status).toBe("OPEN");
  await prisma.manualRefundTask.update({ where: { id: taskId }, data: { status: "DISMISSED", note: "settled another way", completedAt: new Date(), completedByMemberId: NAMES.officerId } });
};
const reopen = (taskId: string) => reopenDoor.reopenManualRefundTask({ taskId, actingMemberId: NAMES.officerId, note: "dismissed by mistake" });

const payment = (bookingId: string) =>
  prisma.payment.findUniqueOrThrow({ where: { bookingId }, select: { status: true, amountCents: true, refundedAmountCents: true } });
const settlementStatus = async (g: GroupHistory) => (await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: g.settlement } })).status;
const money = async (bookingId: string) =>
  (await prisma.bookingLedgerLine.findMany({ where: { bookingId, reversesLineId: null }, orderBy: { id: "asc" }, select: { kind: true, amountCents: true, anchorKind: true } }))
    .filter((line) => ["BANK_RECEIPT", "BANK_REFUND", "CANCELLATION_FEE"].includes(line.kind))
    .map((line) => `${line.kind}:${line.anchorKind}:${line.amountCents}`)
    .sort();

(RUN ? describe : describe.skip)("#3949: a hand-back on a joiner the organiser paid for by internet banking, against PostgreSQL", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "IB group child hand-back (#3949)");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    resolution = await import("@/lib/manual-refund-task-resolution");
    reopenDoor = await import("@/lib/manual-refund-task-reopen");
    copy = await import("@/lib/manual-refund-task-copy");
    censusStore = await import("@/lib/booking-ledger-projection-census-store");
    await cleanHistories(prisma, PREFIX);
    await seedHistoryFixtures(prisma, PREFIX);
  }, 300_000);

  afterAll(async () => {
    if (!prisma) return;
    await cleanHistories(prisma, PREFIX);
  }, 120_000);

  it("an edit's hand-back on a live child completes onto its mirror; the group's settlement is untouched and nothing is left in flight", async () => {
    const g = await settledGroup("live-edit");
    const [edited] = g.children;
    const taskId = await editHandBack(edited!, "m1");
    // Open on a live booking, it is owed and nothing disagrees.
    expect(about(await census(), edited!)).toEqual(NOTHING);

    await complete(taskId);

    expect(await payment(edited!)).toEqual({ status: "PARTIALLY_REFUNDED", amountCents: GROUP_CHILD_CENTS, refundedAmountCents: EDIT_CENTS });
    expect(await settlementStatus(g)).toBe("SUCCEEDED");
    expect(await money(edited!)).toEqual([`BANK_RECEIPT:GROUP_SETTLEMENT:${GROUP_CHILD_CENTS}`, `BANK_REFUND:REVIEW_TASK:${-EDIT_CENTS}`]);
    const event = await prisma.bookingEvent.findFirstOrThrow({ where: { bookingId: edited!, type: "REFUNDED" }, select: { amountCents: true, snapshot: true } });
    expect(event).toEqual({ amountCents: EDIT_CENTS, snapshot: { kind: "edit_refund_hand_back_completed", manualRefundTaskId: taskId } });
    const report = await census();
    expect(about(report, edited!)).toEqual(PAID_BACK);
    expect(journalHandBackChecks(report, edited!)).toEqual([]); // #5480
    // COMPLETED is terminal: neither a second completion nor a reopen moves it again.
    await expect(complete(taskId)).rejects.toMatchObject({ status: 409 });
    await expect(reopen(taskId)).rejects.toMatchObject({ status: 409 });
    expect((await payment(edited!)).refundedAmountCents).toBe(EDIT_CENTS);
  }, 300_000);

  /**
   * #5480 review: an edit's financial review (a legacy open task: no door raises one since #4317) whose refund goes to
   * the organiser closes onto the child's mirror (`chooseReviewGroupSettlementMirrorRoute`), and its completion now
   * posts as a review closed by hand on the ordinary route does: R05 (scope `review`) for the confirmed cents, then
   * R14 by bank paying it, funded from no receipt. A journal refusal here would roll the officer's completion back,
   * so this proves the postings commit, balance, leave the hand-back checks clean and are not repeated by a replay.
   */
  it("an edit review closed onto the mirror posts its R05 and R14 by bank; the booking balances, the checks are clean, a replay posts nothing", async () => {
    const g = await settledGroup("review-mirror");
    const [child] = g.children;
    const guestId = `${child}-g1`;
    const modificationId = `${child}-parked`;
    // A parked edit's review, open against the child's own payment; its nights keep their prices, so the close needs none recorded.
    await prisma.bookingModification.create({ data: { id: modificationId, bookingId: child!, memberId: NAMES.officerId, modificationType: "BATCH_MODIFY", previousData: {}, newData: {} } });
    const booking = await prisma.booking.findUniqueOrThrow({ where: { id: child! }, select: { checkIn: true, checkOut: true, payment: { select: { id: true } } } });
    const day = (date: Date) => date.toISOString().slice(0, 10) as CalendarDate;
    const { raiseEditFinancialReviewTask } = await import("@/lib/edit-financial-review");
    const { taskId } = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      return raiseEditFinancialReviewTask({
        occurrence: { bookingId: child!, bookingGuestId: guestId, cause: "NO_STORED_NIGHT_PRICES", surrenderedNightDates: [day(D2)], addedNightDates: [],
          storedEvidence: { guestTotalCents: null, nightPrices: [] } },
        guestMemberId: NAMES.memberId, bookingCheckIn: day(booking.checkIn), bookingCheckOut: day(booking.checkOut),
        bookingModificationId: modificationId, paymentId: booking.payment!.id, guestsAddedByEdit: null, store: tx,
      });
    });
    const closeReview = () => resolution.resolveManualRefundTask(
      { taskId, resolution: "completed", note: "Priced from the booking's own payment history.", actingMemberId: NAMES.officerId,
        confirmedAmountCents: EDIT_CENTS, direction: "REFUND_TO_MEMBER", recordedNightPrices: null },
      CLUB_FORMAT_TEST,
    );

    await closeReview();

    // Onto the mirror: the organiser's bank refund recorded on the child, the group's settlement untouched.
    expect(await payment(child!)).toEqual({ status: "PARTIALLY_REFUNDED", amountCents: GROUP_CHILD_CENTS, refundedAmountCents: EDIT_CENTS });
    expect(await money(child!)).toEqual([`BANK_RECEIPT:GROUP_SETTLEMENT:${GROUP_CHILD_CENTS}`, `BANK_REFUND:REVIEW_TASK:${-EDIT_CENTS}`]);
    expect(await settlementStatus(g)).toBe("SUCCEEDED");
    const linesOf = async (eventKey: string) => (await prisma.memberMoneyEvent.findUniqueOrThrow({ where: { eventKey },
      select: { journal: { select: { lines: { select: { account: true, side: true, amountCents: true } } } } } })).journal!.lines
      .map((line) => `${line.side} ${line.account} ${line.amountCents}`).sort();
    // MUTATION: gating `postHandBackCompletion` on `local-allocation` again posts neither entry here.
    expect(await linesOf(memberMoneyEventKeys.refundObligation("review", taskId))).toEqual([`CREDIT REFUND_PAYABLE ${EDIT_CENTS}`, `DEBIT MEMBER_RECEIVABLE ${EDIT_CENTS}`]);
    expect(await linesOf(memberMoneyEventKeys.handBackPaid(taskId))).toEqual([`CREDIT BANK ${EDIT_CENTS}`, `DEBIT REFUND_PAYABLE ${EDIT_CENTS}`]);
    expect(memberMoneyConservationProblems(await prisma.$transaction((tx) => readMemberMoneyApplicationState(tx, child!)))).toEqual([]);
    const report = await census();
    expect(about(report, child!)).toEqual(PAID_BACK);
    expect(journalHandBackChecks(report, child!)).toEqual([]);

    // Replayed, the completion is refused and posts nothing more.
    const events = await prisma.memberMoneyEvent.count({ where: { sourceIdentity: { in: [child!, taskId] } } });
    await expect(closeReview()).rejects.toMatchObject({ status: 409 });
    expect(await prisma.memberMoneyEvent.count({ where: { sourceIdentity: { in: [child!, taskId] } } })).toBe(events);
    expect((await payment(child!)).refundedAmountCents).toBe(EDIT_CENTS);
  }, 300_000);

  it("an edit's: dismissed (before #4516) and reopened on a live child; after the group cancel a dismissal is refused naming the organiser, and paying it closes it", async () => {
    const g = await settledGroup("cancel-edit");
    const [edited, other] = g.children;
    const live = await editHandBack(edited!, "m1");
    await dismissedBeforeRefusal(live);
    await reopen(live);
    expect((await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: live } })).status).toBe("OPEN");

    await cancelGroupHistory(NAMES, g);
    // The plan halves each child's refundable base, the edited one net of the $15 still promised.
    const plan = (await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: g.settlement } })).refundPlan;
    expect(plan).toEqual({ [edited!]: (GROUP_CHILD_CENTS - EDIT_CENTS) / 2, [other!]: GROUP_CHILD_CENTS / 2 });
    await expect(dismiss(live, "raised-in-error")).rejects.toMatchObject({ status: 409, message: copy.editRefundHandBackDismissAfterCancelMessage(GROUP_PAID) });
    // Until it is paid, the census holds it as money the cancel counted as going back.
    expect(about(await census(), edited!)).toEqual({ ...NOTHING, classes: ["IN_FLIGHT_HAND_BACK:PRICE"] });

    await complete(live);

    const planned = (GROUP_CHILD_CENTS - EDIT_CENTS) / 2;
    expect(await payment(edited!)).toEqual({ status: "PARTIALLY_REFUNDED", amountCents: GROUP_CHILD_CENTS, refundedAmountCents: planned + EDIT_CENTS });
    expect(await settlementStatus(g)).toBe("SUCCEEDED");
    expect(await money(edited!)).toEqual(
      [`BANK_RECEIPT:GROUP_SETTLEMENT:${GROUP_CHILD_CENTS}`, `BANK_REFUND:GROUP_SETTLEMENT:${-planned}`, `BANK_REFUND:REVIEW_TASK:${-EDIT_CENTS}`, `CANCELLATION_FEE:CANCELLATION:${GROUP_CHILD_CENTS - planned - EDIT_CENTS}`].sort(),
    );
    // Open at the cancel it was IN_FLIGHT_HAND_BACK; paid, it is the hand-back's own matched refund.
    expect(about(await census(), edited!)).toEqual(PAID_BACK);
  }, 300_000);

  it("an edit's dismissed before the group cancel cannot be reopened after it, naming the organiser", async () => {
    const g = await settledGroup("reopen-after-cancel");
    const [edited] = g.children;
    const taskId = await editHandBack(edited!, "m1");
    await dismissedBeforeRefusal(taskId);
    await cancelGroupHistory(NAMES, g);

    await expect(reopen(taskId)).rejects.toMatchObject({ status: 409, message: copy.editRefundHandBackReopenAfterCancelMessage(GROUP_PAID) });
    expect((await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: taskId } })).status).toBe("DISMISSED");
  }, 300_000);

  it("an approved appeal's, after the group cancel: dismissed, reopened under its ceiling, then completed onto the mirror for all the payment still holds", async () => {
    const g = await settledGroup("appeal");
    const [child] = g.children;
    await cancelGroupHistory(NAMES, g);
    const planned = GROUP_CHILD_CENTS / 2;
    expect((await payment(child!)).refundedAmountCents).toBe(planned);
    // Every cent the cancel kept: the cap counts the OTHER open hand-backs, never this task's own amount.
    const remaining = GROUP_CHILD_CENTS - planned;
    const taskId = await appealHandBack(child!, remaining);

    await dismissedBeforeRefusal(taskId);
    await reopen(taskId);
    await complete(taskId);

    expect(await payment(child!)).toEqual({ status: "REFUNDED", amountCents: GROUP_CHILD_CENTS, refundedAmountCents: GROUP_CHILD_CENTS });
    expect(await settlementStatus(g)).toBe("SUCCEEDED");
    const event = await prisma.bookingEvent.findFirstOrThrow({ where: { bookingId: child!, type: "REFUNDED", amountCents: remaining, snapshot: { path: ["kind"], equals: "refund_request_hand_back_completed" } }, select: { snapshot: true } });
    expect(event.snapshot).toEqual({ kind: "refund_request_hand_back_completed", manualRefundTaskId: taskId });
    const report = await census();
    const found = about(report, child!);
    expect(found).toMatchObject({ disagreements: [], coverage: [], integrity: [] });
    expect(found.classes.filter((name) => name.startsWith("IN_FLIGHT"))).toEqual([]);
    // #5480: the appeal's debt, posted with its concession at the approval, is paid by the mirror completion's R14.
    expect(journalHandBackChecks(report, child!)).toEqual([]);
  }, 300_000);

  it("an approved appeal's the group organiser declined (#5740): the reversal takes back the debt the approval posted, whoever it names, and put back it is owed again", async () => {
    const g = await settledGroup("appeal-declined");
    const [child] = g.children;
    await cancelGroupHistory(NAMES, g);
    const before = await journalBalances(child!);
    const taskId = await appealHandBack(child!, 2_000);
    const approved = await journalBalances(child!);
    expect([(approved.GOODWILL ?? 0) - (before.GOODWILL ?? 0), (approved.REFUND_PAYABLE ?? 0) - (before.REFUND_PAYABLE ?? 0)]).toEqual([2_000, -2_000]);

    await dismiss(taskId, "club-keeps");

    expect(await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ status: "DISMISSED", dismissalOutcome: "CLUB_KEEPS" });
    expect(await journalBalances(child!)).toEqual(before);
    expect(journalHandBackChecks(await census(), child!)).toEqual([]);

    await reopen(taskId);
    expect(await journalBalances(child!)).toEqual(approved);
    expect(journalHandBackChecks(await census(), child!)).toEqual([]);
  }, 300_000);

  it("a hand-back past what the child's payment still holds is refused before the claim; the task stays OPEN", async () => {
    const g = await settledGroup("over-cap");
    const [child] = g.children;
    await cancelGroupHistory(NAMES, g);
    // The appeal's ceiling is enforced by its approval; this one is raised past it, as a stale row could be.
    const taskId = await appealHandBack(child!, GROUP_CHILD_CENTS);

    await expect(complete(taskId)).rejects.toMatchObject({ status: 400 });

    expect((await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: taskId } })).status).toBe("OPEN");
    expect((await payment(child!)).refundedAmountCents).toBe(GROUP_CHILD_CENTS / 2);
  }, 300_000);

  it("owner decision 22 Oct 2026: a joiner's own cancel refunds the organiser by a hand-back paid onto the mirror, on the card tier, live and after a paid edit hand-back; a later group cancel reconciles", async () => {
    // The card and credit tiers apart (50% card, 75% credit): the organiser's refund is the card tier's, never the credit tier's.
    await prisma.cancellationPolicy.updateMany({ where: { lodgeId: NAMES.lodgeId }, data: { creditRefundPercentage: 75 } });
    try {
      for (const afterEdit of [false, true]) {
        const g = await settledGroup(afterEdit ? "joiner-cancel-after-edit" : "joiner-cancel");
        const [joiner, other] = g.children;
        const editedCents = afterEdit ? EDIT_CENTS : 0;
        if (afterEdit) await complete(await editHandBack(joiner!, "m1"));
        const { cancelBooking } = await import("@/lib/booking-cancel");

        // The policy's card-tier half of what the organiser's payment still holds for the place, tiered as every refund to the organiser is.
        const dueCents = (GROUP_CHILD_CENTS - editedCents) / 2;
        const cancelled = await cancelBooking(joiner!, NAMES.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "credit");
        expect(cancelled, `afterEdit=${afterEdit}`).toMatchObject({
          status: 200,
          data: { refundMethod: "manual", refundAmountCents: dueCents, organiserRefund: { method: "organiser_by_hand", amountCents: dueCents } },
        });
        // Never the joiner's account credit, and the organiser's share is never read as unpaid (review H1).
        expect(await prisma.memberCredit.count({ where: { sourceBookingId: joiner! } })).toBe(0);
        expect(await payment(joiner!)).toEqual({ status: afterEdit ? "PARTIALLY_REFUNDED" : "SUCCEEDED", amountCents: GROUP_CHILD_CENTS, refundedAmountCents: editedCents });
        const task = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId: joiner!, occurrenceKey: null, status: "OPEN" }, select: { id: true, amountCents: true, reason: true } });
        expect(task.amountCents).toBe(dueCents);
        expect(task.reason).toContain("to the group organiser by bank transfer");
        expect(about(await census(), joiner!)).toEqual({ ...NOTHING, classes: [...(afterEdit ? PAID_BACK.classes : []), "IN_FLIGHT_HAND_BACK:PRICE"] });

        await complete(task.id);
        expect(await payment(joiner!)).toEqual({ status: "PARTIALLY_REFUNDED", amountCents: GROUP_CHILD_CENTS, refundedAmountCents: editedCents + dueCents });
        expect(await money(joiner!)).toEqual(
          [
            `BANK_RECEIPT:GROUP_SETTLEMENT:${GROUP_CHILD_CENTS}`,
            ...(afterEdit ? [`BANK_REFUND:REVIEW_TASK:${-EDIT_CENTS}`] : []),
            `BANK_REFUND:REVIEW_TASK:${-dueCents}`,
            `CANCELLATION_FEE:CANCELLATION:${GROUP_CHILD_CENTS - editedCents - dueCents}`,
          ].sort(),
        );
        const paidBack = await census();
        expect(about(paidBack, joiner!)).toEqual(PAID_BACK);
        // #5480 (was the M4d gap #5185 pinned): the cancel posted the hand-back's R05 and the mirror completion pays it
        // (R14, by bank, onto no receipt), so the journal's hand-back checks and report v3 read the joiner clean.
        // MUTATION: gating `postHandBackCompletion` on `local-allocation` again reports HAND_BACK_OBLIGATION_DRIFT and
        // HAND_BACK_PAID_WITHOUT_EVENT here, and v3 disagrees by the debt.
        expect(journalHandBackChecks(paidBack, joiner!)).toEqual([]);
        const r14 = await prisma.memberMoneyEvent.findUniqueOrThrow({ where: { eventKey: memberMoneyEventKeys.handBackPaid(task.id) },
          select: { journal: { select: { lines: { select: { account: true, side: true, amountCents: true } }, applications: { select: { amountCents: true } } } } } });
        expect(r14.journal!.lines.map((line) => `${line.side} ${line.account} ${line.amountCents}`).sort()).toEqual([`CREDIT BANK ${dueCents}`, `DEBIT REFUND_PAYABLE ${dueCents}`]);
        expect(r14.journal!.applications.map((application) => application.amountCents)).toEqual([dueCents]);

        // The organiser later cancels the group: the joiner's place is already gone, so only the other is refunded.
        await cancelGroupHistory(NAMES, g);
        expect((await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: g.settlement } })).refundPlan).toEqual({ [other!]: GROUP_CHILD_CENTS / 2 });
        expect((await payment(joiner!)).refundedAmountCents).toBe(editedCents + dueCents);
        const organiserTask = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId: g.organiser, occurrenceKey: `group-organiser-hand-back:${g.settlement}` }, select: { amountCents: true } });
        expect(organiserTask.amountCents).toBe(GROUP_CHILD_CENTS / 2);
        const report = await census();
        expect(about(report, joiner!), `afterEdit=${afterEdit}`).toEqual(PAID_BACK);
        expect(about(report, other!), `afterEdit=${afterEdit}`).toEqual(NOTHING);
      }
    } finally {
      await prisma.cancellationPolicy.updateMany({ where: { lodgeId: NAMES.lodgeId }, data: { creditRefundPercentage: null } });
    }
  }, 300_000);

  it("review rounds 3-5: between the group cancel's plan and its claim a completion is refused, no new hand-back is raised and the price does not change, so the organiser is never paid twice; after the resume claims the child it pays", async () => {
    const g = await settledGroup("mid-cancel");
    const [edited, other] = g.children;
    const taskId = await editHandBack(edited!, "m1");
    const planned = (GROUP_CHILD_CENTS - EDIT_CENTS) / 2;
    // The cancel fenced the group and froze its plan (net of the open $15), then died before any child's claim.
    await prisma.groupBooking.update({ where: { id: g.group }, data: { status: "CANCELLED" } });
    await prisma.groupBookingSettlement.update({ where: { id: g.settlement }, data: { refundPlan: { [edited!]: planned, [other!]: GROUP_CHILD_CENTS / 2 } } });

    const { GROUP_CANCEL_IN_PROGRESS_MESSAGE } = await import("@/lib/group-settlement-mirror-hand-back");
    await expect(complete(taskId)).rejects.toMatchObject({ status: 409, message: GROUP_CANCEL_IN_PROGRESS_MESSAGE });
    expect((await prisma.manualRefundTask.findUniqueOrThrow({ where: { id: taskId } })).status).toBe("OPEN");
    expect((await payment(edited!)).refundedAmountCents).toBe(0);

    // Review round 4: nor is a NEW refund to the organiser raised in that window - by an edit door's raiser or an
    // appeal's - under the door's own lock(1); the throw rolls the whole change back.
    const { raiseEditRefundHandBackIfOwed, raiseRefundRequestHandBack } = await import("@/lib/edit-refund-hand-back");
    const { GROUP_CANCEL_IN_PROGRESS_RAISE_MESSAGE } = await import("@/lib/group-cancel-in-progress");
    const underLock = (raise: (tx: Prisma.TransactionClient, booking: Prisma.BookingGetPayload<{ include: { payment: true } }>) => Promise<unknown>) =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        return raise(tx, await tx.booking.findUniqueOrThrow({ where: { id: edited! }, include: { payment: true } }));
      });
    const refused = { status: 409, message: GROUP_CANCEL_IN_PROGRESS_RAISE_MESSAGE };
    await expect(underLock((tx, booking) => raiseEditRefundHandBackIfOwed(tx, {
      bookingId: edited!, paymentId: booking.payment!.id, bookingModificationId: `${edited}-mid-edit`,
      adjusted: { refundAmountCents: 1_000, hasSucceededPayment: false, refundHeldForDispute: false }, editLabel: "date change", booking,
    }))).rejects.toMatchObject(refused);
    await expect(underLock((tx, booking) => raiseRefundRequestHandBack(tx, {
      bookingId: edited!, paymentId: booking.payment!.id, refundRequestId: `${edited}-mid-appeal`, amountCents: 1_000, booking,
    }))).rejects.toMatchObject(refused);
    expect(await prisma.manualRefundTask.count({ where: { bookingId: edited! } })).toBe(1);

    // Review round 5: nor is the price changed at all - here an edit that chose account credit, as the options
    // offered before round 5, which would have handed the joiner credit the claim then paid the organiser again.
    const { applyPaymentAdjustments } = await import("@/lib/booking-modify-settlement");
    const { noReductionAgainstUnpaidAsk } = await import("@/lib/additional-ask-reduction");
    const { GROUP_CANCEL_IN_PROGRESS_PRICE_MESSAGE } = await import("@/lib/group-cancel-in-progress");
    const { requireCalendarDate } = await import("@/lib/club-time");
    await expect(underLock(async (tx) => applyPaymentAdjustments(tx, {
      booking: (await tx.booking.findUniqueOrThrow({ where: { id: edited! }, include: { payment: true, guests: true } })) as never,
      priceDiffCents: -1_000, changeFeeCents: 0, reduction: noReductionAgainstUnpaidAsk(-1_000),
      settlementOptions: { basisAmountCents: 1_000, cardRefundAmountCents: 500, cardRefundPercentage: 50, accountCreditAmountCents: 1_000, accountCreditPercentage: 100,
        daysUntilCheckIn: 30, requiresSettlementMethod: true, returnsToOrganiser: false, organiserRefundByBankTransfer: false, refundByBankTransfer: false, refundHeldForDispute: false },
      settlementMethod: "credit", todayAtClub: requireCalendarDate("2026-07-01"), format: CLUB_FORMAT_TEST,
    }))).rejects.toMatchObject({ status: 409, message: GROUP_CANCEL_IN_PROGRESS_PRICE_MESSAGE });
    expect(await prisma.memberCredit.count({ where: { sourceBookingId: edited! } })).toBe(0);
    expect((await payment(edited!)).refundedAmountCents).toBe(0);

    // The reaper's resume claims the children, then the hand-back is paid on top of the plan - once each.
    await cancelGroupHistory(NAMES, g);
    await complete(taskId);
    expect(await payment(edited!)).toEqual({ status: "PARTIALLY_REFUNDED", amountCents: GROUP_CHILD_CENTS, refundedAmountCents: planned + EDIT_CENTS });
    const organiserTask = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId: g.organiser, occurrenceKey: `group-organiser-hand-back:${g.settlement}` }, select: { amountCents: true } });
    expect(organiserTask.amountCents).toBe(planned + GROUP_CHILD_CENTS / 2);
    const report = await census();
    expect(about(report, edited!)).toEqual(PAID_BACK);
    expect(about(report, other!)).toEqual(NOTHING);
  }, 300_000);

  it("review round 5: a reduction on a live child is offered only the organiser's one disposition - no account credit for the joiner", async () => {
    const g = await settledGroup("options");
    const [joiner] = g.children;
    const { calculateModificationSettlementOptions } = await import("@/lib/booking-modify-settlement");
    const { noReductionAgainstUnpaidAsk } = await import("@/lib/additional-ask-reduction");
    const { requireCalendarDate } = await import("@/lib/club-time");
    const booking = await prisma.booking.findUniqueOrThrow({ where: { id: joiner! }, include: { payment: true, guests: true } });
    // The card and credit tiers apart, so a credit-tier figure could not pass for the card tier's.
    await prisma.cancellationPolicy.updateMany({ where: { lodgeId: NAMES.lodgeId }, data: { creditRefundPercentage: 75 } });
    try {
      const options = await calculateModificationSettlementOptions({
        booking: booking as never, netChargeCents: -EDIT_CENTS, reduction: noReductionAgainstUnpaidAsk(-EDIT_CENTS),
        db: prisma, todayAtClub: requireCalendarDate("2026-07-01"), advice: true, // ALP-1035: read lock-free, as the quote reads it
      });
      expect(options).toMatchObject({
        returnsToOrganiser: true, organiserRefundByBankTransfer: true, requiresSettlementMethod: false,
        accountCreditAmountCents: 0, cardRefundPercentage: 50, cardRefundAmountCents: EDIT_CENTS / 2,
      });
    } finally {
      await prisma.cancellationPolicy.updateMany({ where: { lodgeId: NAMES.lodgeId }, data: { creditRefundPercentage: null } });
    }
  }, 300_000);

  it("a group cancel after a completed edit hand-back sizes the plan net of it and mirrors both, live and on a re-drive interrupted after its plan froze", async () => {
    for (const interrupted of [false, true]) {
      const g = await settledGroup(interrupted ? "resume-after-hand-back" : "cancel-after-hand-back");
      const [edited, other] = g.children;
      await complete(await editHandBack(edited!, "m1"));
      const planned = (GROUP_CHILD_CENTS - EDIT_CENTS) / 2;

      if (interrupted) {
        // The first run fenced the group, froze its plan and died before any child's claim; the
        // reaper's resume re-invokes the same function, which reuses the plan verbatim.
        await prisma.groupBooking.update({ where: { id: g.group }, data: { status: "CANCELLED" } });
        await prisma.groupBookingSettlement.update({ where: { id: g.settlement }, data: { refundPlan: { [edited!]: planned, [other!]: GROUP_CHILD_CENTS / 2 } } });
      }
      await cancelGroupHistory(NAMES, g);

      const plan = (await prisma.groupBookingSettlement.findUniqueOrThrow({ where: { id: g.settlement } })).refundPlan;
      expect(plan, `interrupted=${interrupted}`).toEqual({ [edited!]: planned, [other!]: GROUP_CHILD_CENTS / 2 });
      // Neither skipped (the hand-back's $15 does not read as "already mirrored") nor counted twice.
      expect(await payment(edited!), `interrupted=${interrupted}`).toEqual({ status: "PARTIALLY_REFUNDED", amountCents: GROUP_CHILD_CENTS, refundedAmountCents: EDIT_CENTS + planned });
      expect(await money(edited!)).toEqual(
        [`BANK_RECEIPT:GROUP_SETTLEMENT:${GROUP_CHILD_CENTS}`, `BANK_REFUND:GROUP_SETTLEMENT:${-planned}`, `BANK_REFUND:REVIEW_TASK:${-EDIT_CENTS}`, `CANCELLATION_FEE:CANCELLATION:${GROUP_CHILD_CENTS - planned - EDIT_CENTS}`].sort(),
      );
      // The organiser's own hand-back carries only the plan's refunds, never the edit's paid one again.
      const organiserTask = await prisma.manualRefundTask.findFirstOrThrow({ where: { bookingId: g.organiser, occurrenceKey: `group-organiser-hand-back:${g.settlement}` }, select: { amountCents: true } });
      expect(organiserTask.amountCents).toBe(planned + GROUP_CHILD_CENTS / 2);
      expect(await settlementStatus(g)).toBe("SUCCEEDED");

      // Re-driven again, and the settlement's replay asked: nothing moves.
      await cancelGroupHistory(NAMES, g);
      const { executeGroupSettlementRefundPlan } = await import("@/lib/group-cancel");
      expect(await executeGroupSettlementRefundPlan(g.settlement, CLUB_FORMAT_TEST)).toEqual({ outcome: "not_refundable", mirroredChildren: 0 });
      expect((await payment(edited!)).refundedAmountCents).toBe(EDIT_CENTS + planned);
      const report = await census();
      expect(about(report, edited!), `interrupted=${interrupted}`).toEqual(PAID_BACK);
      expect(about(report, other!), `interrupted=${interrupted}`).toEqual(NOTHING);
    }
  }, 300_000);
});
