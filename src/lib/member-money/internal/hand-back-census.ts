import type { ManualRefundTaskKind, ManualRefundTaskStatus, Prisma } from "@prisma/client";
import { GROUP_ORGANISER_HAND_BACK_WHERE, isGroupOrganiserHandBackTask, readGroupOrganiserHandBackShares } from "../../group-organiser-hand-back-rules";
import { isJournalHandBackTask, isOrganiserExtraRacedHandBackTask, ORGANISER_EXTRA_RACED_HAND_BACK_WHERE, postsHandBackDebt } from "../../manual-refund-task-hand-back-population";
import { isLateCaptureAwaitingDecisionTask, openHandBackOwedCents, openTaskOwedCents } from "../../manual-refund-task-settlement-rules";
import { isOwedCardRefundOperation, OPEN_CARD_REFUND_OPERATION_WHERE } from "../../open-card-refund-owed";
import { handBacksKeptAfterVoid } from "../../refund-request-hand-backs";
import { exactContains, exactPrefix } from "../../prisma-exact-prefix";
import { eventKeyPrefixOf, GROUP_HAND_BACK_SHARE_SEPARATOR, groupHandBackShareId, memberMoneyEventKeys, taskOfGroupHandBackShareId, type MemberMoneyEventKey } from "./keys";
import { memberMoneyChainTip, refundPayableOpenCents } from "./refund-family";
import { refundDoorOfObligationKey, resolveCardRefundSliceObligations } from "./refund-obligation-map";
import type { HandBackCensusClass } from "./refund-census";

/**
 * THE HAND-BACK CENSUS (#4516, Ledger M4d; #5185). Read-only checks over what M4d posts for a bank or cash
 * hand-back, the classes `HAND_BACK_CENSUS_CLASSES` names (`refund-census.ts`). A consistent database reports none.
 * Only a booking whose R01 is in the journal is read: no other posts a hand-back event.
 *
 * - `HAND_BACK_WITHOUT_EVENT`: a journal hand-back task (`isJournalHandBackTask`, with a payment) raised on or
 *   after the hand-back era with no R05 (`refund-obligation|hand-back|<task>`): a raise that skipped the journal.
 * - `HAND_BACK_PAID_WITHOUT_EVENT`: such a task completed on or after the era with no live R14
 *   (`hand-back-paid:<task>`). The payment posts whenever the task was raised, unapplied when it has no debt. A task
 *   given as account credit (`settledAsCreditId`, #5005 child D) paid nothing by bank: its debt was withdrawn
 *   instead, which the drift class checks, so it posts no R14 and is not listed.
 * - `UNAPPLIED_HAND_BACK`: a live R14 that paid no debt, for a task that has an R05 or was raised in the era. A
 *   task raised before the era is paid unapplied by design, so it is not listed.
 * - `HAND_BACK_OBLIGATION_DRIFT`: a task's R05 has open cents other than what the task still owes
 *   (`openHandBackOwedCents`: an OPEN task its amount, any other nothing), so a debt is open while its task is
 *   closed, or the reverse; or an open hand-back R05 with no journal hand-back task on its booking (the task row
 *   was deleted, #5212). A dismissal's or a dispute reduction's withdrawal lowers both sides alike. Dismissing
 *   organiser-extra raced cash posts nothing (`postsHandBackDebt`), so its debt stays open and is listed: the club
 *   still owes it.
 * - `GROUP_HAND_BACK_SHARES_DRIFT` (M6b, #4518): a group organiser's hand-back whose joiners' shares do not add up to
 *   its amount, on the organiser's booking. Its completion then posts no R14, as nobody can say whose money went back.
 * - `KEEP_WITHOUT_EVENT`: a late capture's approval task kept (DISMISSED, `INV-PAY-110`) on or after the era
 *   whose capture holds money but has no live `kept-capture:<intent>`.
 * - `UNDONE_HAND_BACK_STILL_POSTED` (#4391): a refund request's hand-back with a live R14, whose Xero note was voided,
 *   its refund taken back out of the payment's records, and its question answered "the club keeps it"
 *   (`handBacksKeptAfterVoid`). The payment says the money stayed and the journal says it left the bank: nothing posts
 *   the reversal until M10. While the question is open the journal rightly keeps the cash an officer recorded (design
 *   section 10, D2), so it is not listed; answered "it has gone", the two agree again.
 *
 * M6b (`INV-MONEY-058`): a group organiser's hand-back owes each joiner's share on the JOINER's booking, so each share
 * is read here as a task of its own (`groupShareTasks`), by `<task>:<booking>`, and judged by the classes above. Shares
 * and raced cash posted nothing before M6b, so their own era starts at the first R05 of either (`readM6bSince`). A
 * stated limit: a share added after M6b to a task raised before it, whose raise skipped the journal, is not listed
 * until it is paid.
 *
 * The hand-back era starts at the journal's first M4d event (a hand-back R05 or R14, or a keep), as the charge
 * comparison's starts at the first R01 (`readJournalSince`). What is open of a debt is its refund-payable lines'
 * balance: a hand-back takes no card reservation, so that is its family's open cents (`refundFamilyOpenCents`).
 * Nothing is matched by amount or time, nothing is repaired, and no provider is read. A stated limit: during the
 * blue/green switch that deploys M4d, the old colour can still raise or pay a hand-back after the new one's first
 * event, and such a task is listed as if its door had skipped the journal.
 */

