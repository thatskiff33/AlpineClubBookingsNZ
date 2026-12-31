import type { Prisma } from "@prisma/client";
import { exactPrefix } from "../../prisma-exact-prefix";
import { capProblem } from "./cap-problems";
import {
  applicationRoleOf,
  memberMoneyApplicationTotals,
  memberMoneyConservationProblems,
  refundFamilyKey,
  sameApplicationDebtor,
  type ApplicationSource,
  type ApplicationState,
} from "./application-state";
import { memberMoneyApplicationKeys } from "./keys";
import { MemberMoneyPlanError, type BuiltBatch } from "./plan";
import type { ApplicationCheck } from "./store";

type Db = Prisma.TransactionClient;

/**
 * #4519 (Ledger M7): applications that name no booking, such as a receipt
 * collecting a subscription charge (R07, R08). The booking path
 * (`prepareApplications` in `store.ts`) serialises on the booking's Payment row
 * and reads the booking's whole population. A member's own obligation has
 * neither, so this reads the obligations the batch names, every successor a
 * member merge gave them, the source lines, and every application on either. It
 * holds the same rules: shape, debtor and currency, exact reversals, C1 on each
 * source, and C2 over the whole charge.
 *
 * Only a collection is allowed: funding and paying refunds stay booking-scoped.
 *
 * PRECONDITION, the caller's: it holds the row every writer applying to these
 * obligations takes (the subscription doors lock the charge row), so what is
 * read here stays true until commit. `check` gives the charge's live amount as
 * the caller read it under that row; a fresh collection without one is refused.
 */
export async function prepareMemberApplications(
  db: Db, batch: BuiltBatch, lineIds: string[], applicationIds: string[], check?: ApplicationCheck,
): Promise<ApplicationState> {
  const state = await readMemberApplicationState(db, batch);
  const originalState = structuredClone(state);
  for (const obligation of batch.obligations) state.obligations.push({
    id: obligation.key, key: obligation.key, kind: obligation.kind, faceCents: obligation.faceCents,
    debtorKind: obligation.debtorKind, memberId: obligation.memberId, organisationId: obligation.organisationId, currency: batch.journal.currency,
  });
  for (const [index, line] of batch.lines.entries()) {
    state.sources.push({ ...line, sourceKind: batch.sources[line.source]!.kind, id: lineIds[index]!, currency: batch.journal.currency, reversed: false,
      obligationId: state.obligations.find((o) => o.key === line.obligationKey)?.id ?? null, capture: null });
  }
  const problems: string[] = [];
  let raises = false;
  for (const [index, application] of batch.applications.entries()) {
    const sourceId = "lineId" in application.source ? application.source.lineId : lineIds[application.source.line]!;
    const source = state.sources.find((s) => s.id === sourceId);
    const obligation = state.obligations.find((o) => o.key === application.obligationKey);
    if (!source || !obligation) { problems.push("application source or obligation does not exist"); continue; }
    if (applicationRoleOf(source, obligation) !== "collect" || application.reservationAttemptKey) problems.push("an application naming no booking may only collect");
    if (!sameApplicationDebtor(source, obligation) || source.currency !== batch.journal.currency) problems.push("application shape, currency or debtor mismatch");
    if (application.reversesApplicationId) {
      const original = state.applications.find((a) => a.id === application.reversesApplicationId);
      if (!original || original.sourceLineId !== source.id || original.obligationId !== obligation.id || original.amountCents !== application.amountCents
        || state.applications.some((a) => a.reversesApplicationId === original.id)) problems.push("application reversal is not an exact unreversed application");
    } else {
      raises = true;
      if (source.reversed) problems.push("cannot apply a reversed source");
    }
    state.applications.push({ id: applicationIds[index]!, sourceLineId: source.id, obligationId: obligation.id, amountCents: application.amountCents,
      reversesApplicationId: application.reversesApplicationId });
  }
  if (problems.length > 0) throw new MemberMoneyPlanError(problems);
  problems.push(...memberMoneyConservationProblems(state).map((p) => capProblem(p.problem, p.identity)));
  const totals = memberMoneyApplicationTotals(state);
  if ([...totals.obligations.values()].some((net) => net < 0)) problems.push("C2: an obligation is collected below zero");
  if (raises) {
    const families = new Set(batch.applications.map((a) => refundFamilyKey(a.obligationKey)));
    if (families.size !== 1) problems.push("a collection naming no booking collects exactly one charge");
    if (!check) problems.push("a collection naming no booking needs its charge's live amount");
    else {
      const collected = state.obligations.filter((o) => families.has(refundFamilyKey(o.key)))
        .reduce((sum, o) => sum + (totals.obligations.get(o.id) ?? 0), 0);
      if (collected > check.liveChargeCents) problems.push("C2: collect exceeds the charge's live amount");
    }
  }
  if (problems.length > 0) throw new MemberMoneyPlanError(problems);
  return originalState;
}

const OBLIGATION_SELECT = {
  id: true, obligationKey: true, kind: true, faceCents: true, debtorKind: true, memberId: true, organisationId: true,
  journal: { select: { currency: true } },
} as const;

/** The named charges with their successors, the named source lines, every application on either, and whatever those name. */
async function readMemberApplicationState(db: Db, batch: BuiltBatch): Promise<ApplicationState> {
  const roots = [...new Set(batch.applications.map((a) => refundFamilyKey(a.obligationKey)))];
  const lineIds = batch.applications.flatMap((a) => "lineId" in a.source ? [a.source.lineId] : []);
  const named = await db.memberMoneyObligation.findMany({
    where: { OR: roots.flatMap((root) => [{ obligationKey: root }, { obligationKey: exactPrefix(memberMoneyApplicationKeys.successorPrefix(root)) }]) },
    select: OBLIGATION_SELECT,
  });
  const namedIds = named.map((o) => o.id);
  if (namedIds.length > 0 && await db.memberMoneyLine.findFirst({ where: { obligationId: { in: namedIds }, bookingId: { not: null } }, select: { id: true } })) {
    throw new MemberMoneyPlanError(["an application naming no booking names a booking's obligation"]);
  }
  const applications = await db.memberMoneyApplication.findMany({
    where: { OR: [{ obligationId: { in: namedIds } }, { sourceLineId: { in: lineIds } }] },
    select: { id: true, sourceLineId: true, obligationId: true, amountCents: true, reversesApplicationId: true },
  });
  const otherIds = [...new Set(applications.map((a) => a.obligationId))].filter((id) => !namedIds.includes(id));
  const obligations = otherIds.length === 0 ? named
    : [...named, ...await db.memberMoneyObligation.findMany({ where: { id: { in: otherIds } }, select: OBLIGATION_SELECT })];
  const lines = await db.memberMoneyLine.findMany({
    where: { id: { in: [...new Set([...lineIds, ...applications.map((a) => a.sourceLineId)])] } },
    select: { id: true, account: true, side: true, amountCents: true, debtorKind: true, memberId: true, organisationId: true, bookingId: true,
      obligationId: true, journal: { select: { currency: true } }, source: { select: { sourceKind: true } }, reversedBy: { select: { id: true } } },
  });
  return {
    sources: lines.map(({ journal, source, reversedBy, ...line }): ApplicationSource => ({
      ...line, sourceKind: source.sourceKind, currency: journal.currency, capture: null, reversed: reversedBy !== null,
    })),
    obligations: obligations.map(({ obligationKey, journal, ...obligation }) => ({ ...obligation, key: obligationKey, currency: journal.currency })),
    applications,
    reservations: [],
  };
}
