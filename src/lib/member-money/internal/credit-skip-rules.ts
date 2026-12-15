import type { MemberMoneyDebtorKind } from "@prisma/client";
import type { CreditLotSlice, CreditRelease } from "./credit-plan";
import { collectExceedsLiveCharge } from "./store";

/**
 * THE CREDIT DOORS' SKIP DECISIONS (#4517, Ledger M5b and M5c), pure: from facts a door (`credit-posting.ts`,
 * `credit-write-downs.ts`) or the census has already read, whether the journal can take a credit row, and the
 * lot slices or releases it would post. No reads and no ordering here: the callers read in
 * `CREDIT_LOT_USE_ORDER` (`INV-MONEY-054`), and the live-charge rule is the store's own (`collectExceedsLiveCharge`).
 */

/** Why a credit row was left out of the journal. The census reports the same words. */
export const CREDIT_SKIP_REASONS = [
  "no charge obligation",
  "older unposted lot",
  "over remaining",
  "over give-back",
  "unrestorable link",
  "unposted grant",
  "unjournaled give-back",
  "over the live charge",
  "merged member",
  // M5c: a reversal whose write-down the journal never took (or, for the census, whose restore row names no
  // write-down it reverses), and an undone outside spend no whole batch matches.
  "unposted write-down",
  "partial un-spend",
  // M5c: an officer's grant or deduction whose request lacks a reason (a description of spaces) or a person.
  "incomplete approval",
] as const;
export type CreditSkipReason = (typeof CREDIT_SKIP_REASONS)[number];

/** The booking's root charge obligation: its debtor, and whether a member merge's successor has replaced it. */
export interface ChargeFact {
  debtorKind: MemberMoneyDebtorKind;
  memberId: string | null;
  superseded: boolean;
}

/**
 * An application collects the root charge, which must name the spending member. A merge leaves it
 * naming the merged-away member until a collection posts a successor; the store refuses either.
 */
export function chargeDebtorSkip(charge: ChargeFact | null, memberId: string): "no charge obligation" | "merged member" | null {
  if (!charge) return "no charge obligation";
  if (charge.superseded || charge.debtorKind !== "MEMBER" || charge.memberId !== memberId) return "merged member";
  return null;
}

export interface LotFact {
  id: string;
  /** A `MEMBER_CREDIT` line names this lot. No line means the grant was never posted. */
  posted: boolean;
  /** Credits less debits. Zero is spent, not missing. */
  remaining: number;
}

/**
 * Spend `cents` from lots in the order given. An older lot with no posted line blocks the walk:
 * a newer posted lot is not used ahead of it. Lots the journal has already spent are passed.
 */
export function slicesFromLots(lots: readonly LotFact[], cents: number): { slices: CreditLotSlice[] } | { skip: CreditSkipReason } {
  let need = cents;
  const slices: CreditLotSlice[] = [];
  for (const lot of lots) {
    if (need === 0) break;
    if (!lot.posted) return { skip: "older unposted lot" };
    if (lot.remaining <= 0) continue;
    const take = Math.min(lot.remaining, need);
    slices.push({ creditLotId: lot.id, cents: take });
    need -= take;
  }
  if (need > 0 || slices.length === 0) return { skip: "over remaining" };
  return { slices };
}

/**
 * A deduction row's lots, each capped at the cents the reserve took from it (`reserveNotedCreditDeduction`'s
 * slices), then walked as `slicesFromLots`. A lot the reserve did not name gives nothing.
 */
export function slicesFromReserved(lots: readonly LotFact[], reserved: ReadonlyMap<string, number>, cents: number): { slices: CreditLotSlice[] } | { skip: CreditSkipReason } {
  return slicesFromLots(lots.map((lot) => ({ ...lot, remaining: Math.min(lot.remaining, reserved.get(lot.id) ?? 0) })), cents);
}