type Db = Pick<Prisma.TransactionClient, "booking" | "cardRefundDashboardAnswer" | "manualRefundTask" | "memberMoneyEvent" | "memberMoneyLine" | "paymentRecoveryOperation" | "paymentTransaction">;

/** A booking's task, as the census reads it. */
export interface HandBackCensusTask {
  id: string;
  kind: ManualRefundTaskKind | null;
  status: ManualRefundTaskStatus;
  amountCents: number | null;
  paymentId: string | null;
  occurrenceKey: string | null;
  partPaymentReviewPaymentId: string | null;
  reason: string;
  lateCaptureApprovalIntentId: string | null;
  createdAt: Date;
  completedAt: Date | null;
  /** #5005 child D: the account credit the task was given as, instead of a bank payment; null otherwise. */
  settledAsCreditId: string | null;
  /** M6b: set on one joiner's share of a group organiser's hand-back, read as a task on the joiner's own booking. */
  isGroupShare?: true;
  /** M6b: on a group organiser's own task, what its joiners' shares add up to. */
  groupSharesCents?: number;
}

/** What the journal holds of one booking's hand-backs and refund debts, read in one snapshot. */
export interface BookingHandBackJournal {
  /** When the journal recorded its first M4d event, for any booking; null before it. The same for every booking in one read. */
  handBackSince: Date | null;
  /** M6b: when it recorded its first debt for a joiner's share or for raced cash; null before it, or when nothing read here needs it. */
  m6bSince: Date | null;
  /** The booking's own tasks, then each joiner's share a group organiser's task repays for it. */
  tasks: readonly HandBackCensusTask[];
  /** What is open of each hand-back debt ever posted on the booking, by task id. Present once its R05 posted, even if withdrawn since. */
  debts: ReadonlyMap<string, number>;
  /** Each task whose R14 is live, and whether it paid a debt (carries an application). */
  payments: ReadonlyMap<string, { applied: boolean }>;
  /** Each late capture approval task's capture that holds money, by intent: whether its keep is live. */
  keeps: ReadonlyMap<string, boolean>;
  /** #4391: each task whose refund was undone by a void and then kept by the club (`handBacksKeptAfterVoid`). */
  keptAfterVoid: ReadonlySet<string>;
  /** The booking's open refund payable: every refund debt's refund-payable lines, credits less debits. */
  openRefundPayableCents: number;
  /** #5668: whether any one refund debt's own lines on this booking do not net 0. The total above can be 0 while two of them cancel out. */
  hasUnsettledRefundDebt: boolean;
  /** The idempotency keys of the booking's open card refund rows whose debt is live in the journal (the live end of its chain). */
  journalCardRefundKeys: ReadonlySet<string>;
  /** Each capture intent whose capture-return debt the journal holds (an R05 posted, even if reversed since). */
  captureReturnDebts: ReadonlySet<string>;
  /** Each capture intent whose capture-return debt an open card refund row in `journalCardRefundKeys` pays. */
  captureReturnsWithRow: ReadonlySet<string>;
}

export interface HandBackCensusFinding { bookingId: string; identity: string; kind: HandBackCensusClass; cents: number; detail: string }

const HAND_BACK_DEBT_PREFIX = eventKeyPrefixOf((id) => memberMoneyEventKeys.refundObligation("hand-back", id));
const M4D_EVENT_PREFIXES = [
  HAND_BACK_DEBT_PREFIX,
  eventKeyPrefixOf(memberMoneyEventKeys.handBackPaid),
  eventKeyPrefixOf(memberMoneyEventKeys.keptCapture),
];

