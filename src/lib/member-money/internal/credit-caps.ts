import type { MemberMoneyEventKind, MemberMoneySide, Prisma } from "@prisma/client";
import type { Client } from "pg";
import { z } from "zod";
import { assertMemberCreditLedgerLockHeld } from "../../member-credit-ledger-lock";
import { capProblem, MEMBER_CREDIT_LOT_CAP } from "./cap-problems";
import { CREDIT_RESTORE_LINK_VERSION } from "./credit-plan";
import { CREDIT_EVENT_KEY_PREFIX, memberMoneyEventKeys } from "./keys";
import { MemberMoneyPlanError, type BuiltBatch } from "./plan";

/**
 * WHAT THE STORE CHECKS BEFORE IT WRITES ANY MEMBER-CREDIT LEG (#4517, Ledger M5a), and the verifier's matching
 * population-wide findings. Read-only: `writeMemberMoneyBatch` calls `checkMemberCreditBatch` before its first
 * write, for every batch, reversals included, and a batch with no MEMBER_CREDIT line costs no read.
 *
 * - The caller's transaction holds each credited member's credit-ledger key (`INV-LOCK-001`), so two posters of one
 *   member cannot both read a lot's room and both spend it.
 * - C5 (`INV-MONEY-054`): each lot, per member, posted plus this batch's credits less debits, never below zero.
 * - C5 per booking (`INV-MONEY-055`): a booking's credit legs, debits less credits, never below zero, so a
 *   give-back or a restore never returns more credit than was applied to it. Every credit leg of an application,
 *   a restore or a batch reversing an application names its booking, so none escapes that sum.
 * - Only a grant, an application (its give-back), a restore, a reversal or a merge's transfer puts credit on a lot.
 * - A grant or restore credits a new lot: one with no posted line yet, so one row never creates its lot twice.
 * - Any batch with credit legs and applications: each lot's debits equal what its collect legs apply, and each
 *   lot's credits equal what it releases of applications that lot paid (a give-back returns credit only to the
 *   lot it was spent from).
 * - A CREDIT_RESTORE links each applied row it restores, each posted as a forward application (never a
 *   give-back) of its member on its booking, none restored before; no other batch may carry a restore link.
 *   The link records where the credit came from; the amount is bounded by the per-booking cap, not by the
 *   linked application, which a partial give-back may since have reversed and collected again.
 *
 * Each rule is decided once, in TypeScript, below: the store reads a draft and the verifier reads the posted
 * journal into the same facts (`CreditBatchShape`, per-side totals, `RestoreLinkFact`), and the same predicate
 * decides both (`INV-SSOT-001`).
 */

type Db = Prisma.TransactionClient;
type CreditLine = BuiltBatch["lines"][number];

/** The verifier's finding for each credit rule. */
export const MEMBER_CREDIT_FINDING = {
  lotOverdrawn: "credit_lot_overdrawn",
  restoreWithoutApplication: "restore_without_application",
  batchShape: "credit_batch_shape",
} as const;
type CreditFinding = (typeof MEMBER_CREDIT_FINDING)[keyof typeof MEMBER_CREDIT_FINDING];

/** The kinds that exist to move member credit, so each carries a MEMBER_CREDIT line. */
const CREDIT_KINDS: readonly MemberMoneyEventKind[] = ["CREDIT_GRANT", "CREDIT_APPLICATION", "CREDIT_RESTORE"];
/** The kinds whose every MEMBER_CREDIT line names its booking (`INV-MONEY-055`). */
const BOOKED_CREDIT_KINDS: readonly MemberMoneyEventKind[] = ["CREDIT_APPLICATION", "CREDIT_RESTORE"];
/**
 * The kinds that may put credit on a lot (a CREDIT-side MEMBER_CREDIT line). M5c's credit merge transfer (D4) is a
 * TRANSFER: it credits the survivor's lot with what it debits from the merged-away member's same lot.
 */
const CREDIT_RAISING_KINDS: readonly MemberMoneyEventKind[] = ["CREDIT_GRANT", "CREDIT_APPLICATION", "CREDIT_RESTORE", "REVERSAL", "TRANSFER"];

