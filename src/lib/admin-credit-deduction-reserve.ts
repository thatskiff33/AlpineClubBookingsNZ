/** Reserve a manual deduction on the caller's member-credit ledger lock (#5241). */
import { CreditType, type MemberCredit, type Prisma } from "@prisma/client";
import { namedDeductionOf } from "@/lib/admin-credit-grant-account";
import { adminGrantCreditNoteOperationWhere } from "@/lib/admin-grant-credit-note";
import { assertNoPendingReceiptLots } from "@/lib/own-money-receipt";
import { buildAdminCreditDeductionPayload } from "@/lib/admin-credit-deduction-payload";
import { planAdminCreditDeduction, planNamedCreditDeduction, type CashDeductionLot, type CashBackedCredit, type DeductionLine, type DeductionLot } from "@/lib/admin-credit-deduction-plan";
import { MemberCreditValidationError } from "@/lib/policies/member-credit";
import { loadFreeCreditLots } from "@/lib/xero-applied-credit-lots";
import { fundingLotWhere } from "@/lib/xero-applied-credit-slice-lookup";
import { buildXeroIdempotencyKey, startXeroSyncOperation } from "@/lib/xero-sync";
import { createAuditLog } from "@/lib/audit";
import type { ClubFormat } from "@/lib/club-format";
import { formatCents } from "@/lib/utils";

/** The non-money links a reserve or restore row may carry beside its literal admin-adjustment fields. */
export interface CreditRowLinks {
  approvalRequestId?: string;
  xeroCreditNoteId?: string;
  outsideSpendConvergedAt?: Date;
  xeroCashCreditId?: string;
}

export interface DeductionRequest {
  id: string;
  memberId: string;
  amountCents: number;
  description: string;
  requestedById: string;
  approvedById: string;
  /** ALP-1205: set together on a deduction that names the duplicate it is for (`namedDeductionOf`). */
  overlapGrantRequestId?: string | null;
  overlapXeroCashCreditId?: string | null;
}

export async function writeNotelessCreditDeduction(
  tx: Prisma.TransactionClient,
  input: { memberId: string; amountCents: number; description: string; approvedById: string; approvalRequestId?: string; requestedById?: string; retiredAt?: Date },
): Promise<MemberCredit> {
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents >= 0) throw new MemberCreditValidationError("Only deductions can be written.");
  // Settled before the write so the payload carries no conditional: INV-MONEY-035's
  // scan exempts only an ADMIN_ADJUSTMENT create whose payload cannot branch.
  const outsideSpendConvergedAt = input.retiredAt ?? null;
  return tx.memberCredit.create({ data: {
    memberId: input.memberId, amountCents: input.amountCents, description: input.description,
    type: CreditType.ADMIN_ADJUSTMENT, approvedById: input.approvedById,
    requestedById: input.requestedById, approvalRequestId: input.approvalRequestId,
    outsideSpendConvergedAt,
  } });
}

/**
 * One reserve row and where its cents came from (#4517, M5c): a noted line's source lot, a converted
 * document (the row's own `xeroCashCreditId`), or neither (the noteless remainder). The journal's deduction
 * door slices the same lots.
 */
export interface DeductionReserveRow {
  credit: MemberCredit;
  slices?: DeductionLine["slices"];
}

