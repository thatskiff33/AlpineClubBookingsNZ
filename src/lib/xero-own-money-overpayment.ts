/**
 * #5527 (owner decisions F1 and F2): creates the Xero receive overpayment for
 * one approved credit of a member's own money, and stamps the lot with it.
 * The outbox calls this; approval only queues the operation
 * (`own-money-receipt.ts`). Every Xero call is outside every transaction.
 *
 * ONE RECEIPT PER LOT, WHATEVER HAPPENS TO A REPLY:
 * 1. A lot already stamped with its own receipt is a replay: the operation
 *    completes, and nothing is sent.
 * 2. A receipt this operation already recorded (its two links on the lot,
 *    and the overpayment's snapshot row) is used as it is; links without the
 *    row are checked in Xero again, as in 3, and never lead to a create.
 * 3. Otherwise Xero is searched by the receipt's reference before anything is
 *    written. One exact match is adopted. More than one, a removed one, or one
 *    that differs in contact, type, cents, account or reference is left for
 *    finance (PARTIAL): the app cannot prove which, if any, is this receipt,
 *    and it never creates another to clear the doubt, even once Xero's
 *    idempotency key has expired.
 * 4. Only with no match is the receipt created, under the operation's key;
 *    what Xero answers is checked the same way before it is recorded.
 *
 * THE STAMP. The overpayment's snapshot row is found or written first, with
 * the lot and the bank transaction on it, outside the stamp's transaction, so
 * the row's id is known before any lock and no row write lock is held into it.
 * The transaction then checks the claim is still this run's, takes the lot
 * owner's credit-ledger key and then the document's key (the order a
 * conversion's approval takes them, `INV-LOCK-002`), re-reads the owner and
 * the lot, stamps the lot with a guarded null -> id update and completes the
 * operation, all or nothing. A lost claim, or an owner changed by a merge
 * between the read and the lock, writes nothing: the operation is retried and
 * the posted receipt is never moved to another contact.
 *
 * The receipt names no sales account and no tax: the money sits in Accounts
 * Receivable until the overpayment is allocated to an invoice when the credit
 * is spent, and the income reaches that invoice's sales account then (F2).
 */
