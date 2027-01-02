/**
 * #5682: what officers have deducted from an earlier own-money grant's OWN
 * credit. A grant that may be the same money as a Xero overpayment holds that
 * much of it back from conversion, and beside converted credit reads as a
 * possible duplicate to deduct (`xero-cash-credit-earlier-grants.ts`). Taking
 * the duplicate off the grant's credit removes it, so the grant counts net of
 * those cents, and no others:
 * - a credit with its own Xero receipt (#5527): deductions stamped with that receipt;
 * - a credit on a Xero note: the correction lines on it, when it is the only
 *   credit the note funds (a shared note does not say whose cents went), and
 *   only what of them still stands: a completed correction undone in Xero gives
 *   the member its cents back (#4270, {@link standingCorrections});
 * - a credit with neither: the noteless deductions the free-credit loader
 *   places on it (`freeCreditLots`, never placed again here, `INV-SSOT`), up
 *   to what was deducted since the credit was written.
 * Credit spent, voided or not surely the grant's still counts in full, which
 * errs toward holding back.
 *
 * A deduction with a Xero correction still queued can be cancelled, which
 * gives the member its cents back. So it does not free room to convert until
 * it completes, but it does end the advice to deduct, which would otherwise be
 * followed twice. A cancelled one counts for neither.
 */
import type { AdminCreditDeductionCorrectionStatus, Prisma } from "@prisma/client";
import { NOTELESS_DEDUCTION_WHERE } from "@/lib/admin-credit-noteless-deductions";
import { loadFreeCreditLots } from "@/lib/xero-applied-credit-lots";
import { fundingLotWhere } from "@/lib/xero-applied-credit-slice-lookup";
import { CASH_CREDIT_DEDUCTION_WHERE } from "@/lib/xero-cash-credit-deductions";
import { creditNoteWriteDownWhere } from "@/lib/xero-credit-note-write-down";

/** What a grant's request selects for this count: its amount and the credit its approval wrote. */
export const GRANT_OWN_CREDIT_SELECT = {
  id: true,
  memberId: true,
  amountCents: true,
  ownMoneyReceiptAccount: true,
  approvedCredit: { select: { id: true, xeroCreditNoteId: true, xeroCashCreditId: true, createdAt: true } },
} as const satisfies Prisma.AdminCreditAdjustmentRequestSelect;

type GrantWithCredit = Prisma.AdminCreditAdjustmentRequestGetPayload<{ select: typeof GRANT_OWN_CREDIT_SELECT }>;
type GrantCredit = NonNullable<GrantWithCredit["approvedCredit"]>;

/** The cents deducted from one grant's own credit, never more than the grant. */
export interface GrantOwnDeductions {
  /** Deductions nothing can cancel now: these free room to convert. */
  settledCents: number;
  /** Those, and the ones whose Xero correction is still queued: these end the advice to deduct. */
  withReservedCents: number;
}

/** A deduction's cents, and the state of its Xero correction (null when it needed none). */
interface DeductedCents {
  cents: number;
  correction: AdminCreditDeductionCorrectionStatus | null;
}

/** Whether a deduction is final, for each figure. */
const settled = (row: DeductedCents) => row.correction === null || row.correction === "COMPLETED";
const notCancelled = (row: DeductedCents) => row.correction !== "CANCELLED";
/** `notCancelled`, for a query of the officers' deduction requests. */
export const DEDUCTION_NOT_CANCELLED_WHERE = {
  OR: [{ deductionCorrection: { is: null } }, { deductionCorrection: { is: { status: { not: "CANCELLED" } } } }],
} as const satisfies Prisma.AdminCreditAdjustmentRequestWhereInput;
/**
 * #5551: the lines of such a request whose cents a cancel gave back while its corrected lines stayed.
 * The request still says its whole amount, so a count of requests takes these off it; a count of
 * ledger rows does not, because each line's restore row is already in the ledger.
 */
export const GIVEN_BACK_LINE_WHERE = {
  completedAt: null,
  correction: { status: "COMPLETED", cancelledAt: { not: null } },
} as const satisfies Prisma.AdminCreditDeductionCorrectionLineWhereInput;
const sumCents = (rows: readonly DeductedCents[]) => rows.reduce((sum, row) => sum + row.cents, 0);

/** A row that writes a note down (negative) or gives some of it back (positive), and its correction when an officer's deduction wrote it. */
interface NoteWriteDownRow {
  amountCents: number;
  deductionCorrectionLine: { correction: { status: AdminCreditDeductionCorrectionStatus } } | null;
}

/**
 * How much of the officers' deductions on a note still stands, from the note's
 * write-down rows in the order they were written. A row that gives cents back
 * says how much, not whose: a cancelled correction's, one undone in Xero, or
 * credit spent outside the app that came back. So it is taken off the
 * deductions first: exact for a cancelled one, and toward holding back when
 * outside spending comes back beside a deduction that stands. The note's net write-down is not
 * enough: outside spending would stand in for a deduction that was undone, and
 * those cents could then be converted beside the ones the member got back.
 *
 * LIMIT: it knows only what the mirror wrote, which is the net change since its
 * last row. Outside spending with no row of its own, because it falls between
 * two readings the mirror acted on (it waits while a correction or a booking's
 * use of the note is in progress) or the credit was already drawn on a booking
 * or gone from the member's balance, makes the row for an undone correction smaller, or none. A
 * deduction that is gone then still counts by that much.
 */
