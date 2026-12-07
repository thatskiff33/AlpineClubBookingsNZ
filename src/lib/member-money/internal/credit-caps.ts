import type { Prisma } from "@prisma/client";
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
 *   give-back or a restore never returns more credit than was applied to it.
 * - A grant or restore credits a new lot: one with no posted line yet, so one row never creates its lot twice.
 * - A CREDIT_APPLICATION's lots agree with its receivable legs: each lot's debits equal what its collect legs
 *   apply, and each lot's credits equal what it releases of applications that lot paid (a give-back returns
 *   credit only to the lot it was spent from).
 * - A CREDIT_RESTORE links each applied row it restores, each posted as a forward application (never a
 *   give-back) on its booking, none restored before; no other batch may carry a restore link.
 */

type Db = Prisma.TransactionClient;
type CreditLine = BuiltBatch["lines"][number];

const signedCredit = (line: Pick<CreditLine, "side" | "amountCents">) => (line.side === "CREDIT" ? line.amountCents : -line.amountCents);

function totals<K extends string>(lines: readonly CreditLine[], keyOf: (line: CreditLine) => K | null): Map<K, number> {
  const sums = new Map<K, number>();
  for (const line of lines) {
    const key = keyOf(line);
    if (key !== null) sums.set(key, (sums.get(key) ?? 0) + signedCredit(line));
  }
  return sums;
}

async function postedCreditCents(db: Db, where: Prisma.MemberMoneyLineWhereInput): Promise<number> {
  const rows = await db.memberMoneyLine.groupBy({ by: ["side"], where: { ...where, account: "MEMBER_CREDIT" }, _sum: { amountCents: true } });
  return rows.reduce((sum, row) => sum + signedCredit({ side: row.side, amountCents: row._sum.amountCents ?? 0 }), 0);
}

export async function checkMemberCreditBatch(db: Db, batch: BuiltBatch): Promise<void> {
  const restoreLinks = batch.sources.filter((s) => s.kind === "CREDIT" && s.version === CREDIT_RESTORE_LINK_VERSION);
  const credit = batch.lines.filter((line) => line.account === "MEMBER_CREDIT");
  if (credit.length === 0 && restoreLinks.length === 0 && batch.event.kind !== "CREDIT_RESTORE") return;
  const members = [...new Set(credit.map((line) => line.memberId!))].sort();
  for (const memberId of members) await assertMemberCreditLedgerLockHeld(db, memberId, "A member-credit posting");

  const problems: string[] = [];
  // Only a lot or booking this batch takes credit from can break its cap.
  const lots = totals(credit, (line) => JSON.stringify([line.memberId, line.creditLotId]));
  for (const [key, delta] of lots) {
    if (delta >= 0) continue;
    const [memberId, creditLotId] = JSON.parse(key) as [string, string];
    if (await postedCreditCents(db, { memberId, creditLotId }) + delta < 0) {
      problems.push(capProblem(MEMBER_CREDIT_LOT_CAP, `lot ${creditLotId} of member ${memberId}`));
    }
  }
  const bookings = totals(credit, (line) => (line.bookingId === null ? null : JSON.stringify([line.memberId, line.bookingId])));
  for (const [key, delta] of bookings) {
    if (delta <= 0) continue;
    const [memberId, bookingId] = JSON.parse(key) as [string, string];
    if (await postedCreditCents(db, { memberId, bookingId }) + delta > 0) {
      problems.push(capProblem(MEMBER_CREDIT_LOT_CAP, `booking ${bookingId} would return more of member ${memberId}'s credit than was applied`));
    }
  }
  if (batch.event.kind === "CREDIT_GRANT" || batch.event.kind === "CREDIT_RESTORE") problems.push(...await reusedLotProblems(db, credit));
  if (batch.event.kind === "CREDIT_APPLICATION") problems.push(...await applicationLotProblems(db, batch));
  if (batch.event.kind === "CREDIT_RESTORE") problems.push(...await restoreProblems(db, batch, restoreLinks.map((s) => s.id)));
  else if (restoreLinks.length > 0) problems.push("only a credit restore links applied credit as restored");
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

/** Per lot, signed cents: what a CREDIT_APPLICATION's credit legs move must match what its applications move. */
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
    else if (reversals.has(application.reversesApplicationId)) problems.push("a credit give-back releases a forward application, never a reversal");
    else add(released, lot, application.amountCents);
  }
  const same = (a: Map<string, number>, b: Map<string, number>) => a.size === b.size && [...a].every(([lot, cents]) => b.get(lot) === cents);
  if (!same(debited, collected)) problems.push("a credit application's lot debits must equal what each lot's collections apply");
  if (!same(credited, released)) problems.push("a credit give-back returns credit only to the lot that paid each application it releases");
  return problems;
}