/** When the journal recorded its first M4d event; null before any. */
async function readHandBackSince(db: Pick<Db, "memberMoneyEvent">): Promise<Date | null> {
  const first = await db.memberMoneyEvent.aggregate({ where: { OR: M4D_EVENT_PREFIXES.map((prefix) => ({ eventKey: exactPrefix(prefix) })) }, _min: { recordedAt: true } });
  return first._min.recordedAt ?? null;
}

const TASK_SELECT = {
  id: true, bookingId: true, kind: true, status: true, amountCents: true, paymentId: true, occurrenceKey: true,
  partPaymentReviewPaymentId: true, reason: true, lateCaptureApprovalIntentId: true, createdAt: true, completedAt: true,
  settledAsCreditId: true, reviewContext: true,
} as const;
type StoredTask = Prisma.ManualRefundTaskGetPayload<{ select: typeof TASK_SELECT }>;

/** A task or share whose debt the journal holds under its own id. */
const ownsDebt = (task: HandBackCensusTask) => task.isGroupShare === true || postsHandBackDebt(task);
/** One that posts its events: a group organiser's task has no payment of its own (`INV-PAY-124`). */
const isPopulationTask = (task: HandBackCensusTask) => ownsDebt(task) && (task.isGroupShare === true || task.paymentId !== null);

/** When the journal recorded its first M6b hand-back debt: a joiner's share (the only id with the separator), or raced cash. */
async function readM6bSince(db: Db): Promise<Date | null> {
  const raced = await db.manualRefundTask.findMany({ where: ORGANISER_EXTRA_RACED_HAND_BACK_WHERE, orderBy: { id: "asc" }, select: { id: true } });
  const first = await db.memberMoneyEvent.aggregate({ where: { OR: [
    { AND: [{ eventKey: exactPrefix(HAND_BACK_DEBT_PREFIX) }, { eventKey: exactContains(GROUP_HAND_BACK_SHARE_SEPARATOR) }] },
    { eventKey: { in: raced.map((task) => memberMoneyEventKeys.refundObligation("hand-back", task.id)) } },
  ] }, _min: { recordedAt: true } });
  return first._min.recordedAt ?? null;
}

/** The joiners' shares a stored group organiser's task repays; none for any other task. */
const sharesOf = (task: StoredTask) => (isGroupOrganiserHandBackTask(task) ? readGroupOrganiserHandBackShares(task.reviewContext)?.shares ?? [] : []);

/** The booking's own task as the census judges it. */
function censusTask(stored: StoredTask): HandBackCensusTask {
  return isGroupOrganiserHandBackTask(stored) ? { ...stored, groupSharesCents: sharesOf(stored).reduce((sum, share) => sum + share.cents, 0) } : stored;
}

/**
 * M6b: by joiner, its shares of the group organisers' hand-backs, each as a task on the joiner's booking. A task is found
 * through the joiner's organiser, or through a debt the journal already holds for it, so a joiner whose link to the
 * organiser's booking has gone keeps its share.
 */
async function groupShareTasks(db: Db, bookingIds: readonly string[], debtIds: readonly string[]): Promise<Map<string, HandBackCensusTask[]>> {
  const joiners = await db.booking.findMany({ where: { id: { in: [...bookingIds] }, parentBookingId: { not: null } }, orderBy: { id: "asc" }, select: { parentBookingId: true } });
  const organisers = [...new Set(joiners.flatMap((joiner) => joiner.parentBookingId ?? []))];
  const taskIds = [...new Set(debtIds.flatMap((id) => taskOfGroupHandBackShareId(id) ?? []))];
  const result = new Map<string, HandBackCensusTask[]>();
  if (organisers.length === 0 && taskIds.length === 0) return result;
  const tasks = await db.manualRefundTask.findMany({ where: { ...GROUP_ORGANISER_HAND_BACK_WHERE, OR: [{ bookingId: { in: organisers } }, { id: { in: taskIds } }] },
    orderBy: { id: "asc" }, select: TASK_SELECT });
  for (const task of tasks) for (const share of sharesOf(task)) {
    result.set(share.bookingId, [...(result.get(share.bookingId) ?? []),
      { ...task, id: groupHandBackShareId(task.id, share.bookingId), amountCents: share.cents, isGroupShare: true }]);
  }
  return result;
}

