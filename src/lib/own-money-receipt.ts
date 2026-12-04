/**
 * #5527 (owner decisions F1 and F2): a credit of a member's own money is
 * recorded in Xero as a receive overpayment the app creates, never a credit
 * note. Approval writes the lot and queues the receipt in one transaction
 * ({@link enqueueOwnMoneyOverpayment}); the worker
 * (`xero-own-money-overpayment.ts`) creates it outside every transaction and
 * stamps the lot with the overpayment, after which the lot is spent like a
 * converted one: the overpayment is allocated to the invoice, so the income
 * reaches the invoice's sales account and none is recorded at the grant.
 *
 * UNTIL THE STAMP THE LOT CANNOT BE SPENT OR DEDUCTED. A lot waits while its
 * approval request named a receipt account and it has no overpayment yet
 * ({@link PENDING_RECEIPT_LOT_WHERE}), whatever the operation's status: a
 * failed or withdrawn receipt keeps it waiting, so no credit note is ever
 * minted in its place. Every reader that could consume it asks here
 * (`INV-SSOT`): the allocation planner, the deduction and the opening-credit
 * reversal.
 */
import type { OwnMoneyReceiptAccount, Prisma } from "@prisma/client";
import {
  OWN_MONEY_RECEIPT_MAPPING_KEY,
  OWN_MONEY_RECEIPT_PENDING_MESSAGE,
  ownMoneyReceiptAccountUnmappedMessage,
  type OwnMoneyReceiptStatus,
} from "@/lib/admin-credit-grant-account";
import { buildOwnMoneyOverpaymentPayload, XERO_OUTBOX_OWN_MONEY_OVERPAYMENT_TYPE } from "@/lib/own-money-overpayment-payload";
import { MemberCreditValidationError } from "@/lib/policies/member-credit";
import { prisma } from "@/lib/prisma";
import { XeroAppliedCreditOperationBusyError } from "@/lib/xero-applied-credit-operation-serialization";
import { ADMIN_GRANT_NOTE_AWAITING_RETRY_CODE } from "@/lib/xero-operation-error-codes";
import { getResolvedAccountMapping } from "@/lib/xero-mappings";
import { readClubTimeZoneThrough } from "@/lib/club-time-zone-runtime";
import { xeroDocumentDateForClubToday } from "@/lib/xero-provider-dates";
import { buildXeroIdempotencyKey, startXeroSyncOperation } from "@/lib/xero-sync";

/** A positive lot approved from a receipt request, stamped or not. */
const RECEIPT_LOT_WHERE = {
  amountCents: { gt: 0 },
  approvalRequest: { is: { ownMoneyReceiptAccount: { not: null } } },
} as const satisfies Prisma.MemberCreditWhereInput;

/** A receipt lot that has no overpayment yet. */
export const PENDING_RECEIPT_LOT_WHERE = {
  ...RECEIPT_LOT_WHERE,
  xeroCashCreditId: null,
} as const satisfies Prisma.MemberCreditWhereInput;

/** A receipt operation in these statuses needs finance before its lot can be spent; the outbox will not run it again by itself. */
const RECEIPT_NEEDS_FINANCE_STATUSES = ["FAILED", "PARTIAL", "CANCELLED"];

/**
 * The Xero code of the account the officer chose, or a refusal naming the
 * mapping to set. A mapping that cannot be read refuses too: it must not look
 * like a choice. Read before any transaction opens.
 */
