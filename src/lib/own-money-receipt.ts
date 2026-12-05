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
 * The member can use the credit immediately. Xero applies it once recorded;
 * a stuck receipt leaves the booking invoice short until finance acts. A lot waits while its
 * approval request named a receipt account and it has no overpayment yet
 * ({@link PENDING_RECEIPT_LOT_WHERE}), whatever the operation's status: a
 * failed receipt keeps allocation waiting, so no credit note is ever
 * minted in its place. Every reader that could consume it asks here
 * (`INV-SSOT`): the allocation planner, the deduction and the opening-credit
 * reversal.
 */
import type { OwnMoneyReceiptAccount, Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import {
  OWN_MONEY_RECEIPT_ACCOUNTS,
  OWN_MONEY_RECEIPT_MAPPING_READ_FAILED_MESSAGE,
  OWN_MONEY_RECEIPT_REQUEST_CHANGED_MESSAGE,
  OWN_MONEY_GRANT_CONFIRMATION_REQUIRED_MESSAGE,
  OWN_MONEY_GRANT_DOCUMENTS_CHANGED_MESSAGE,
  OWN_MONEY_RECEIPT_MAPPING_KEY,
  OWN_MONEY_RECEIPT_PENDING_MESSAGE,
  ownMoneyReceiptAccountUnmappedMessage,
  type OwnMoneyReceiptStatus,
  type OwnMoneyReceiptAccountCodes,
  type OwnMoneyDocumentNotice,
  type OwnMoneyGrantConfirmation,
} from "@/lib/admin-credit-grant-account";
import { XERO_RETRYABLE_ENDED_STATUSES } from "@/lib/xero-active-operation-statuses";
import { buildOwnMoneyOverpaymentPayload, XERO_OUTBOX_OWN_MONEY_OVERPAYMENT_TYPE } from "@/lib/own-money-overpayment-payload";
import { MemberCreditValidationError } from "@/lib/policies/member-credit";
import { prisma } from "@/lib/prisma";
import { XeroAppliedCreditOperationBusyError } from "@/lib/xero-applied-credit-operation-serialization";
import { ADMIN_GRANT_NOTE_AWAITING_RETRY_CODE } from "@/lib/xero-operation-error-codes";
import { getResolvedAccountMapping } from "@/lib/xero-mappings";
import { calendarDateOfDateOnlyInstant } from "@/lib/club-time";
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

/** These receipts need finance before Xero allocation can finish. */
const RECEIPT_NEEDS_FINANCE_STATUSES: readonly string[] = XERO_RETRYABLE_ENDED_STATUSES;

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
    code = await readExplicitReceiptAccountCode(account, store);
  } catch {
    throw new MemberCreditValidationError(OWN_MONEY_RECEIPT_MAPPING_READ_FAILED_MESSAGE);
  }
  if (!code) throw new MemberCreditValidationError(ownMoneyReceiptAccountUnmappedMessage(account));
  return code;
}

async function readExplicitReceiptAccountCode(account: OwnMoneyReceiptAccount, store: Prisma.TransactionClient | typeof prisma): Promise<string | null> {
  const mapping = await getResolvedAccountMapping(OWN_MONEY_RECEIPT_MAPPING_KEY[account], store, { throwOnReadError: true });
  return mapping.codeExplicitlyConfigured ? mapping.code : null;
}

/** Which receipt accounts can be chosen now: each one's code, or null while its mapping is unset. */
export async function ownMoneyReceiptAccountCodes(): Promise<OwnMoneyReceiptAccountCodes> {
  const entries = await Promise.all(OWN_MONEY_RECEIPT_ACCOUNTS.map(async (account) => {
    try {
      return [account, await readExplicitReceiptAccountCode(account, prisma)] as const;
    } catch {
      return [account, undefined] as const;
    }
  }));
  return Object.fromEntries(entries.filter(([, code]) => code !== undefined));
}

/**
 * What the approver must check before granting a member's own money: the open
 * or converted overpayments and prepayments on the member's Xero contact, and
 * every document backing a lot the member holds, whatever its contact (credit a
 * member merge brought from another contact's document), with a snapshot the
 * approval compares under the member's key. A receipt the app itself recorded
 * is listed only while it still has a balance: one whose credit is used up is
 * neither open nor converted, and listing it for ever would make every later
 * grant need a tick. The list and the snapshot are built here together, so the
 * notice and the check cannot disagree.
 */