/** Which of the member's free credit the deduction takes. */
async function planDeduction(tx: Prisma.TransactionClient, request: DeductionRequest): Promise<ReturnType<typeof planAdminCreditDeduction>> {
  const loaded = (await loadFreeCreditLots(tx, [request.memberId])).get(request.memberId);
  const free = loaded?.lots ?? [];
  const cashLots: CashDeductionLot[] = free.flatMap((lot) => (lot.xeroCashCreditId ? [{ memberCreditId: lot.memberCreditId, xeroCashCreditId: lot.xeroCashCreditId, remainingCents: lot.remainingCents }] : []));
  // ALP-1205: it takes one document's credit and no other, so a note or receipt still being raised for other credit is nothing to wait for.
  const named = namedDeductionOf(request);
  if (named) return { notelessCents: 0, lines: [], cashLines: [planNamedCreditDeduction(-request.amountCents, named.xeroCashCreditId, cashLots)] };
  const notelessIds = free.filter((lot) => !lot.xeroCreditNoteId).map((lot) => lot.memberCreditId);
  if (notelessIds.length > 0) {
    const queued = await tx.xeroSyncOperation.findFirst({
      where: adminGrantCreditNoteOperationWhere(notelessIds), select: { id: true },
    });
    if (queued) throw new MemberCreditValidationError("This credit's Xero note is still being raised; approve once its Xero note is raised.");
    // #5527: a credit of the member's own money waits for its Xero receipt the same way.
    await assertNoPendingReceiptLots(tx, notelessIds);
  }
  const noteIds = [...new Set(free.flatMap((lot) => lot.xeroCreditNoteId ?? []))];
  const [balance, cashReturning, sources, slices, funded] = await Promise.all([
    tx.memberCredit.aggregate({ where: { memberId: request.memberId }, _sum: { amountCents: true } }),
    tx.memberCreditCashAllocation.aggregate({ where: { memberCredit: { memberId: request.memberId } }, _sum: { returningCents: true } }),
    tx.memberCredit.findMany({ where: { id: { in: free.map((lot) => lot.memberCreditId) } }, select: { id: true, amountCents: true } }),
    tx.memberCreditNoteAllocation.findMany({ where: { memberCreditId: { in: free.map((lot) => lot.memberCreditId) } }, select: { memberCreditId: true } }),
    tx.memberCredit.findMany({ where: fundingLotWhere({ in: noteIds }), select: { xeroCreditNoteId: true } }),
  ]);
  const lots: DeductionLot[] = free.flatMap((lot) => {
    if (!lot.xeroCreditNoteId) return [];
    const source = sources.find((row) => row.id === lot.memberCreditId);
    if (!source) throw new MemberCreditValidationError("A credit lot changed while planning the deduction.");
    return [{
      memberCreditId: lot.memberCreditId,
      xeroCreditNoteId: lot.xeroCreditNoteId,
      remainingCents: lot.remainingCents,
      totalCents: source.amountCents,
      hasSlices: slices.some((slice) => slice.memberCreditId === lot.memberCreditId),
      writtenDownCents: loaded?.writtenDownByNote.get(lot.xeroCreditNoteId) ?? 0,
      sharesNote: funded.filter((row) => row.xeroCreditNoteId === lot.xeroCreditNoteId).length > 1,
    }];
  });
  // #5204: the balance's overpayment-backed cents are what the backed lots still hold free, plus
  // cents on their way back from a cancelled booking. Cents held on a booking left the balance
  // with their applied row, and the row a restore wrote carries no backing of its own.
  const cash: CashBackedCredit = { lots: cashLots, returningCents: cashReturning._sum.returningCents ?? 0 };
  return planAdminCreditDeduction(-request.amountCents, balance._sum.amountCents ?? 0, cash, lots);
}

/**
 * Called only after the request's PENDING -> APPROVED guarded claim, in that
 * transaction and under lockMemberCreditLedger. Writes insert-only reserve rows;
 * the outbox alone corrects Xero, outside the transaction.
 */
