import type { Prisma } from "@prisma/client";
import { exactPrefix } from "../../prisma-exact-prefix";
import { eventKeyPrefixOf, memberMoneyEventKeys } from "./keys";

/**
 * JOINING FEES AS THE JOURNAL HOLDS THEM (ALP-1394). Reads only. R19 is the one
 * record an earlier release kept of a fee it charged, so a fee with no
 * `MemberJoiningFeeCharge` row gets its amount and date from here, never a guess.
 */
export interface PostedJoiningFee {
  feeId: string;
  /** What R19 charged; null where it says the member was exempt. */
  chargedCents: number | null;
  chargedAt: Date;
}

type Db = Pick<Prisma.TransactionClient, "memberMoneyEvent" | "memberJoiningFeeCharge">;
const PAGE = 200;

export async function readPostedJoiningFees(db: Pick<Db, "memberMoneyEvent">, feeIds: readonly string[]): Promise<PostedJoiningFee[]> {
  const events = await db.memberMoneyEvent.findMany({
    where: { eventKey: { in: feeIds.map((id) => memberMoneyEventKeys.joiningFee(id)) } },
    select: { kind: true, sourceIdentity: true, effectiveAt: true, journal: { select: { obligations: { select: { faceCents: true } } } } },
  });
  return events.map((event) => ({
    feeId: event.sourceIdentity, chargedAt: event.effectiveAt,
    chargedCents: event.kind === "CHARGE" ? event.journal!.obligations.reduce((sum, obligation) => sum + obligation.faceCents, 0) : null,
  }));
}

/** Every fee R19 names that has no row: an earlier release charged it. */
export async function listJoiningFeesWithoutRow(db: Db): Promise<string[]> {
  const missing: string[] = [];
  for (let cursor: string | undefined; ;) {
    const events = await db.memberMoneyEvent.findMany({
      where: { eventKey: exactPrefix(eventKeyPrefixOf(memberMoneyEventKeys.joiningFee)) },
      orderBy: { id: "asc" }, take: PAGE, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}), select: { id: true, sourceIdentity: true },
    });
    if (events.length === 0) return missing;
    cursor = events.at(-1)!.id;
    const rows = await db.memberJoiningFeeCharge.findMany({ where: { id: { in: events.map((event) => event.sourceIdentity) } }, select: { id: true } });
    const known = new Set(rows.map((row) => row.id));
    missing.push(...events.map((event) => event.sourceIdentity).filter((id) => !known.has(id)));
  }
}