export async function ownMoneyGrantDocumentNotice(
  memberId: string,
  db: Pick<Prisma.TransactionClient, "member" | "memberCredit" | "xeroCashCredit"> = prisma,
): Promise<OwnMoneyDocumentNotice> {
  const member = await db.member.findUnique({ where: { id: memberId }, select: { xeroContactId: true } });
  const heldIds = [...new Set((await db.memberCredit.findMany({
    where: { memberId, amountCents: { gt: 0 }, xeroCashCreditId: { not: null } },
    select: { xeroCashCreditId: true },
  })).flatMap((lot) => (lot.xeroCashCreditId ? [lot.xeroCashCreditId] : [])))];
  const held = new Set(heldIds);
  const where: Prisma.XeroCashCreditWhereInput[] = [
    ...(member?.xeroContactId ? [{ xeroContactId: member.xeroContactId }] : []),
    ...(heldIds.length > 0 ? [{ id: { in: heldIds } }] : []),
  ];
  const rows = where.length > 0 ? await db.xeroCashCredit.findMany({
    where: { OR: where },
    select: {
      id: true, xeroDocumentId: true, kind: true, documentDate: true, totalCents: true,
      remainingCents: true, currencyCode: true, appReceiptMemberCreditId: true,
      backedCredits: { where: { amountCents: { gt: 0 }, approvalRequest: { is: { xeroCashCreditId: { not: null } } } }, select: { amountCents: true } },
    },
    orderBy: { id: "asc" },
  }) : [];
  const documents = rows.flatMap(({ backedCredits, documentDate, appReceiptMemberCreditId, ...row }) => {
    const convertedCents = backedCredits.reduce((total, credit) => total + credit.amountCents, 0);
    const listed = row.remainingCents > 0 || (appReceiptMemberCreditId === null && (convertedCents > 0 || held.has(row.id)));
    return listed ? [{ ...row, documentDate: documentDate ? calendarDateOfDateOnlyInstant(documentDate) : null, convertedCents }] : [];
  });
  const snapshot = createHash("sha256").update(JSON.stringify({ contactId: member?.xeroContactId ?? null, documents })).digest("hex");
  return { documents, snapshot };
}

export async function confirmOwnMoneyGrant(
  tx: Prisma.TransactionClient,
  memberId: string,
  adminId: string,
  confirmation: OwnMoneyGrantConfirmation | undefined,
  confirmedAt: Date,
): Promise<Prisma.InputJsonObject | undefined> {
  const notice = await ownMoneyGrantDocumentNotice(memberId, tx);
  if (confirmation && confirmation.snapshot !== notice.snapshot) {
    throw new MemberCreditValidationError(OWN_MONEY_GRANT_DOCUMENTS_CHANGED_MESSAGE);
  }
  if (notice.documents.length === 0) return undefined;
  if (!confirmation?.confirmed) throw new MemberCreditValidationError(OWN_MONEY_GRANT_CONFIRMATION_REQUIRED_MESSAGE);
  return { confirmedById: adminId, confirmedAt: confirmedAt.toISOString(), snapshot: notice.snapshot, documents: notice.documents.map((document) => ({ ...document })) };
}

/** What approval read before its transaction: the request's receipt account and that account's code now. */
export interface ReceiptReading {
  account: OwnMoneyReceiptAccount;
  bankAccountCode: string;
}

export function ownMoneyReceiptKey(payload: { memberCreditId: string; amountCents: number; bankAccountCode: string; receiptGeneration?: number }): string {
  return buildXeroIdempotencyKey("member-credit", payload.memberCreditId, "own-money-overpayment", payload.amountCents, payload.bankAccountCode, `v${payload.receiptGeneration ?? 1}`);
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
  if (lot.ownMoneyReceiptAccount !== receipt.account) throw new MemberCreditValidationError(OWN_MONEY_RECEIPT_REQUEST_CHANGED_MESSAGE);
  const member = await tx.member.findUnique({ where: { id: lot.memberId }, select: { xeroContactId: true } });
  const payload = buildOwnMoneyOverpaymentPayload({
    memberCreditId: lot.memberCreditId,
    amountCents: lot.amountCents,
    receiptAccount: receipt.account,
    bankAccountCode: receipt.bankAccountCode,
    receivedOn: xeroDocumentDateForClubToday(await readClubTimeZoneThrough(tx)),
    approvedContactId: member?.xeroContactId ?? null,
  });
  const idempotencyKey = ownMoneyReceiptKey(payload);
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
    where: { ...ownMoneyOverpaymentOperationWhere(waiting), status: { in: [...RECEIPT_NEEDS_FINANCE_STATUSES] } },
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
 * Xero and linked; waiting for the outbox; or failed or partial, so finance
 * must look (Xero allocation waits meanwhile). Lots that are not receipt lots
 * are left out, and so is the lot of a withdrawn receipt: withdrawal clears
 * its `approvalRequestId`, and the approvals list shows it through
 * `receiptWithdrawn` instead.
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