/** The live tip of an event chain, if posted, with whether it applied anything. */
async function liveEvent(db: Db, base: MemberMoneyEventKey) {
  const tip = await memberMoneyChainTip(db, base);
  return db.memberMoneyEvent.findUnique({ where: { eventKey: tip }, select: { journal: { select: { applications: { select: { id: true }, take: 1 } } } } });
}

/** An open card refund row whose debt is live in the journal, with the live end of that debt's chain. */
export interface LiveDebtCardRefundRow {
  operation: { type: string; idempotencyKey: string; bookingId: string; paymentIntentId: string; amountCents: number; allocationPlan: Prisma.JsonValue };
  scope: string;
  id: string;
  live: MemberMoneyEventKey;
}

/**
 * The bookings' open card refund rows whose debt is live in the journal, once for each such debt (one row can owe several, `INV-PAY-190`): the live end of its chain, so a debt
 * reversed since (a kept late capture's, `closeKeptCaptureReturn`; a withdrawal) no longer counts its row. One home
 * (`INV-SSOT`, #5268 delta review 5): report v3 reads it here, and the developer's repair of a dead card refund
 * (`planDeadCardRefundDebtLowering`) reads it to check a debt against its rows as the nightly money check does.
 */
export async function openCardRefundRowsWithLiveDebt(db: Db, bookingIds: readonly string[]): Promise<LiveDebtCardRefundRow[]> {
  const operations = await db.paymentRecoveryOperation.findMany({ where: { bookingId: { in: [...bookingIds] }, ...OPEN_CARD_REFUND_OPERATION_WHERE },
    orderBy: { id: "asc" }, select: { id: true, paymentId: true, type: true, idempotencyKey: true, bookingId: true, paymentIntentId: true, amountCents: true, allocationPlan: true } });
  const rows: LiveDebtCardRefundRow[] = [];
  for (const operation of operations.filter(isOwedCardRefundOperation)) {
    const seen = new Set<MemberMoneyEventKey>();
    for (const ref of await resolveCardRefundSliceObligations(db, operation)) {
      const key = ref && memberMoneyEventKeys.refundObligation(ref.scope, ref.id);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const live = await memberMoneyChainTip(db, key);
      if (!(await db.memberMoneyEvent.findUnique({ where: { eventKey: live }, select: { id: true } }))) continue;
      rows.push({ operation, scope: ref.scope, id: ref.id, live });
    }
  }
  return rows;
}

/** The booking's open card refund rows paying one live debt (`live`, the live end of its chain): report v3's rows, per debt. */
export async function openCardRefundRowsOfLiveDebt(db: Db, bookingId: string, live: MemberMoneyEventKey): Promise<LiveDebtCardRefundRow["operation"][]> {
  return (await openCardRefundRowsWithLiveDebt(db, [bookingId])).filter((row) => row.live === live).map((row) => row.operation);
}

/** Those rows by booking, with the capture intents they pay, for the capture-return term of report v3. */
async function journalCardRefunds(db: Db, bookingIds: readonly string[]): Promise<Map<string, { keys: Set<string>; captureReturns: Set<string> }>> {
  const result = new Map<string, { keys: Set<string>; captureReturns: Set<string> }>();
  for (const { operation, scope, id } of await openCardRefundRowsWithLiveDebt(db, bookingIds)) {
    const own = result.get(operation.bookingId) ?? { keys: new Set<string>(), captureReturns: new Set<string>() };
    own.keys.add(operation.idempotencyKey);
    if (scope === "capture-return") own.captureReturns.add(id);
    result.set(operation.bookingId, own);
  }
  return result;
}

/**
 * What the journal holds of these bookings' hand-backs, inside the caller's read-only snapshot. Pass only bookings
 * whose R01 is in the journal. The per-task reads (a live R14, a live keep) are made only for the tasks that can
 * have one, so a page with no hand-back, joiner, late capture or open card refund makes five reads.
 */