/** One credit line's effect on what a lot holds: credits add, debits take away. The doors fold with it too (`INV-SSOT`). */
export const signedCredit = (line: { side: MemberMoneySide; amountCents: number }) => (line.side === "CREDIT" ? line.amountCents : -line.amountCents);

/** C5 per lot: credits less debits, never below zero. */
const lotOverdrawn = (creditCents: number) => creditCents < 0;
/** C5 per booking: what was applied less what came back (credits less debits), never above zero. */
const bookingOverReturned = (creditCents: number) => creditCents > 0;

/** What one batch's MEMBER_CREDIT lines, applications and restore links look like, counted the same way by both readers. */
export interface CreditBatchShape {
  kind: MemberMoneyEventKind;
  creditLines: number;
  unbookedCreditLines: number;
  raisingCreditLines: number;
  creditMembers: number;
  /** Distinct non-null bookings the credit lines name. */
  creditBookings: number;
  applicationReversals: number;
  restoreLinks: number;
  /** Lots whose credit lines in this batch do not net to zero across members: only a merge's TRANSFER must have none. */
  unbalancedLots: number;
}

interface CreditRuleProblem {
  finding: CreditFinding;
  message: string;
}

/** The kind-and-shape rules: one decision for a draft batch (the store) and a posted journal (the verifier). */
export function creditBatchShapeProblems(shape: CreditBatchShape): CreditRuleProblem[] {
  const problems: CreditRuleProblem[] = [];
  const shapeProblem = (message: string) => problems.push({ finding: MEMBER_CREDIT_FINDING.batchShape, message });
  if (CREDIT_KINDS.includes(shape.kind) && shape.creditLines === 0) shapeProblem("a credit grant, application or restore moves member credit");
  if (shape.unbookedCreditLines > 0 && (BOOKED_CREDIT_KINDS.includes(shape.kind) || shape.applicationReversals > 0)) {
    shapeProblem("every member-credit line of a credit application, a restore or a batch reversing an application names its booking");
  }
  if (shape.raisingCreditLines > 0 && !CREDIT_RAISING_KINDS.includes(shape.kind)) {
    shapeProblem("only a credit grant, a credit application's give-back, a restore, a reversal or a member merge's transfer puts credit on a lot");
  }
  if (shape.kind === "TRANSFER" && shape.unbalancedLots > 0) {
    shapeProblem("a member merge's credit transfer moves each lot's credit between members and adds none to it");
  }
  if (shape.kind === "CREDIT_RESTORE") {
    if (shape.restoreLinks === 0) {
      problems.push({ finding: MEMBER_CREDIT_FINDING.restoreWithoutApplication, message: "a credit restore links the applied credit rows it restores" });
    }
    if (shape.creditLines > 0 && (shape.creditMembers !== 1 || shape.creditBookings !== 1)) shapeProblem("a credit restore returns one member's credit on one booking");
  } else if (shape.restoreLinks > 0) shapeProblem("only a credit restore links applied credit as restored");
  return problems;
}

/** What a restore link points at, as read from the journal. `kind` is null when no event has the applied row's key. */
export interface RestoreLinkFact {
  kind: MemberMoneyEventKind | null;
  /** The linked journal reverses an application: a give-back, never restorable. */
  giveBack: boolean;
  /** The linked journal debits MEMBER_CREDIT for the restore's own member on the restore's own booking. */
  onRestoreBooking: boolean;
}

/** A restore may link only a posted forward application of its member on its booking. */
const restorableApplication = (fact: RestoreLinkFact) => fact.kind === "CREDIT_APPLICATION" && !fact.giveBack && fact.onRestoreBooking;

function shapeOf(batch: BuiltBatch, credit: readonly CreditLine[], restoreLinks: number): CreditBatchShape {
  return {
    kind: batch.event.kind,
    creditLines: credit.length,
    unbookedCreditLines: credit.filter((line) => line.bookingId === null).length,
    raisingCreditLines: credit.filter((line) => line.side === "CREDIT").length,
    creditMembers: new Set(credit.map((line) => line.memberId)).size,
    creditBookings: new Set(credit.flatMap((line) => (line.bookingId === null ? [] : [line.bookingId]))).size,
    applicationReversals: batch.applications.filter((a) => a.reversesApplicationId !== null).length,
    restoreLinks,
    unbalancedLots: [...totals(credit, (line) => line.creditLotId ?? "(no lot)").values()].filter((cents) => cents !== 0).length,
  };
}