function standingCorrections(rows: readonly NoteWriteDownRow[]): GrantOwnDeductions {
  let standingCents = 0;
  let reservedCents = 0;
  for (const { amountCents, deductionCorrectionLine } of rows) {
    if (amountCents > 0) standingCents = Math.max(0, standingCents - amountCents);
    else if (deductionCorrectionLine) {
      standingCents -= amountCents;
      if (deductionCorrectionLine.correction.status === "RESERVED") reservedCents -= amountCents;
    }
  }
  return { settledCents: Math.max(0, standingCents - reservedCents), withReservedCents: standingCents };
}

/** Per grant request id, what was deducted from its own credit. A grant with none, or with no credit yet, has no entry. */
export async function grantOwnDeductions(
  db: Prisma.TransactionClient,
  grants: readonly GrantWithCredit[],
): Promise<Map<string, GrantOwnDeductions>> {
  const byGrant = new Map<string, GrantOwnDeductions>();
  const receiptGrants: Array<[GrantWithCredit, string]> = [];
  const notedGrants: Array<[GrantWithCredit, string]> = [];
  const notelessGrants: Array<[GrantWithCredit, GrantCredit]> = [];
  for (const grant of grants) {
    const lot = grant.approvedCredit;
    if (!lot) continue;
    if (lot.xeroCashCreditId) receiptGrants.push([grant, lot.xeroCashCreditId]);
    else if (lot.xeroCreditNoteId) notedGrants.push([grant, lot.xeroCreditNoteId]);
    // A receipt credit whose Xero receipt is not recorded yet cannot be deducted: nothing to count.
    else if (!grant.ownMoneyReceiptAccount) notelessGrants.push([grant, lot]);
  }
  const record = (grant: GrantWithCredit, settledCents: number, withReservedCents: number) => {
    const own = (cents: number) => Math.min(Math.max(0, cents), grant.amountCents);
    if (withReservedCents > 0) byGrant.set(grant.id, { settledCents: own(settledCents), withReservedCents: own(withReservedCents) });
  };

  if (receiptGrants.length > 0) {
    const deducted = await db.memberCredit.groupBy({
      by: ["xeroCashCreditId"],
      where: { ...CASH_CREDIT_DEDUCTION_WHERE, xeroCashCreditId: { in: receiptGrants.map(([, receiptId]) => receiptId) } },
      _sum: { amountCents: true },
    });
    const centsByReceipt = new Map(deducted.map((row) => [row.xeroCashCreditId, -(row._sum.amountCents ?? 0)] as const));
    for (const [grant, receiptId] of receiptGrants) record(grant, centsByReceipt.get(receiptId) ?? 0, centsByReceipt.get(receiptId) ?? 0);
  }

  if (notedGrants.length > 0) {
    const noteIds = [...new Set(notedGrants.map(([, noteId]) => noteId))];
    const [funded, writeDowns] = await Promise.all([
      db.memberCredit.findMany({ where: fundingLotWhere({ in: noteIds }), select: { xeroCreditNoteId: true } }),
      db.memberCredit.findMany({
        where: creditNoteWriteDownWhere({ in: [...new Set(notedGrants.map(([grant]) => grant.memberId))] }, noteIds),
        select: { memberId: true, xeroCreditNoteId: true, amountCents: true, deductionCorrectionLine: { select: { correction: { select: { status: true } } } } },
        // The marker is the app's clock, stamped under the member's credit-ledger key: the order they happened in, unless
        // that clock steps back by more than the time between two of them.
        orderBy: [{ outsideSpendConvergedAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      }),
    ]);
    for (const [grant, noteId] of notedGrants) {
      if (funded.filter((lot) => lot.xeroCreditNoteId === noteId).length !== 1) continue;
      const own = standingCorrections(writeDowns.filter((row) => row.memberId === grant.memberId && row.xeroCreditNoteId === noteId));
      record(grant, own.settledCents, own.withReservedCents);
    }
  }

  if (notelessGrants.length > 0) {
    const memberIds = [...new Set(notelessGrants.map(([grant]) => grant.memberId))];
    const [lotsByMember, rows] = await Promise.all([
      loadFreeCreditLots(db, memberIds),
      db.memberCredit.findMany({
        where: { ...NOTELESS_DEDUCTION_WHERE, memberId: { in: memberIds } },
        select: { memberId: true, amountCents: true, createdAt: true, approvalRequest: { select: { deductionCorrection: { select: { status: true } } } } },
      }),
    ]);
    for (const [grant, lot] of notelessGrants) {
      const placedCents = lotsByMember.get(grant.memberId)?.notelessCentsByLotId.get(lot.id) ?? 0;
      const deductions = rows.filter((row) => row.memberId === grant.memberId)
        .map((row) => ({ cents: -row.amountCents, correction: row.approvalRequest?.deductionCorrection?.status ?? null, since: row.createdAt >= lot.createdAt }));
      // The placement does not say which deduction each cent came from. So every cent this figure leaves out is taken
      // to have landed here, and only deductions made since the credit existed can have come from it.
      const own = (counts: (row: DeductedCents) => boolean) => Math.min(
        placedCents - sumCents(deductions.filter((row) => !counts(row))),
        sumCents(deductions.filter((row) => counts(row) && row.since)),
      );
      record(grant, own(settled), own(notCancelled));
    }
  }
  return byGrant;
}