import { CreditType, type Prisma } from "@prisma/client";
import { BankTransaction } from "xero-node";
import { getClubFormat } from "@/lib/club-format-settings";
import { lockMemberCreditLedger } from "@/lib/member-credit";
import {
  buildOwnMoneyOverpaymentPayload,
  OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE,
  OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE,
  ownMoneyOverpaymentReference,
  type OwnMoneyOverpaymentPayload,
} from "@/lib/own-money-overpayment-payload";
import { isPrismaUniqueConstraintError } from "@/lib/prisma-errors";
import { prisma } from "@/lib/prisma";
import { callXeroApi, getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import {
  findXeroBankTransactionsByReference,
  readXeroBankTransaction,
  readXeroBankTransactionById,
  XeroBankTransactionReadError,
  type XeroBankTransactionRecord,
} from "@/lib/xero-bank-transactions";
import { lockXeroCashCreditDocument } from "@/lib/xero-cash-credit-conversion";
import { findOrCreateXeroContact } from "@/lib/xero-contacts";
import { ownRunningClaim, type XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { holdsXeroOperationClaim } from "@/lib/xero-operation-claim";
import { asRecord } from "@/lib/xero-json";
import { completeXeroSyncOperation, failXeroSyncOperation, upsertXeroObjectLink } from "@/lib/xero-sync";
import { xeroOwnMoneyReceiptTax } from "@/lib/xero-tax-rendering";
import { assertXeroWhereValue } from "@/lib/xero-where";

const WORKFLOW = "createOwnMoneyOverpayment";

/** A receipt as the app recognises it: both ids Xero gave it, and what it says. */
interface ReceiptRead {
  bankTransactionId: string;
  overpaymentId: string;
  contactId: string | null;
  type: string;
  status: string;
  cents: number | null;
  bankAccountCode: string | null;
  reference: string | null;
  currencyCode: string | null;
}

/** Left for finance: the operation ends PARTIAL with these words, and nothing more is written. */
export class OwnMoneyReceiptNeedsFinanceError extends Error {
  override readonly name = "OwnMoneyReceiptNeedsFinanceError";
}

/** The claim this run holds was lost before the stamp; the stamp wrote nothing. */
class OwnMoneyReceiptClaimLostError extends Error {
  override readonly name = "OwnMoneyReceiptClaimLostError";
}

/** The receipt checks' view of a bank transaction read through the shared reader (`xero-bank-transactions.ts`). */
function receiptRead(record: XeroBankTransactionRecord): ReceiptRead {
  return {
    bankTransactionId: record.bankTransactionId,
    overpaymentId: record.overpaymentId ?? "",
    contactId: record.contactId,
    type: record.type,
    status: record.status,
    cents: record.totalCents,
    bankAccountCode: record.bankAccountCode,
    reference: record.reference,
    currencyCode: record.currencyCode,
  };
}

/** Bank transaction statuses Xero gives a receipt that has been taken back out of the books. */
const RECEIPT_REMOVED_STATUSES: readonly string[] = ["DELETED", "VOIDED"];

/** Why a receipt Xero holds is not exactly this one, or null when it is. */
export function receiptMismatch(
  read: ReceiptRead,
  expected: { contactId: string; cents: number; bankAccountCode: string; reference: string; currencyCode: string },
): string | null {
  if (RECEIPT_REMOVED_STATUSES.includes(read.status)) return "it has been removed in Xero";
  if (read.type !== String(BankTransaction.TypeEnum.RECEIVEOVERPAYMENT)) return "it is not a receive overpayment";
  if (!read.overpaymentId) return "Xero gave no overpayment for it";
  if (read.contactId !== expected.contactId) return "it is on another Xero contact";
  if (read.cents !== expected.cents) return "its amount differs";
  if (read.bankAccountCode !== expected.bankAccountCode) return "it is in another bank account";
  if (read.reference !== expected.reference) return "its reference differs";
  if (read.currencyCode !== expected.currencyCode) return "its currency differs from the club's";
  return null;
}

/**
 * Every bank transaction Xero lists under the receipt's reference, with none
 * left out, so a removed or differing one is seen and left for finance. A
 * reference that cannot be searched for exactly throws before Xero is asked
 * (`xero-where.ts`): the lookup fails, and is never read as "none found".
 */
export async function findReceiptsInXero(reference: string): Promise<ReceiptRead[]> {
  try {
    const listed = await findXeroBankTransactionsByReference(reference, { workflow: WORKFLOW, context: `find receipt (${reference})` });
    return listed.map(receiptRead);
  } catch (error) {
    if (error instanceof XeroBankTransactionReadError) {
      throw new Error(error.problem === "missing-list"
        ? "Xero answered the receipt search without a list, so nothing was created."
        : "Xero returned an unidentified receipt; nothing was created.", { cause: error });
    }
    throw error;
  }
}

/** The receipt Xero holds under this id, or null when Xero holds none. */
async function readReceiptInXero(id: string): Promise<ReceiptRead | null> {
  try {
    const record = await readXeroBankTransactionById(id, { workflow: WORKFLOW, context: `check receipt (${id})` });
    return record ? receiptRead(record) : null;
  } catch (error) {
    if (error instanceof XeroBankTransactionReadError) {
      throw new Error(error.problem === "missing-list"
        ? "Xero did not return a receipt list; nothing was created."
        : "Xero did not identify the requested receipt; nothing was created.", { cause: error });
    }
    throw error;
  }
}

export async function assertNoLiveOwnMoneyReceipts(payload: OwnMoneyOverpaymentPayload, throughGeneration = payload.receiptGeneration ?? 1): Promise<void> {
  const links = await prisma.xeroObjectLink.findMany({
    where: { localModel: "MemberCredit", localId: payload.memberCreditId, role: OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE },
    select: { xeroObjectId: true, metadata: true },
  });
  const priorLinks = links.filter((link) => Number(asRecord(link.metadata)?.receiptGeneration ?? 1) <= throughGeneration);
  for (const id of new Set(priorLinks.map((link) => link.xeroObjectId))) {
    const receipt = await readReceiptInXero(id);
    if (receipt && !RECEIPT_REMOVED_STATUSES.includes(receipt.status)) {
      throw new OwnMoneyReceiptNeedsFinanceError(`Xero still holds the recorded receipt ${id}, even if its reference was edited. Remove or correct it in Xero before recording the receipt again or withdrawing the credit.`);
    }
  }
  for (let generation = 1; generation <= throughGeneration; generation += 1) {
    const reference = ownMoneyOverpaymentReference(payload.memberCreditId, generation);
    const found = await findReceiptsInXero(reference);
    if (found.some((receipt) => !RECEIPT_REMOVED_STATUSES.includes(receipt.status))) {
      throw new OwnMoneyReceiptNeedsFinanceError(`Xero still holds a live receipt with the reference "${reference}". Remove or correct it in Xero before recording the receipt again or withdrawing the credit.`);
    }
  }
}

async function createReceiptInXero(
  payload: OwnMoneyOverpaymentPayload,
  contactId: string,
  reference: string,
  description: string,
  idempotencyKey: string,
): Promise<ReceiptRead> {
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  const bankTransaction: BankTransaction = {
    type: BankTransaction.TypeEnum.RECEIVEOVERPAYMENT,
    contact: { contactID: contactId },
    bankAccount: { code: payload.bankAccountCode },
    date: payload.receivedOn,
    reference,
    ...xeroOwnMoneyReceiptTax(),
    lineItems: [{ description, quantity: 1, unitAmount: payload.amountCents / 100 }],
    status: BankTransaction.StatusEnum.AUTHORISED,
  };
  const response = await callXeroApi(
    () => xero.accountingApi.createBankTransactions(tenantId, { bankTransactions: [bankTransaction] }, undefined, undefined, idempotencyKey),
    { operation: "createBankTransactions", resourceType: "BANK_TRANSACTION", workflow: WORKFLOW, context: `createBankTransactions(own-money receipt ${payload.memberCreditId})` },
  );
  const created = readXeroBankTransaction(response.body.bankTransactions?.[0]);
  if (!created) throw new Error("Xero did not return the receipt for this credit.");
  return receiptRead(created);
}

/** What this operation already recorded of its receipt, from the lot's two links. */
async function recordedReceipt(memberCreditId: string, generation: number) {
  const links = await prisma.xeroObjectLink.findMany({
    where: { localModel: "MemberCredit", localId: memberCreditId, role: { in: [OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE] } },
    select: { role: true, xeroObjectId: true, active: true, metadata: true },
  });
  const current = links.filter((link) => (asRecord(link.metadata)?.receiptGeneration ?? 1) === generation);
  const bank = current.find((link) => link.active && link.role === OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE);
  const overpayment = current.find((link) => link.active && link.role === OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE);
  return { recorded: current.length > 0, bankId: bank?.xeroObjectId, overpaymentId: overpayment?.xeroObjectId };
}

async function recordReceiptLinks(memberCreditId: string, receipt: { bankTransactionId: string; overpaymentId: string }, receiptGeneration: number): Promise<void> {
  await upsertXeroObjectLink({
    localModel: "MemberCredit", localId: memberCreditId, xeroObjectType: "BANK_TRANSACTION",
    xeroObjectId: receipt.bankTransactionId, role: OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE,
    metadata: { receiptGeneration },
  });
  await upsertXeroObjectLink({
    localModel: "MemberCredit", localId: memberCreditId, xeroObjectType: "OVERPAYMENT",
    xeroObjectId: receipt.overpaymentId, role: OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE,
    metadata: { receiptGeneration },
  });
}

/**
 * The overpayment's snapshot row, carrying this lot and its bank transaction.
 * A refresh may have written the row first, without them: they are added only
 * where unset. A row naming another lot or bank transaction is for finance.
 */
async function receiptDocumentRow(
  payload: OwnMoneyOverpaymentPayload,
  receipt: { bankTransactionId: string; overpaymentId: string },
  contactId: string,
  currencyCode: string,
): Promise<string> {
  const identity = { appReceiptMemberCreditId: payload.memberCreditId, xeroBankTransactionId: receipt.bankTransactionId };
  let row = await prisma.xeroCashCredit.findUnique({ where: { xeroDocumentId: receipt.overpaymentId } });
  if (!row) {
    try {
      row = await prisma.xeroCashCredit.create({
        data: {
          ...identity,
          kind: "OVERPAYMENT",
          xeroDocumentId: receipt.overpaymentId,
          xeroContactId: contactId,
          currencyCode,
          documentDate: new Date(`${payload.receivedOn}T00:00:00.000Z`),
          totalCents: payload.amountCents,
          remainingCents: payload.amountCents,
          syncedAt: new Date(),
        },
      });
    } catch (error) {
      if (!isPrismaUniqueConstraintError(error)) throw error;
      row = await prisma.xeroCashCredit.findUnique({ where: { xeroDocumentId: receipt.overpaymentId } });
    }
  }
  if (!row) throw new Error("The receipt's overpayment could not be recorded; it will be tried again.");
  if (row.appReceiptMemberCreditId === null && row.xeroBankTransactionId === null) {
    await prisma.xeroCashCredit.updateMany({
      where: { id: row.id, appReceiptMemberCreditId: null, xeroBankTransactionId: null, kind: "OVERPAYMENT", xeroContactId: contactId },
      data: identity,
    });
    row = await prisma.xeroCashCredit.findUniqueOrThrow({ where: { id: row.id } });
  }
  if (row.xeroContactId !== contactId) {
    throw new OwnMoneyReceiptNeedsFinanceError(
      `Xero overpayment ${receipt.overpaymentId} is on another Xero contact than the member who holds this credit now (after a merge or a contact change), so the app did not link it: a posted receipt is never moved. Finance needs to resolve the contact in Xero, then retry.`,
    );
  }
  if (row.appReceiptMemberCreditId !== payload.memberCreditId || row.xeroBankTransactionId !== receipt.bankTransactionId) {
    throw new OwnMoneyReceiptNeedsFinanceError(
      `Xero overpayment ${receipt.overpaymentId} is already recorded in the app for something else, so this credit was not linked to it. Finance needs to check the receipt in Xero.`,
    );
  }
  return row.id;
}

/** Stamp the lot and complete the operation, together, under the owner's key and then the document's. */
async function stampReceipt(
  claim: XeroOperationClaim,
  payload: OwnMoneyOverpaymentPayload,
  documentRowId: string,
  receipt: { bankTransactionId: string; overpaymentId: string },
  ownerAtRead: string,
): Promise<void> {
  const completed = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const held = await tx.xeroSyncOperation.count({ where: { id: claim.id, ...ownRunningClaim(claim) } });
    if (held === 0) throw new OwnMoneyReceiptClaimLostError("Another run holds this receipt operation now; this run stamped nothing.");
    await lockMemberCreditLedger(ownerAtRead, tx);
    await lockXeroCashCreditDocument(tx, documentRowId);
    const lot = await tx.memberCredit.findUnique({ where: { id: payload.memberCreditId }, select: { memberId: true, xeroCashCreditId: true } });
    if (!lot || lot.memberId !== ownerAtRead) {
      // A merge moved the lot between the read and the lock: the next attempt takes the new owner's key.
      throw new Error("This credit moved to another member while its receipt was being recorded. An officer must press Retry so the receipt is checked under its current owner.");
    }
    const others = await tx.memberCredit.count({
      where: { xeroCashCreditId: documentRowId, amountCents: { gt: 0 }, id: { not: payload.memberCreditId } },
    });
    if (others > 0) {
      throw new OwnMoneyReceiptNeedsFinanceError(
        `Xero overpayment ${receipt.overpaymentId} was already converted to credit in the app, so this credit was not linked to it. The member can use the credit, but a booking's Xero invoice stays short by that amount until finance resolves the failed receipt. Finance must check that the member does not hold the same money twice.`,
      );
    }
    if (lot.xeroCashCreditId === null) {
      if (await tx.xeroSyncOperation.count({ where: { id: claim.id, ...ownRunningClaim(claim) } }) === 0) {
        throw new OwnMoneyReceiptClaimLostError("The receipt claim changed while waiting for the ledger lock; nothing was stamped.");
      }
      await tx.memberCredit.updateMany({ where: { id: payload.memberCreditId, xeroCashCreditId: null }, data: { xeroCashCreditId: documentRowId } });
    } else if (lot.xeroCashCreditId !== documentRowId) {
      throw new OwnMoneyReceiptNeedsFinanceError("This credit is already backed by another Xero document; finance needs to check it.");
    }
    return completeXeroSyncOperation(claim, {
      xeroObjectType: "BANK_TRANSACTION",
      xeroObjectId: receipt.bankTransactionId,
      responsePayload: { bankTransactionId: receipt.bankTransactionId, overpaymentId: receipt.overpaymentId },
    }, { store: tx }).then(result => {
      if (result?.status !== "SUCCEEDED") throw new OwnMoneyReceiptClaimLostError("Another run completed this receipt operation; this run stamped nothing.");
      return result;
    });
  });
  await completed?.deferredPostCommit?.();
}