export async function readBookingHandBackJournal(db: Db, bookingIds: readonly string[]): Promise<Map<string, BookingHandBackJournal>> {
  const result = new Map<string, BookingHandBackJournal>();
  if (bookingIds.length === 0) return result;
  const ids = [...bookingIds];
  const handBackSince = await readHandBackSince(db);
  const tasks = await db.manualRefundTask.findMany({ where: { bookingId: { in: ids } }, orderBy: { id: "asc" }, select: TASK_SELECT });
  const lines = await db.memberMoneyLine.findMany({ where: { bookingId: { in: ids }, account: "REFUND_PAYABLE" }, orderBy: { id: "asc" },
    select: { bookingId: true, side: true, amountCents: true, obligation: { select: { obligationKey: true } } } });
  const cards = await journalCardRefunds(db, ids);
  const debtIds = lines.flatMap((line) => {
    const door = line.obligation ? refundDoorOfObligationKey(line.obligation.obligationKey) : null;
    return door?.scope === "hand-back" ? [door.id] : [];
  });
  const shares = await groupShareTasks(db, ids, debtIds);
  const readsM6b = shares.size > 0 || tasks.some((task) => isGroupOrganiserHandBackTask(task) || isOrganiserExtraRacedHandBackTask(task));
  const m6bSince = readsM6b ? await readM6bSince(db) : null;
  // A keep posts only for a dismissed approval task with a payment (`prepareLateCaptureDecision`).
  const keptIntent = (task: StoredTask) => (task.status === "DISMISSED" && task.paymentId !== null ? task.lateCaptureApprovalIntentId : null);
  const intents = tasks.flatMap((task) => keptIntent(task) ?? []);
  const captures = intents.length === 0 ? [] : await db.paymentTransaction.findMany({ where: { stripePaymentIntentId: { in: intents }, amountCents: { gt: 0 } },
    select: { stripePaymentIntentId: true } });

  for (const bookingId of ids) {
    const own = tasks.filter((task) => task.bookingId === bookingId);
    const judged = [...own.map(censusTask), ...(shares.get(bookingId) ?? [])];
    const bookingLines = lines.filter((candidate) => candidate.bookingId === bookingId);
    const debtLines = new Map<string, typeof bookingLines>();
    const linesByDebt = new Map<string, typeof bookingLines>();
    const captureReturnDebts = new Set<string>();
    for (const line of bookingLines) {
      if (line.obligation) linesByDebt.set(line.obligation.obligationKey, [...(linesByDebt.get(line.obligation.obligationKey) ?? []), line]);
      const door = line.obligation ? refundDoorOfObligationKey(line.obligation.obligationKey) : null;
      if (door?.scope === "hand-back") debtLines.set(door.id, [...(debtLines.get(door.id) ?? []), line]);
      if (door?.scope === "capture-return") captureReturnDebts.add(door.id);
    }
    const debts = new Map([...debtLines].map(([taskId, own]) => [taskId, refundPayableOpenCents(own)]));
    const openRefundPayableCents = refundPayableOpenCents(bookingLines);
    const hasUnsettledRefundDebt = [...linesByDebt.values()].some((own) => refundPayableOpenCents(own) !== 0);
    const payments = new Map<string, { applied: boolean }>();
    for (const task of judged.filter((candidate) => candidate.status === "COMPLETED" && isPopulationTask(candidate))) {
      const event = await liveEvent(db, memberMoneyEventKeys.handBackPaid(task.id));
      if (event?.journal) payments.set(task.id, { applied: event.journal.applications.length > 0 });
    }
    const keeps = new Map<string, boolean>();
    for (const task of own) {
      const intent = keptIntent(task);
      if (!intent || !captures.some((capture) => capture.stripePaymentIntentId === intent)) continue;
      keeps.set(intent, Boolean((await liveEvent(db, memberMoneyEventKeys.keptCapture(intent)))?.journal));
    }
    const card = cards.get(bookingId);
    result.set(bookingId, { handBackSince, m6bSince, tasks: judged, debts, payments, keeps, keptAfterVoid: handBacksKeptAfterVoid(own), openRefundPayableCents, hasUnsettledRefundDebt,
      journalCardRefundKeys: card?.keys ?? new Set(), captureReturnDebts, captureReturnsWithRow: card?.captureReturns ?? new Set() });
  }
  return result;
}

/** What a task still owes by hand, the legacy figure its debt is compared with. */
const owedCents = (task: HandBackCensusTask) => openHandBackOwedCents([task]);

/**
 * What the booking's journal hand-back debts stand for on the legacy side: each task whose R05 the journal holds,
 * at what it still owes. Report v3 (`JOURNAL_REFUND_PAYABLE`) adds the open card refund rows to it.
 */
export function heldHandBackOwedCents(facts: BookingHandBackJournal): number {
  return facts.tasks.filter((task) => facts.debts.has(task.id) && ownsDebt(task)).reduce((sum, task) => sum + owedCents(task), 0);
}