async function restoreProblems(db: Db, batch: BuiltBatch, appliedIds: readonly string[]): Promise<string[]> {
  const credit = batch.lines.filter((line) => line.account === "MEMBER_CREDIT");
  const bookingIds = [...new Set(credit.map((line) => line.bookingId))];
  const memberIds = [...new Set(credit.map((line) => line.memberId))];
  if (appliedIds.length === 0) return ["a credit restore links the applied credit rows it restores"];
  if (credit.length === 0 || bookingIds.length !== 1 || bookingIds[0] === null || memberIds.length !== 1) {
    return ["a credit restore returns one member's credit on one booking"];
  }
  const bookingId = bookingIds[0];
  const problems: string[] = [];
  const restored = await db.memberMoneySourceLink.findMany({
    where: { sourceKind: "CREDIT", sourceVersion: CREDIT_RESTORE_LINK_VERSION, sourceId: { in: [...appliedIds] } }, select: { sourceId: true },
  });
  for (const row of restored) problems.push(`applied credit ${row.sourceId} is already restored`);
  const applied = await db.memberMoneyEvent.findMany({
    where: {
      eventKey: { in: appliedIds.map((id) => memberMoneyEventKeys.credit(id)) }, kind: "CREDIT_APPLICATION",
      // A forward application: a give-back row is never linked, whether or not it kept part applied.
      journal: { lines: { some: { account: "MEMBER_CREDIT", side: "DEBIT", bookingId, memberId: memberIds[0]! } },
        applications: { none: { reversesApplicationId: { not: null } } } },
    },
    select: { eventKey: true },
  });
  const found = new Set(applied.map((event) => event.eventKey));
  for (const id of appliedIds) {
    if (!found.has(memberMoneyEventKeys.credit(id))) problems.push(`applied credit ${id} is not a posted application on booking ${bookingId}`);
  }
  return problems;
}

const Finding = z.object({ identity: z.string(), problem: z.string() });

/**
 * The verifier's view of the same rules, over the whole journal: `credit_lot_overdrawn` (a lot below zero for its
 * member) and `restore_without_application` (a booking's credit returned beyond what was applied, a restore with
 * no link, or a link naming no posted forward application of the restore's member on its booking).
 */
export async function memberCreditFindings(client: Client): Promise<z.infer<typeof Finding>[]> {
  const { rows } = await client.query(`
    SELECT l."memberId" || ':' || l."creditLotId" AS identity, 'credit_lot_overdrawn' AS problem
    FROM public."MemberMoneyLine" l WHERE l.account = 'MEMBER_CREDIT'
    GROUP BY l."memberId", l."creditLotId"
    HAVING sum(CASE l.side WHEN 'CREDIT' THEN l."amountCents"::bigint ELSE -l."amountCents"::bigint END) < 0
    UNION ALL
    SELECT l."memberId" || ':' || l."bookingId", 'restore_without_application'
    FROM public."MemberMoneyLine" l WHERE l.account = 'MEMBER_CREDIT' AND l."bookingId" IS NOT NULL
    GROUP BY l."memberId", l."bookingId"
    HAVING sum(CASE l.side WHEN 'CREDIT' THEN l."amountCents"::bigint ELSE -l."amountCents"::bigint END) > 0
    UNION ALL
    SELECT j.id, 'restore_without_application'
    FROM public."MemberMoneyJournal" j JOIN public."MemberMoneyEvent" e ON e.id = j."eventId"
    WHERE e.kind = 'CREDIT_RESTORE' AND NOT EXISTS (
      SELECT 1 FROM public."MemberMoneySourceLink" s WHERE s."journalId" = j.id AND s."sourceKind" = 'CREDIT' AND s."sourceVersion" = $1)
    UNION ALL
    SELECT j.id || ':' || s."sourceId", 'restore_without_application'
    FROM public."MemberMoneyJournal" j
    JOIN public."MemberMoneyEvent" e ON e.id = j."eventId"
    JOIN public."MemberMoneySourceLink" s ON s."journalId" = j.id AND s."sourceKind" = 'CREDIT' AND s."sourceVersion" = $1
    WHERE e.kind = 'CREDIT_RESTORE' AND NOT EXISTS (
      SELECT 1 FROM public."MemberMoneyEvent" ae
      JOIN public."MemberMoneyJournal" aj ON aj."eventId" = ae.id
      JOIN public."MemberMoneyLine" al ON al."journalId" = aj.id AND al.account = 'MEMBER_CREDIT' AND al.side = 'DEBIT'
      WHERE ae."eventKey" = $2 || s."sourceId" AND ae.kind = 'CREDIT_APPLICATION'
        AND NOT EXISTS (SELECT 1 FROM public."MemberMoneyApplication" ga WHERE ga."journalId" = aj.id AND ga."reversesApplicationId" IS NOT NULL)
        AND (al."bookingId", al."memberId") IN (SELECT r."bookingId", r."memberId" FROM public."MemberMoneyLine" r
          WHERE r."journalId" = j.id AND r.account = 'MEMBER_CREDIT'))
  `, [CREDIT_RESTORE_LINK_VERSION, CREDIT_EVENT_KEY_PREFIX]);
  return z.array(Finding).parse(rows);
}
