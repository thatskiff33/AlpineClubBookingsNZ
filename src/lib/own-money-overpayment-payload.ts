/**
 * #5527 (owner decisions F1 and F2): the outbox payload for the Xero receive
 * overpayment the app creates when a credit of a member's own money is
 * approved. A leaf, so the payload registry and the retry can recognise the
 * queue type without taking the worker (`xero-own-money-overpayment.ts`), as
 * `admin-grant-credit-note-payload.ts` is.
 *
 * Everything the worker sends is frozen here at approval: the lot, its cents,
 * the account the officer chose, that account's code and the club date the
 * money was approved on. A retry sends the same request under the same key
 * (built at approval, `own-money-receipt.ts`) and the same reference
 * ({@link ownMoneyOverpaymentReference}), so a mapping changed later never
 * moves a receipt to another account.
 */
import type { OwnMoneyReceiptAccount } from "@prisma/client";
import { isOwnMoneyReceiptAccount } from "@/lib/admin-credit-grant-account";
import { isDateOnlyString } from "@/lib/date-only";
import { asRecord, readNumber, readString } from "@/lib/xero-json";

export const XERO_OUTBOX_OWN_MONEY_OVERPAYMENT_TYPE = "OWN_MONEY_OVERPAYMENT" as const;

/** `XeroObjectLink.role` of the bank transaction, and of the overpayment it made, on the lot. */
export const OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE = "OWN_MONEY_RECEIPT_BANK_TRANSACTION";
export const OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE = "OWN_MONEY_RECEIPT_OVERPAYMENT";

export interface OwnMoneyOverpaymentPayload {
  queueType: typeof XERO_OUTBOX_OWN_MONEY_OVERPAYMENT_TYPE;
  memberCreditId: string;
  amountCents: number;
  receiptAccount: OwnMoneyReceiptAccount;
  /** The bank account's Xero code when the credit was approved. */
  bankAccountCode: string;
  /** The club's date the credit was approved, `YYYY-MM-DD`: the receipt's date in Xero. */
  receivedOn: string;
  /**
   * The member's linked Xero contact at approval, or null when none was linked
   * yet: the record of who the money came from. The worker records the receipt
   * on the contact of whoever holds the lot when it is posted, so a merge before
   * then moves it with the credit.
   */
  approvedContactId: string | null;
  receiptGeneration?: number;
}

/** The one builder of the queued request (`INV-SSOT`): approval stores it, the outbox and a retry read it back. */
export function buildOwnMoneyOverpaymentPayload(
  receipt: Omit<OwnMoneyOverpaymentPayload, "queueType">,
): OwnMoneyOverpaymentPayload {
  return {
    queueType: XERO_OUTBOX_OWN_MONEY_OVERPAYMENT_TYPE,
    memberCreditId: receipt.memberCreditId,
    amountCents: receipt.amountCents,
    receiptAccount: receipt.receiptAccount,
    bankAccountCode: receipt.bankAccountCode,
    receivedOn: receipt.receivedOn,
    approvedContactId: receipt.approvedContactId,
    ...(receipt.receiptGeneration === undefined ? {} : { receiptGeneration: receipt.receiptGeneration }),
  };
}

export function readOwnMoneyOverpaymentPayload(value: unknown): OwnMoneyOverpaymentPayload | null {
  const payload = asRecord(value);
  if (!payload || payload.queueType !== XERO_OUTBOX_OWN_MONEY_OVERPAYMENT_TYPE) return null;
  const memberCreditId = readString(payload.memberCreditId);
  const amountCents = readNumber(payload.amountCents);
  const bankAccountCode = readString(payload.bankAccountCode);
  const receivedOn = readString(payload.receivedOn);
  const approvedContactId = readString(payload.approvedContactId);
  const receiptGeneration = payload.receiptGeneration;
  if (receiptGeneration !== undefined && (typeof receiptGeneration !== "number" || !Number.isSafeInteger(receiptGeneration) || receiptGeneration < 1)) return null;
  if (!memberCreditId || amountCents === null || !Number.isSafeInteger(amountCents) || amountCents <= 0) return null;
  if (!isOwnMoneyReceiptAccount(payload.receiptAccount) || !bankAccountCode) return null;
  if (!receivedOn || !isDateOnlyString(receivedOn)) return null;
  return buildOwnMoneyOverpaymentPayload({
    memberCreditId,
    amountCents,
    receiptAccount: payload.receiptAccount,
    bankAccountCode,
    receivedOn,
    approvedContactId,
    ...(receiptGeneration === undefined ? {} : { receiptGeneration }),
  });
}

/**
 * The receipt's reference in Xero: the lot's whole id, so a search after a
 * lost reply finds this receipt and no other, and the treasurer can see on the
 * bank line which app credit it is.
 */
export function ownMoneyOverpaymentReference(memberCreditId: string, generation = 1): string {
  return `App credit ${memberCreditId}${generation === 1 ? "" : ` v${generation}`}`;
}

/**
 * A failed or partial receipt goes back to the outbox as queued. The worker
 * looks for the receipt in Xero before it writes, so a retry never makes a
 * second one.
 */
export function ownMoneyOverpaymentRetryLabel(op: { queueType?: string | null }): string | null {
  return op.queueType === XERO_OUTBOX_OWN_MONEY_OVERPAYMENT_TYPE ? "member's own money receipt" : null;
}