/**
 * What the booking's journal capture-return debts with no open card refund row stand for on the legacy side: each
 * late capture held OPEN for the treasurer (`lateCaptureApprovalIntentId`) whose capture-return R05 the journal
 * holds, at the task's amount, what its approval sends. That debt posts when an automatic refund of the capture
 * reserves its slice; Stripe's refusal then holds the capture on the task until the treasurer approves it (a row
 * takes over) or keeps it (the debt is reversed, the task dismissed). Report v3 adds it beside the card rows.
 */
export function heldCaptureReturnOwedCents(facts: BookingHandBackJournal): number {
  const held = facts.tasks.filter((task) => isLateCaptureAwaitingDecisionTask(task) && task.lateCaptureApprovalIntentId !== null
    && facts.captureReturnDebts.has(task.lateCaptureApprovalIntentId) && !facts.captureReturnsWithRow.has(task.lateCaptureApprovalIntentId));
  return openTaskOwedCents(held).lateCaptureCents;
}

/** The hand-back classes for one booking. Pure: the facts read above in, findings out, in task order. */
export function classifyHandBacks(bookingId: string, facts: BookingHandBackJournal): HandBackCensusFinding[] {
  const findings: HandBackCensusFinding[] = [];
  const add = (kind: HandBackCensusClass, identity: string, cents: number, detail: string) => findings.push({ bookingId, identity, kind, cents, detail });
  // On or after: the first M4d event's own task is written in the same transaction, so its time can equal the era's start.
  const onOrAfter = (at: Date | null, since: Date | null) => since !== null && at !== null && at.getTime() >= since.getTime();
  const journalTasks = new Set<string>();
  for (const task of facts.tasks) {
    const amount = task.amountCents ?? 0;
    const intent = task.lateCaptureApprovalIntentId;
    if (intent && facts.keeps.get(intent) === false && onOrAfter(task.completedAt ?? task.createdAt, facts.handBackSince)) {
      add("KEEP_WITHOUT_EVENT", task.id, amount, `late capture ${intent} was kept, but no keep is live in the journal`);
    }
    if (task.groupSharesCents !== undefined && task.groupSharesCents !== amount && (task.status === "OPEN" || onOrAfter(task.completedAt, facts.m6bSince))) {
      add("GROUP_HAND_BACK_SHARES_DRIFT", task.id, task.groupSharesCents - amount, `the joiners' shares add up to ${task.groupSharesCents}, but the ${task.status} task repays ${amount}`);
    }
    if (!ownsDebt(task)) continue;
    const inEra = (at: Date | null) => onOrAfter(at, isJournalHandBackTask(task) ? facts.handBackSince : facts.m6bSince);
    journalTasks.add(task.id);
    const open = facts.debts.get(task.id);
    if (open !== undefined && open !== owedCents(task)) {
      add("HAND_BACK_OBLIGATION_DRIFT", task.id, open - owedCents(task), `the journal holds ${open} open of its debt; the ${task.status} task owes ${owedCents(task)}`);
    }
    if (!isPopulationTask(task)) continue;
    if (open === undefined && inEra(task.createdAt)) add("HAND_BACK_WITHOUT_EVENT", task.id, amount, "raised in the hand-back era with no refund debt (R05) in the journal");
    const paid = facts.payments.get(task.id);
    if (task.status === "COMPLETED" && task.settledAsCreditId === null && amount > 0 && !paid && inEra(task.completedAt ?? task.createdAt)) {
      add("HAND_BACK_PAID_WITHOUT_EVENT", task.id, amount, "paid back in the hand-back era with no hand-back payment (R14) in the journal");
    }
    if (paid && !paid.applied && (open !== undefined || inEra(task.createdAt))) {
      add("UNAPPLIED_HAND_BACK", task.id, amount, "its hand-back payment (R14) paid no refund debt, though the task's debt is the journal's");
    }
    if (paid && facts.keptAfterVoid.has(task.id)) {
      add("UNDONE_HAND_BACK_STILL_POSTED", task.id, amount, "its Xero note was voided and the club kept the money, but its hand-back payment (R14) is still live in the journal");
    }
  }
  for (const [taskId, open] of facts.debts) {
    if (open !== 0 && !journalTasks.has(taskId)) add("HAND_BACK_OBLIGATION_DRIFT", taskId, open, `the journal holds ${open} open of a hand-back debt whose task is not on this booking`);
  }
  return findings;
}