function totals(lines: readonly CreditLine[], keyOf: (line: CreditLine) => string | null): Map<string, number> {
  const sums = new Map<string, number>();
  for (const line of lines) {
    const key = keyOf(line);
    if (key !== null) sums.set(key, (sums.get(key) ?? 0) + signedCredit(line));
  }
  return sums;
}

/** What the journal holds for `where` (a member's lot, or a member's booking): credits less debits, as the caps read it. */
export async function postedCreditCents(db: Db, where: Prisma.MemberMoneyLineWhereInput): Promise<number> {
  const rows = await db.memberMoneyLine.groupBy({ by: ["side"], where: { ...where, account: "MEMBER_CREDIT" }, _sum: { amountCents: true } });
  return rows.reduce((sum, row) => sum + signedCredit({ side: row.side, amountCents: row._sum.amountCents ?? 0 }), 0);
}

export async function checkMemberCreditBatch(db: Db, batch: BuiltBatch): Promise<void> {
  const restoreLinks = batch.sources.filter((s) => s.kind === "CREDIT" && s.version === CREDIT_RESTORE_LINK_VERSION);
  const credit = batch.lines.filter((line) => line.account === "MEMBER_CREDIT");
  if (credit.length === 0 && restoreLinks.length === 0 && !CREDIT_KINDS.includes(batch.event.kind)) return;
  const members = [...new Set(credit.map((line) => line.memberId!))].sort();
  for (const memberId of members) await assertMemberCreditLedgerLockHeld(db, memberId, "A member-credit posting");

  const shape = shapeOf(batch, credit, restoreLinks.length);
  const problems = creditBatchShapeProblems(shape).map((p) => p.message);
  // Only a lot or booking this batch takes credit from can break its cap.
  const lots = totals(credit, (line) => JSON.stringify([line.memberId, line.creditLotId]));
  for (const [key, delta] of lots) {
    if (delta >= 0) continue;
    const [memberId, creditLotId] = JSON.parse(key) as [string, string];
    if (lotOverdrawn(await postedCreditCents(db, { memberId, creditLotId }) + delta)) {
      problems.push(capProblem(MEMBER_CREDIT_LOT_CAP, `lot ${creditLotId} of member ${memberId}`));
    }
  }
  const bookings = totals(credit, (line) => (line.bookingId === null ? null : JSON.stringify([line.memberId, line.bookingId])));
  for (const [key, delta] of bookings) {
    if (delta <= 0) continue;
    const [memberId, bookingId] = JSON.parse(key) as [string, string];
    if (bookingOverReturned(await postedCreditCents(db, { memberId, bookingId }) + delta)) {
      problems.push(capProblem(MEMBER_CREDIT_LOT_CAP, `booking ${bookingId} would return more of member ${memberId}'s credit than was applied`));
    }
  }
  if (batch.event.kind === "CREDIT_GRANT" || batch.event.kind === "CREDIT_RESTORE") problems.push(...await reusedLotProblems(db, credit));
  if (credit.length > 0 && batch.applications.length > 0) problems.push(...await applicationLotProblems(db, batch));
  if (batch.event.kind === "CREDIT_RESTORE" && shape.creditMembers === 1 && shape.creditBookings === 1 && shape.unbookedCreditLines === 0) {
    problems.push(...await restoreLinkProblems(db, credit[0]!.memberId!, credit[0]!.bookingId!, restoreLinks.map((s) => s.id)));
  }
  if (problems.length > 0) throw new MemberMoneyPlanError(problems);
}

async function reusedLotProblems(db: Db, credit: readonly CreditLine[]): Promise<string[]> {
  const created = credit.filter((line) => line.side === "CREDIT");
  if (created.length === 0) return [];
  const posted = await db.memberMoneyLine.findMany({
    // Any member's: a lot is one `MemberCredit` row, so its id is never a second member's new lot either.
    where: { account: "MEMBER_CREDIT", creditLotId: { in: created.map((line) => line.creditLotId!) } },
    select: { creditLotId: true }, distinct: ["creditLotId"],
  });
  return posted.map((line) => `lot ${line.creditLotId} already has posted credit; a grant or restore creates a new lot`);
}