export async function resolveOwnMoneyReceiptAccountCode(
  account: OwnMoneyReceiptAccount,
  store: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<string> {
  let code: string | null;
  try {
    code = (await getResolvedAccountMapping(OWN_MONEY_RECEIPT_MAPPING_KEY[account], store, { throwOnReadError: true })).code;
  } catch {
    throw new MemberCreditValidationError("The Xero account mappings could not be read, so this credit was not recorded. Nothing was changed; try again.");
  }
  if (!code) throw new MemberCreditValidationError(ownMoneyReceiptAccountUnmappedMessage(account));
  return code;
}

/** Which receipt accounts can be chosen now: each one's code, or null while its mapping is unset. */
export async function ownMoneyReceiptAccountCodes(): Promise<Record<OwnMoneyReceiptAccount, string | null>> {
  const read = async (account: OwnMoneyReceiptAccount) => {
    try {
      return await resolveOwnMoneyReceiptAccountCode(account);
    } catch {
      return null;
    }
  };
  const [bank, stripe] = await Promise.all([read("MEMBER_RECEIPTS_BANK"), read("STRIPE_BANK")]);
  return { MEMBER_RECEIPTS_BANK: bank, STRIPE_BANK: stripe };
}

/** What approval read before its transaction: the request's receipt account and that account's code now. */
export interface ReceiptReading {
  account: OwnMoneyReceiptAccount;
  bankAccountCode: string;
}

/**
 * Before the approval's transaction: the account a receipt request chose and
 * its Xero code, or null for a request that records no receipt. An unmapped
 * account refuses the approval, changing nothing.
 */
export async function readReceiptBeforeApproval(requestId: string, db: typeof prisma = prisma): Promise<ReceiptReading | null> {
  const request = await db.adminCreditAdjustmentRequest.findUnique({ where: { id: requestId }, select: { ownMoneyReceiptAccount: true } });
  if (!request?.ownMoneyReceiptAccount) return null;
  return { account: request.ownMoneyReceiptAccount, bankAccountCode: await resolveOwnMoneyReceiptAccountCode(request.ownMoneyReceiptAccount, db) };
}

/**
 * The one repeat the app can identify: a second request for the same member,
 * cents and account while the first still waits for approval. Credit the
 * member, or their contact, already holds from a converted overpayment is not
 * evidence that a new receipt is the same money (owner decision F1 lifts
 * #5641's refusal for receipts), and a likeness to another Xero overpayment
 * is only flagged for finance (`own-money-receipt-findings.ts`). Run under
 * the member's credit-ledger key, after the request's own insert.
 */
export async function assertNoIdenticalPendingReceiptRequest(
  tx: Pick<Prisma.TransactionClient, "adminCreditAdjustmentRequest">,
  request: { id: string; memberId: string; amountCents: number; ownMoneyReceiptAccount: OwnMoneyReceiptAccount | null },
): Promise<void> {
  if (!request.ownMoneyReceiptAccount) return;
  const twin = await tx.adminCreditAdjustmentRequest.findFirst({
    where: {
      id: { not: request.id },
      memberId: request.memberId,
      amountCents: request.amountCents,
      ownMoneyReceiptAccount: request.ownMoneyReceiptAccount,
      status: "PENDING",
    },
    select: { id: true },
  });
  if (twin) {
    throw new MemberCreditValidationError(
      "A request for the same amount of this member's own money, received in the same account, is already waiting for approval. Approve or reject that one first; if this is different money, ask again once it is decided.",
    );
  }
}

/**
 * Queue the receipt for an approved lot, in the approval's transaction, after
 * its PENDING -> APPROVED claim and under the member's key. Frozen here: the
 * account's code read before the transaction, the member's linked contact and
 * the club's date. The key is the lot, its cents and the code: the
 * operation's identity, sent on every attempt.
 */
export async function enqueueOwnMoneyOverpayment(
  tx: Prisma.TransactionClient,
  lot: { memberCreditId: string; memberId: string; amountCents: number; ownMoneyReceiptAccount: OwnMoneyReceiptAccount | null },
  receipt: ReceiptReading,
): Promise<void> {
  if (lot.ownMoneyReceiptAccount !== receipt.account) throw new MemberCreditValidationError("This request changed while it was being approved. Nothing was changed; try again.");
  const member = await tx.member.findUnique({ where: { id: lot.memberId }, select: { xeroContactId: true } });
  const payload = buildOwnMoneyOverpaymentPayload({
    memberCreditId: lot.memberCreditId,
    amountCents: lot.amountCents,
    receiptAccount: receipt.account,
    bankAccountCode: receipt.bankAccountCode,
    receivedOn: xeroDocumentDateForClubToday(await readClubTimeZoneThrough(tx)),
    approvedContactId: member?.xeroContactId ?? null,
  });
  const idempotencyKey = buildXeroIdempotencyKey("member-credit", payload.memberCreditId, "own-money-overpayment", payload.amountCents, payload.bankAccountCode, "v1");
  await startXeroSyncOperation({
    direction: "OUTBOUND",
    entityType: "BANK_TRANSACTION",
    operationType: "CREATE",
    localModel: "MemberCredit",
    localId: payload.memberCreditId,
    status: "PENDING",
    idempotencyKey,
    correlationKey: idempotencyKey,
    requestPayload: payload,
    store: tx,
  });
}

/** Of these credit rows, the lots still waiting for their receipt. */
export async function pendingReceiptLotIds(
  db: Pick<Prisma.TransactionClient, "memberCredit">,
  creditIds: readonly string[],
): Promise<string[]> {
  if (creditIds.length === 0) return [];
  const rows = await db.memberCredit.findMany({
    where: { ...PENDING_RECEIPT_LOT_WHERE, id: { in: [...creditIds] } },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  return rows.map((row) => row.id);
}

/** Refuse a deduction or reversal while any of these lots waits for its receipt. */
export async function assertNoPendingReceiptLots(
  db: Pick<Prisma.TransactionClient, "memberCredit">,
  creditIds: readonly string[],
): Promise<void> {
  if ((await pendingReceiptLotIds(db, creditIds)).length > 0) {
    throw new MemberCreditValidationError(OWN_MONEY_RECEIPT_PENDING_MESSAGE);
  }
}

/**
 * At selection, inside the allocation planner's transaction and before it
 * records a slice: a plan that would spend a lot still waiting for its receipt
 * as unbacked credit goes back to the queue, recording nothing. Once the lot
 * is stamped the plan spends it from its overpayment instead.
 */
export async function assertPlannedLotsHaveReceipts(
  tx: Pick<Prisma.TransactionClient, "memberCredit" | "xeroSyncOperation">,
  mintSlices: readonly { memberCreditId: string }[],
): Promise<void> {
  const waiting = await pendingReceiptLotIds(tx, [...new Set(mintSlices.map((slice) => slice.memberCreditId))]);
  if (waiting.length === 0) return;
  // A receipt that needs finance can wait days: the scan spaces the booking's retries out, as a failed grant note's.
  const stuck = await tx.xeroSyncOperation.findFirst({
    where: { ...ownMoneyOverpaymentOperationWhere(waiting), status: { in: RECEIPT_NEEDS_FINANCE_STATUSES } },
    select: { status: true },
  });
  if (stuck) {
    throw new XeroAppliedCreditOperationBusyError(
      "Retry the member's own money receipt for this credit before allocating it. A credit note in its place would record the money twice.",
      stuck.status,
      ADMIN_GRANT_NOTE_AWAITING_RETRY_CODE,
    );
  }
  throw new XeroAppliedCreditOperationBusyError(
    "This credit's Xero receipt is still being recorded. Allocation continues once the receipt is in Xero.",
  );
}

/** The receipt operations of these lots, any status: the officer screens show where each stands. */
export function ownMoneyOverpaymentOperationWhere(creditIds: readonly string[]) {
  return {
    localModel: "MemberCredit",
    localId: { in: [...creditIds] },
    queueType: XERO_OUTBOX_OWN_MONEY_OVERPAYMENT_TYPE,
  } satisfies Prisma.XeroSyncOperationWhereInput;
}

/**
 * Where each receipt lot's Xero receipt stands, for the officer screens: in
 * Xero and linked; waiting for the outbox; or failed, partial or withdrawn,
 * so finance must look (the lot stays unspendable meanwhile). Lots that are
 * not receipt lots are left out.
 */
export async function ownMoneyReceiptStatuses(
  db: Pick<Prisma.TransactionClient, "memberCredit" | "xeroSyncOperation">,
  creditIds: readonly string[],
): Promise<Map<string, OwnMoneyReceiptStatus>> {
  const statuses = new Map<string, OwnMoneyReceiptStatus>();
  if (creditIds.length === 0) return statuses;
  const lots = await db.memberCredit.findMany({
    where: { ...RECEIPT_LOT_WHERE, id: { in: [...creditIds] } },
    select: { id: true, xeroCashCreditId: true },
  });
  const waiting = lots.filter((lot) => !lot.xeroCashCreditId).map((lot) => lot.id);
  const operations = waiting.length === 0 ? [] : await db.xeroSyncOperation.findMany({
    where: ownMoneyOverpaymentOperationWhere(waiting),
    select: { localId: true, status: true },
  });
  for (const lot of lots) {
    if (lot.xeroCashCreditId) {
      statuses.set(lot.id, "RECORDED");
      continue;
    }
    const stuck = operations.some((operation) => operation.localId === lot.id && RECEIPT_NEEDS_FINANCE_STATUSES.includes(operation.status));
    statuses.set(lot.id, stuck ? "NEEDS_FINANCE" : "WAITING");
  }
  return statuses;
}