/**
 * The census's reading of a noted deduction row when several lots share the note: the reserve's per-lot split is
 * not stored (`AdminCreditDeductionCorrectionLine` keeps the first lot and the total), so the row is reported
 * postable only when every funding lot still holds the most the reserve could have taken from it, the lesser of
 * the row and the lot (`bound`). Otherwise `over remaining`, which may report a skip the door would not make
 * (a stated limit), never a post it would refuse.
 */
export function unknownSplitSkip(lots: readonly (LotFact & { bound: number })[]): CreditSkipReason | null {
  if (lots.length === 0) return "over remaining";
  if (lots.some((lot) => !lot.posted)) return "older unposted lot";
  return lots.every((lot) => lot.remaining >= lot.bound) ? null : "over remaining";
}

/** A posted grant as its reversal reads it; null when the journal never took the grant. */
export interface GrantJournalFact {
  reversed: boolean;
  /** The members its `MEMBER_CREDIT` credit lines name. A merge moves the lot row, never these lines. */
  lineMemberIds: readonly (string | null)[];
  grantedCents: number;
}

/**
 * Whether a whole-grant reversal (an opening batch's reversal, an own-money withdrawal) posts for `memberId`, the
 * member whose key the caller holds: `reversed` when it already has (nothing to post), or why it skips. The door
 * and the census both decide by this.
 */
export function grantReversalSkip(grant: GrantJournalFact | null, memberId: string, lotRemaining: number): CreditSkipReason | "reversed" | null {
  if (!grant) return "unposted grant";
  if (grant.reversed) return "reversed";
  if (grant.lineMemberIds.some((lineMemberId) => lineMemberId !== memberId)) return "merged member";
  return lotRemaining === grant.grantedCents ? null : "over remaining";
}

/**
 * An application the lots can fund still stays unjournaled when posting it would
 * collect the gross after a give-back the journal never took, or would collect
 * more than the booking's live charge. Either one refuses the confirmation
 * (`C2`) and rolls the settle back; leaving the key unused does not.
 */
export function applicationCollectionSkip(input: {
  unjournaledGiveBack: boolean;
  collectedCents: number;
  liveChargeCents: number;
  applicationCents: number;
}): "unjournaled give-back" | "over the live charge" | null {
  if (input.unjournaledGiveBack) return "unjournaled give-back";
  if (collectExceedsLiveCharge({
    beforeCents: input.collectedCents,
    afterCents: input.collectedCents + input.applicationCents,
    liveChargeCents: input.liveChargeCents,
  })) return "over the live charge";
  return null;
}

export interface OpenApplication {
  id: string;
  applicationKey: string;
  amountCents: number;
  sourceLineId: string;
  creditLotId: string;
  obligationKey: string;
  /** The member the application's credit line names. A merge moves the row, never the line. */
  memberId: string | null;
  /** The credit row whose journal posted it, for ordering keeps with the application they continue. */
  rowId: string;
}

/**
 * Release oldest open applications until `cents` is covered. The last, partial slice sets `keepCents`.
 * An open application whose line names another member (a merge) skips the whole give-back: releasing
 * it would return credit to `memberId` on a booking where the journal applied none of theirs.
 */
export function releasesForGiveBack(
  applications: readonly OpenApplication[],
  cents: number,
  memberId: string,
  fromLotId?: string,
): { releases: CreditRelease[] } | { skip: "over give-back" | "merged member" } {
  const open = fromLotId === undefined ? applications : applications.filter((application) => application.creditLotId === fromLotId);
  if (open.some((application) => application.memberId !== memberId)) return { skip: "merged member" };
  let need = cents;
  const releases: CreditRelease[] = [];
  for (const application of open) {
    if (need === 0) break;
    const take = Math.min(application.amountCents, need);
    if (take <= 0) continue;
    releases.push({
      applicationId: application.id, sourceLineId: application.sourceLineId, obligationKey: application.obligationKey,
      creditLotId: application.creditLotId, applicationCents: application.amountCents, keepCents: application.amountCents - take,
    });
    need -= take;
  }
  if (need > 0 || releases.length === 0) return { skip: "over give-back" };
  return { releases };
}