/**
 * Per lot, signed cents: what a batch's credit legs move must match what its applications move. A forward
 * application, or the reversal of a reversal, collects; the reversal of a forward application releases. Only a
 * REVERSAL may undo a reversal: any other kind that tries is refused.
 */
async function applicationLotProblems(db: Db, batch: BuiltBatch): Promise<string[]> {
  const add = (map: Map<string, number>, lot: string | null, cents: number) => map.set(lot ?? "(no lot)", (map.get(lot ?? "(no lot)") ?? 0) + cents);
  const debited = new Map<string, number>();
  const credited = new Map<string, number>();
  for (const line of batch.lines) {
    if (line.account === "MEMBER_CREDIT") add(line.side === "DEBIT" ? debited : credited, line.creditLotId, line.amountCents);
  }
  const external = batch.applications.flatMap((a) => ("lineId" in a.source ? [a.source.lineId] : []));
  const reversedIds = batch.applications.flatMap((a) => (a.reversesApplicationId === null ? [] : [a.reversesApplicationId]));
  const lines = new Map((external.length ? await db.memberMoneyLine.findMany({ where: { id: { in: external } }, select: { id: true, creditLotId: true } }) : [])
    .map((line) => [line.id, line.creditLotId]));
  const reversals = new Set((reversedIds.length ? await db.memberMoneyApplication.findMany({
    where: { id: { in: reversedIds }, reversesApplicationId: { not: null } }, select: { id: true } }) : []).map((a) => a.id));
  const collected = new Map<string, number>();
  const released = new Map<string, number>();
  const problems: string[] = [];
  for (const application of batch.applications) {
    const lot = "lineId" in application.source ? lines.get(application.source.lineId) ?? null : batch.lines[application.source.line]!.creditLotId;
    if (application.reversesApplicationId === null) add(collected, lot, application.amountCents);
    else if (!reversals.has(application.reversesApplicationId)) add(released, lot, application.amountCents);
    else if (batch.event.kind === "REVERSAL") add(collected, lot, application.amountCents);
    else problems.push("a credit give-back releases a forward application, never a reversal");
  }
  const same = (a: Map<string, number>, b: Map<string, number>) => a.size === b.size && [...a].every(([lot, cents]) => b.get(lot) === cents);
  if (!same(debited, collected)) problems.push("a credit application's lot debits must equal what each lot's collections apply");
  if (!same(credited, released)) problems.push("a credit give-back returns credit only to the lot that paid each application it releases");
  return problems;
}

/** Why a restore may not link these applied rows; empty when it may. The credit door skips on any (`INV-MONEY-055`). */
export async function restoreLinkProblems(db: Db, memberId: string, bookingId: string, appliedIds: readonly string[]): Promise<string[]> {
  if (appliedIds.length === 0) return [];
  const problems: string[] = [];
  // A restore link is unique per applied row, so any posted one means the row is already restored.
  const restored = await db.memberMoneySourceLink.findMany({
    where: { sourceKind: "CREDIT", sourceVersion: CREDIT_RESTORE_LINK_VERSION, sourceId: { in: [...appliedIds] } }, select: { sourceId: true },
  });
  for (const row of restored) problems.push(`applied credit ${row.sourceId} is already restored`);
  const events = await db.memberMoneyEvent.findMany({
    where: { eventKey: { in: appliedIds.map((id) => memberMoneyEventKeys.credit(id)) } },
    select: { eventKey: true, kind: true, journal: { select: {
      applications: { where: { reversesApplicationId: { not: null } }, select: { id: true }, take: 1 },
      lines: { where: { account: "MEMBER_CREDIT", side: "DEBIT", bookingId, memberId }, select: { id: true }, take: 1 },
    } } },
  });
  const facts = new Map(events.map((event): [string, RestoreLinkFact] => [event.eventKey, {
    kind: event.kind, giveBack: (event.journal?.applications.length ?? 0) > 0, onRestoreBooking: (event.journal?.lines.length ?? 0) > 0,
  }]));
  for (const id of appliedIds) {
    const fact = facts.get(memberMoneyEventKeys.credit(id)) ?? { kind: null, giveBack: false, onRestoreBooking: false };
    if (!restorableApplication(fact)) problems.push(`applied credit ${id} is not a posted application on booking ${bookingId}`);
  }
  return problems;
}