export async function reserveNotedCreditDeduction(
  tx: Prisma.TransactionClient,
  request: DeductionRequest,
): Promise<{ credit: MemberCredit; correctionId: string | null; rows: DeductionReserveRow[] }> {
  if (request.amountCents >= 0) throw new MemberCreditValidationError("Only deductions can be reserved.");
  const plan = await planDeduction(tx, request);
  let firstCredit: MemberCredit | undefined;
  const rows: DeductionReserveRow[] = [];
  const writeCredit = async (amountCents: number, backing: { noteId?: string; xeroCashCreditId?: string } = {}) => {
    // Links only, typed so the spread cannot carry money; the row is a literal ADMIN_ADJUSTMENT and
    // names no booking, so it has no booking-ledger leg to sync (INV-MONEY-035).
    const links: CreditRowLinks = {};
    if (!firstCredit) links.approvalRequestId = request.id;
    if (backing.noteId) Object.assign(links, { xeroCreditNoteId: backing.noteId, outsideSpendConvergedAt: new Date() });
    // #5204: the document's stamp makes this a deduction of its credit (`CASH_CREDIT_DEDUCTION_WHERE`).
    if (backing.xeroCashCreditId) links.xeroCashCreditId = backing.xeroCashCreditId;
    const row = await tx.memberCredit.create({ data: {
      ...links,
      memberId: request.memberId, amountCents: -amountCents, type: CreditType.ADMIN_ADJUSTMENT,
      description: request.description, requestedById: request.requestedById, approvedById: request.approvedById,
    } });
    firstCredit ??= row;
    return row;
  };
  if (plan.notelessCents > 0) {
    firstCredit = await writeNotelessCreditDeduction(tx, {
      memberId: request.memberId, amountCents: -plan.notelessCents, description: request.description,
      approvedById: request.approvedById, requestedById: request.requestedById, approvalRequestId: request.id,
    });
    rows.push({ credit: firstCredit });
  }
  // Nothing goes to Xero: the money stays on the document and the finance queue flags it.
  for (const line of plan.cashLines) {
    rows.push({ credit: await writeCredit(line.amountCents, { xeroCashCreditId: line.xeroCashCreditId }) });
  }
  let correctionId: string | null = null;
  if (plan.lines.length > 0) {
    const correction = await tx.adminCreditDeductionCorrection.create({ data: { requestId: request.id, memberId: request.memberId } });
    correctionId = correction.id;
    for (const line of plan.lines) {
      const row = await writeCredit(line.amountCents, { noteId: line.xeroCreditNoteId });
      rows.push({ credit: row, slices: line.slices });
      await tx.adminCreditDeductionCorrectionLine.create({ data: {
        correctionId, memberCreditId: row.id, sourceMemberCreditId: line.memberCreditId,
        xeroCreditNoteId: line.xeroCreditNoteId, amountCents: line.amountCents, mode: line.mode,
      } });
    }
    const key = buildXeroIdempotencyKey("admin-credit-deduction", request.id, "credit-note-correction", -request.amountCents, "v1");
    await startXeroSyncOperation({
      direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "UPDATE",
      localModel: "AdminCreditDeductionCorrection", localId: correctionId, status: "PENDING",
      idempotencyKey: key, correlationKey: key, createdByMemberId: request.approvedById,
      requestPayload: buildAdminCreditDeductionPayload({ correctionId }), store: tx,
    });
  }
  if (!firstCredit) throw new MemberCreditValidationError("The deduction has no available credit.");
  return { credit: firstCredit, correctionId, rows };
}

/** The member's timeline sentence for a deduction, written at approval or, with a Xero correction, at its completion. */
export function creditDeductedDisclosureText(request: Pick<DeductionRequest, "amountCents" | "description">, format: ClubFormat): string {
  return `Credit of ${formatCents(Math.abs(request.amountCents), format)} deducted from your account. Reason: ${request.description}`;
}

/**
 * The officers' record of approving a deduction whose Xero correction is queued.
 * It declares no member disclosure: the member's timeline entry is written by the
 * correction's completion (`member.credit.deduction.xero_correction.complete`),
 * once Xero agrees. Their credit balance already shows the reserved cents.
 */
export async function auditQueuedDeductionApproval(
  tx: Prisma.TransactionClient,
  input: { request: Pick<DeductionRequest, "id" | "memberId" | "requestedById" | "description">; adminId: string; creditId: string; amount: string; ipAddress?: string },
): Promise<void> {
  const { request } = input;
  await createAuditLog(
    {
      action: "member.credit.adjustment.approve",
      category: "payment",
      entityType: "AdminCreditAdjustmentRequest",
      entityId: request.id,
      memberId: input.adminId,
      targetId: request.memberId,
      details: `Xero correction queued. Approved admin credit adjustment ${request.id} as credit ${input.creditId}: ${input.amount}. Requested by ${request.requestedById}. Reason: ${request.description}.`,
      ipAddress: input.ipAddress,
    },
    tx,
  );
}