/** End the operation PARTIAL for finance, keeping the lot waiting. */
async function leaveForFinance(claim: XeroOperationClaim, message: string): Promise<void> {
  await completeXeroSyncOperation(claim, { status: "PARTIAL", lastErrorMessage: message, responsePayload: { needsFinance: message } });
}

export async function createOwnMoneyOverpayment(input: {
  syncOperation: XeroOperationClaim;
  payload: OwnMoneyOverpaymentPayload;
}): Promise<void> {
  const { syncOperation: claim } = input;
  const payload = buildOwnMoneyOverpaymentPayload(input.payload);
  try {
    const lot = await prisma.memberCredit.findUnique({
      where: { id: payload.memberCreditId },
      select: {
        memberId: true, type: true, amountCents: true, description: true, xeroCashCreditId: true, outsideSpendConvergedAt: true,
        approvalRequest: { select: { ownMoneyReceiptAccount: true } },
        xeroCashCredit: { select: { id: true, appReceiptMemberCreditId: true, xeroDocumentId: true, xeroBankTransactionId: true } },
      },
    });
    if (!lot || lot.outsideSpendConvergedAt || lot.type !== CreditType.ADMIN_ADJUSTMENT || lot.amountCents !== payload.amountCents || lot.approvalRequest?.ownMoneyReceiptAccount !== payload.receiptAccount) {
      throw new Error("This receipt does not match an approved credit of the member's own money for that amount and account.");
    }
    // 1. Stamped already: a replay after the stamp committed.
    if (lot.xeroCashCredit) {
      if (lot.xeroCashCredit.appReceiptMemberCreditId !== payload.memberCreditId || !lot.xeroCashCredit.xeroBankTransactionId) {
        await leaveForFinance(claim, "This credit is already backed by another Xero document; finance needs to check it.");
        return;
      }
      await completeXeroSyncOperation(claim, {
        xeroObjectType: "BANK_TRANSACTION",
        xeroObjectId: lot.xeroCashCredit.xeroBankTransactionId,
        responsePayload: { bankTransactionId: lot.xeroCashCredit.xeroBankTransactionId, overpaymentId: lot.xeroCashCredit.xeroDocumentId },
      });
      return;
    }

    const generation = payload.receiptGeneration ?? 1;
    const reference = ownMoneyOverpaymentReference(payload.memberCreditId, generation);
    // Refused before the contact step or any link change: a reference Xero cannot be searched for exactly fails
    // the operation with nothing found, created or deactivated (`xero-where.ts`). Every generation is checked, as
    // the earlier ones are searched too: a lot id ending in a space passes inside " v2" but not as generation 1.
    for (let earlier = 1; earlier < generation; earlier += 1) {
      assertXeroWhereValue("Reference", ownMoneyOverpaymentReference(payload.memberCreditId, earlier));
    }
    assertXeroWhereValue("Reference", reference);

    const operation = await prisma.xeroSyncOperation.findUnique({ where: { id: claim.id }, select: { idempotencyKey: true, createdByMemberId: true } });
    if (!operation?.idempotencyKey) throw new Error("This receipt operation has no idempotency key.");
    // The contact of the member who holds the lot now: a merge before anything is posted moves the receipt with
    // the credit, so it can be spent on that member's invoices. A receipt already posted is never moved (below).
    const contactId = await findOrCreateXeroContact(lot.memberId, { createdByMemberId: operation.createdByMemberId ?? undefined });
    const clubCurrency = (await getClubFormat()).currencyCode;
    const expected = { contactId, cents: payload.amountCents, bankAccountCode: payload.bankAccountCode, reference, currencyCode: clubCurrency };
    if (!(await holdsXeroOperationClaim(claim))) return;
    if (generation > 1) await assertNoLiveOwnMoneyReceipts(payload, generation - 1);

    // 2. A receipt this operation already recorded; 3. else search before any write.
    const saved = await recordedReceipt(payload.memberCreditId, generation);
    let receipt: { bankTransactionId: string; overpaymentId: string } | null = null;
    // Links recorded without the snapshot row say nothing of the receipt's contact: a merge since then must not
    // put it on the new holder's, so Xero is read again before the row is written.
    let currencyCode: string | null = null;
    if (saved.bankId) {
      const read = await readReceiptInXero(saved.bankId);
      if (read && !RECEIPT_REMOVED_STATUSES.includes(read.status)) {
        const mismatch = receiptMismatch(read, expected);
        if (mismatch || (saved.overpaymentId && read.overpaymentId !== saved.overpaymentId)) {
          await leaveForFinance(claim, `The recorded receipt changed in Xero: ${mismatch ?? "its overpayment differs"}. Correct it in Xero and Retry, or remove it and choose Record the receipt again.`);
          return;
        }
        currencyCode = read.currencyCode;
        receipt = { bankTransactionId: read.bankTransactionId, overpaymentId: read.overpaymentId };
        if (!saved.overpaymentId) await recordReceiptLinks(payload.memberCreditId, receipt, generation);
      } else {
        await prisma.xeroObjectLink.updateMany({
          where: { localModel: "MemberCredit", localId: payload.memberCreditId, active: true, role: { in: [OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE] } },
          data: { active: false },
        });
        receipt = null;
      }
    }
    if (!receipt) {
      const found = await findReceiptsInXero(reference);
      // A receipt finance removed in Xero is not this credit's; the live ones are what can be adopted.
      const live = found.filter((candidate) => !RECEIPT_REMOVED_STATUSES.includes(candidate.status));
      if (live.length > 1) {
        await leaveForFinance(claim, `Xero holds ${live.length} receipts with the reference "${reference}", so the app cannot tell which is this credit's. Finance needs to remove the extra one in Xero, then retry.`);
        return;
      }
      if (live.length === 0 && found.length > 0) {
        await leaveForFinance(
          claim,
          `The receipt with the reference "${reference}" was removed in Xero. If the money arrived, choose Record the receipt again. If it never arrived, choose Withdraw this credit; a credit already spent must first be restored by cancelling or correcting the booking.`,
        );
        return;
      }
      // The links prove a receipt was made: one Xero cannot find by its reference is never made again.
      if (found.length === 0 && saved.recorded) {
        await leaveForFinance(claim, `Xero cannot find the recorded receipt with the reference "${reference}". Check Xero, then choose Record the receipt again if the money arrived, or Withdraw this credit if it did not.`);
        return;
      }
      // 4. Nothing found: create it, under the operation's key.
      if (!(await holdsXeroOperationClaim(claim))) return;
      const read = live[0] ?? await createReceiptInXero(payload, contactId, reference, `Member's own money held as account credit: ${lot.description}`, operation.idempotencyKey);
      const mismatch = receiptMismatch(read, expected);
      if (mismatch) {
        await leaveForFinance(claim, `A receipt with the reference "${reference}" is in Xero, but ${mismatch}, so the app did not link it or create another. Finance needs to check it in Xero.`);
        return;
      }
      receipt = { bankTransactionId: read.bankTransactionId, overpaymentId: read.overpaymentId };
      currencyCode = read.currencyCode;
      await recordReceiptLinks(payload.memberCreditId, receipt, generation);
    }
    currencyCode ??= (await getClubFormat()).currencyCode;
    const documentRowId = await receiptDocumentRow(payload, receipt, contactId, currencyCode);
    await stampReceipt(claim, payload, documentRowId, receipt, lot.memberId);
  } catch (error) {
    if (error instanceof OwnMoneyReceiptClaimLostError) return;
    if (error instanceof OwnMoneyReceiptNeedsFinanceError) {
      await leaveForFinance(claim, error.message);
      return;
    }
    await failXeroSyncOperation(claim, error);
    throw error;
  }
}