const Finding = z.object({ identity: z.string(), problem: z.string() });
const SideTotal = z.object({ memberId: z.string(), key: z.string(), side: z.enum(["DEBIT", "CREDIT"]), cents: z.coerce.number().int() });
const ShapeRow = z.object({
  journalId: z.string(), kind: z.string(),
  creditLines: z.number().int(), unbookedCreditLines: z.number().int(), raisingCreditLines: z.number().int(),
  creditMembers: z.number().int(), creditBookings: z.number().int(), applicationReversals: z.number().int(), restoreLinks: z.number().int(),
  unbalancedLots: z.number().int(),
});
const LinkRow = z.object({ journalId: z.string(), appliedId: z.string(), kind: z.string().nullable(), giveBack: z.boolean(), onRestoreBooking: z.boolean() });

/** Fold per-side totals into credits less debits, per `memberId:key`. */
function signedTotals(rows: readonly z.infer<typeof SideTotal>[]): Map<string, number> {
  const sums = new Map<string, number>();
  for (const row of rows) {
    const identity = `${row.memberId}:${row.key}`;
    sums.set(identity, (sums.get(identity) ?? 0) + signedCredit({ side: row.side, amountCents: row.cents }));
  }
  return sums;
}

/**
 * The verifier's view of the same rules, over the whole journal: `credit_lot_overdrawn` (a lot below zero for its
 * member), `restore_without_application` (a booking's credit returned beyond what was applied, a restore with no
 * link, or a link naming no posted forward application of the restore's member on its booking) and
 * `credit_batch_shape` (any other kind-and-shape rule a posted journal breaks). SQL reads facts; the rules above
 * decide.
 */
export async function memberCreditFindings(client: Client): Promise<z.infer<typeof Finding>[]> {
  const findings: z.infer<typeof Finding>[] = [];
  // Per member, per side: each lot's totals and each booking's, folded and decided below.
  const totalsRows = z.array(SideTotal.extend({ per: z.enum(["lot", "booking"]) })).parse((await client.query(`
    SELECT 'lot' AS per, l."memberId", l."creditLotId" AS key, l.side, sum(l."amountCents")::bigint AS cents
    FROM public."MemberMoneyLine" l WHERE l.account = 'MEMBER_CREDIT' AND l."creditLotId" IS NOT NULL
    GROUP BY l."memberId", l."creditLotId", l.side
    UNION ALL
    SELECT 'booking', l."memberId", l."bookingId", l.side, sum(l."amountCents")::bigint
    FROM public."MemberMoneyLine" l WHERE l.account = 'MEMBER_CREDIT' AND l."bookingId" IS NOT NULL
    GROUP BY l."memberId", l."bookingId", l.side
    ORDER BY 1, 2, 3
  `)).rows);
  for (const [identity, cents] of signedTotals(totalsRows.filter((row) => row.per === "lot"))) {
    if (lotOverdrawn(cents)) findings.push({ identity, problem: MEMBER_CREDIT_FINDING.lotOverdrawn });
  }
  for (const [identity, cents] of signedTotals(totalsRows.filter((row) => row.per === "booking"))) {
    if (bookingOverReturned(cents)) findings.push({ identity, problem: MEMBER_CREDIT_FINDING.restoreWithoutApplication });
  }

  const shapes = z.array(ShapeRow).parse((await client.query(`
    SELECT j.id AS "journalId", e.kind::text AS kind,
      count(l.id) FILTER (WHERE l.account = 'MEMBER_CREDIT')::int AS "creditLines",
      count(l.id) FILTER (WHERE l.account = 'MEMBER_CREDIT' AND l."bookingId" IS NULL)::int AS "unbookedCreditLines",
      count(l.id) FILTER (WHERE l.account = 'MEMBER_CREDIT' AND l.side = 'CREDIT')::int AS "raisingCreditLines",
      count(DISTINCT l."memberId") FILTER (WHERE l.account = 'MEMBER_CREDIT')::int AS "creditMembers",
      count(DISTINCT l."bookingId") FILTER (WHERE l.account = 'MEMBER_CREDIT')::int AS "creditBookings",
      (SELECT count(*) FROM public."MemberMoneyApplication" a WHERE a."journalId" = j.id AND a."reversesApplicationId" IS NOT NULL)::int AS "applicationReversals",
      (SELECT count(*) FROM public."MemberMoneySourceLink" s WHERE s."journalId" = j.id AND s."sourceKind" = 'CREDIT' AND s."sourceVersion" = $1)::int AS "restoreLinks",
      (SELECT count(*) FROM (SELECT 1 FROM public."MemberMoneyLine" u WHERE u."journalId" = j.id AND u.account = 'MEMBER_CREDIT'
        GROUP BY coalesce(u."creditLotId", '(no lot)')
        HAVING sum(CASE WHEN u.side = 'CREDIT' THEN u."amountCents" ELSE -u."amountCents" END) <> 0) unbalanced)::int AS "unbalancedLots"
    FROM public."MemberMoneyJournal" j
    JOIN public."MemberMoneyEvent" e ON e.id = j."eventId"
    LEFT JOIN public."MemberMoneyLine" l ON l."journalId" = j.id
    GROUP BY j.id, e.kind
    HAVING count(l.id) FILTER (WHERE l.account = 'MEMBER_CREDIT') > 0 OR e.kind::text = ANY($2::text[])
      OR EXISTS (SELECT 1 FROM public."MemberMoneySourceLink" s WHERE s."journalId" = j.id AND s."sourceKind" = 'CREDIT' AND s."sourceVersion" = $1)
    ORDER BY j.id
  `, [CREDIT_RESTORE_LINK_VERSION, CREDIT_KINDS])).rows);
  for (const { journalId, kind, ...counts } of shapes) {
    const problems = creditBatchShapeProblems({ ...counts, kind: kind as MemberMoneyEventKind });
    for (const finding of new Set(problems.map((p) => p.finding))) findings.push({ identity: journalId, problem: finding });
  }

  const links = z.array(LinkRow).parse((await client.query(`
    SELECT j.id AS "journalId", s."sourceId" AS "appliedId", ae.kind::text AS kind,
      EXISTS (SELECT 1 FROM public."MemberMoneyApplication" ga WHERE ga."journalId" = aj.id AND ga."reversesApplicationId" IS NOT NULL) AS "giveBack",
      EXISTS (SELECT 1 FROM public."MemberMoneyLine" al WHERE al."journalId" = aj.id AND al.account = 'MEMBER_CREDIT' AND al.side = 'DEBIT'
        AND (al."bookingId", al."memberId") IN (SELECT r."bookingId", r."memberId" FROM public."MemberMoneyLine" r
          WHERE r."journalId" = j.id AND r.account = 'MEMBER_CREDIT')) AS "onRestoreBooking"
    FROM public."MemberMoneyJournal" j
    JOIN public."MemberMoneyEvent" e ON e.id = j."eventId"
    JOIN public."MemberMoneySourceLink" s ON s."journalId" = j.id AND s."sourceKind" = 'CREDIT' AND s."sourceVersion" = $1
    LEFT JOIN public."MemberMoneyEvent" ae ON ae."eventKey" = $2 || s."sourceId"
    LEFT JOIN public."MemberMoneyJournal" aj ON aj."eventId" = ae.id
    WHERE e.kind = 'CREDIT_RESTORE'
    ORDER BY j.id, s."sourceId"
  `, [CREDIT_RESTORE_LINK_VERSION, CREDIT_EVENT_KEY_PREFIX])).rows);
  for (const { journalId, appliedId, kind, ...fact } of links) {
    if (!restorableApplication({ ...fact, kind: kind as MemberMoneyEventKind | null })) {
      findings.push({ identity: `${journalId}:${appliedId}`, problem: MEMBER_CREDIT_FINDING.restoreWithoutApplication });
    }
  }
  return z.array(Finding).parse(findings);
}
