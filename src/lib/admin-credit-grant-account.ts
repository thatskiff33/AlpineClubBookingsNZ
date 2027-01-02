/**
 * The two accounts a manual credit grant can post to (#4431).
 *
 * Safe to import from the client: labels, the wire values, and the mapping
 * key. It does not import the mint-account module, which pulls in the Xero
 * client. The two mapping strings are two of the `MintSliceMappingKey`
 * values (the third, `openingCredits`, is never a grant's); this file is the
 * one place a screen or a request reads them.
 */

import type { OwnMoneyReceiptAccount, XeroCashCreditKind } from "@prisma/client";

export type { OwnMoneyReceiptAccount };

export const ADMIN_CREDIT_GRANT_ACCOUNTS = ["MEMBER_OWN_MONEY", "GOODWILL"] as const;

export type AdminCreditGrantAccount = (typeof ADMIN_CREDIT_GRANT_ACCOUNTS)[number];

export const ADMIN_CREDIT_GRANT_ACCOUNT_LABEL: Record<AdminCreditGrantAccount, string> = {
  MEMBER_OWN_MONEY: "Member's own money (overpayment, double charge)",
  GOODWILL: "Goodwill",
};

/**
 * #5527 (owner decision F1): where a member's own money arrived, which the
 * officer asking for its credit chooses. The app records it in Xero as a
 * receive overpayment into that account, so no credit note is raised. Money
 * that arrived by card was paid into the club's Stripe account.
 */
export const OWN_MONEY_RECEIPT_ACCOUNTS = ["MEMBER_RECEIPTS_BANK", "STRIPE_BANK"] as const satisfies readonly OwnMoneyReceiptAccount[];

export function isOwnMoneyReceiptAccount(value: unknown): value is OwnMoneyReceiptAccount {
  return typeof value === "string" && OWN_MONEY_RECEIPT_ACCOUNTS.some((account) => account === value);
}

export const OWN_MONEY_RECEIPT_ACCOUNT_LABEL: Record<OwnMoneyReceiptAccount, string> = {
  MEMBER_RECEIPTS_BANK: "Bank account (internet banking or deposit)",
  STRIPE_BANK: "Stripe account (card payment)",
};

/** The mapping each receipt account reads its Xero code from (`INV-CONFIG-001`): no default for the bank. */
export const OWN_MONEY_RECEIPT_MAPPING_KEY = {
  MEMBER_RECEIPTS_BANK: "memberOwnMoneyReceiptAccount",
  STRIPE_BANK: "stripeBankAccount",
} as const satisfies Record<OwnMoneyReceiptAccount, string>;

/** Asked of a "Member's own money" grant that does not say where the money arrived. */
export const OWN_MONEY_RECEIPT_ACCOUNT_REQUIRED_MESSAGE =
  "Choose where the member's money arrived: the bank account or the Stripe account.";

export const OWN_MONEY_RECEIPT_MAPPING_READ_FAILED_MESSAGE =
  "The Xero account mappings could not be read, so this credit was not recorded. Nothing was changed; try again.";

export type OwnMoneyReceiptAccountCodes = Partial<Record<OwnMoneyReceiptAccount, string | null>>;

export interface OwnMoneyExistingDocument {
  id: string;
  xeroDocumentId: string;
  kind: XeroCashCreditKind;
  documentDate: string | null;
  totalCents: number;
  remainingCents: number;
  convertedCents: number;
  currencyCode: string;
}

export interface OwnMoneyDocumentNotice {
  documents: OwnMoneyExistingDocument[];
  snapshot: string;
}

export interface OwnMoneyGrantConfirmation {
  confirmed: boolean;
  snapshot: string;
}

/**
 * The Xero document rows (`XeroCashCredit.id`) an approver confirmed a grant was
 * different money from, read from the stored confirmation; none for a grant
 * stored without one, or one this reader cannot read.
 */
export function ownMoneyConfirmedDocumentIds(stored: unknown): string[] {
  return readOwnMoneyGrantConfirmationRecord(stored)?.documents.map((document) => document.id) ?? [];
}

/** A decided grant's stored confirmation, as the approvals list shows it. */
interface OwnMoneyGrantConfirmationRecord {
  confirmedAt: string;
  documents: OwnMoneyExistingDocument[];
}

/** The one reader of `AdminCreditAdjustmentRequest.ownMoneyGrantConfirmation`: null when absent or unreadable. */
export function readOwnMoneyGrantConfirmationRecord(stored: unknown): OwnMoneyGrantConfirmationRecord | null {
  if (!stored || typeof stored !== "object" || !("documents" in stored) || !Array.isArray(stored.documents)) return null;
  const confirmedAt = "confirmedAt" in stored && typeof stored.confirmedAt === "string" ? stored.confirmedAt : "";
  const documents = (stored.documents as unknown[]).flatMap((document) =>
    document && typeof document === "object" && "id" in document && typeof document.id === "string" ? [document as OwnMoneyExistingDocument] : []);
  return { confirmedAt, documents };
}

export function ownMoneyConfirmationForNotice(notice: OwnMoneyDocumentNotice, confirmation?: OwnMoneyGrantConfirmation): OwnMoneyGrantConfirmation {
  return confirmation?.snapshot === notice.snapshot ? confirmation : { confirmed: false, snapshot: notice.snapshot };
}

/** #5527: the audit action of each receipt repair; the approvals list reads a withdrawal back by it. */
export const OWN_MONEY_RECEIPT_AUDIT_ACTION = {
  "record-again": "member.credit.receipt.record_again",
  withdraw: "member.credit.receipt.withdraw",
} as const;

/** #5527: what the member's credit history shows for a withdrawn own-money credit; the officer's reason stays in the audit row. */
export const OWN_MONEY_CREDIT_WITHDRAWN_DESCRIPTION = "Own-money credit withdrawn: the money did not arrive.";

export const OWN_MONEY_GRANT_CONFIRMATION_LABEL =
  "I confirm this grant is for different money from the Xero overpayments and prepayments shown here.";

export const OWN_MONEY_GRANT_CONFIRMATION_REQUIRED_MESSAGE =
  "This member already has open or converted money in Xero. Check the documents shown and confirm this grant is for different money before approving.";

export const OWN_MONEY_GRANT_DOCUMENTS_CHANGED_MESSAGE =
  "This member's Xero documents or converted credit changed while you were reviewing. Reload, check the documents and confirm again. Nothing was changed.";

export const OWN_MONEY_RECEIPT_REQUEST_CHANGED_MESSAGE =
  "This request changed while it was being approved. Nothing was changed; try again.";

/** The chosen account has no Xero code mapped, so there is nowhere to record the receipt. */
export function ownMoneyReceiptAccountUnmappedMessage(account: OwnMoneyReceiptAccount): string {
  return account === "MEMBER_RECEIPTS_BANK"
    ? 'No Xero bank account is set for "Member Money Received at Bank", so this credit cannot be recorded. Set it under Xero account mappings, or choose the Stripe account if the money arrived by card.'
    : 'No Xero bank account is set for "Stripe Bank Account", so this credit cannot be recorded. Set it under Xero account mappings.';
}

/**
 * A "Member's own money" request stored before #5527, naming the credit-note
 * account and no receipt account. Approving it would raise a credit note the
 * owner has replaced with a receipt, and guessing the account would record the
 * money where it may not have arrived.
 */
export const LEGACY_OWN_MONEY_GRANT_MESSAGE =
  "This request was made before officers chose where the member's money arrived; reject it and ask for a new one, choosing the bank or Stripe account.";

/** Where a credit of a member's own money stands in Xero (`ownMoneyReceiptStatuses`). */
export type OwnMoneyReceiptStatus = "WAITING" | "NEEDS_FINANCE" | "RECORDED";

/** The officer's words for each: what the member can do with the credit, and who acts. */
export const OWN_MONEY_RECEIPT_STATUS_LABEL: Record<OwnMoneyReceiptStatus, string> = {
  WAITING: "The member can use this credit now. Xero applies it to the booking once the receipt is recorded.",
  NEEDS_FINANCE: "The member can use this credit now, but the booking invoice in Xero stays short by that amount until finance acts on the receipt in Xero operations. Do not create a receipt by hand.",
  RECORDED: "Recorded in Xero as an overpayment: the treasurer matches the bank line to it",
};

/** What a credit-of-own-money lot shows while its Xero receipt is still being recorded. */
export const OWN_MONEY_RECEIPT_PENDING_MESSAGE =
  "This credit's Xero receipt is still being recorded. The member can use the credit now, but finance cannot deduct it until Xero has the receipt.";

/** The officer audit line names where the money arrived. Empty when the request has none. */
export function ownMoneyReceiptAuditClause(account: OwnMoneyReceiptAccount | null): string {
  return account ? ` Member's own money, received in: ${OWN_MONEY_RECEIPT_ACCOUNT_LABEL[account]}; recorded in Xero as an overpayment.` : "";
}

/** Shown when a positive request was stored before an account was chosen. */
export const GRANT_ACCOUNT_MISSING_MESSAGE =
  "This request was made before an account was chosen; reject it and ask for a new one.";

/**
 * An opening-credit reversal against credit that already has a Xero note, or is
 * waiting for the note queued at approval. Taking the balance down would leave
 * that note at its full amount. An officer's deduction corrects the note
 * instead (#5241).
 */
export const NOTED_CREDIT_DEDUCTION_MESSAGE =
  "This deduction cannot be approved while the member has credit that already has a Xero credit note, because the note would stay at its full amount; reject the request.";

export function isAdminCreditGrantAccount(value: unknown): value is AdminCreditGrantAccount {
  return value === "MEMBER_OWN_MONEY" || value === "GOODWILL";
}

export function adminCreditGrantAccountLabel(account: AdminCreditGrantAccount): string {
  return ADMIN_CREDIT_GRANT_ACCOUNT_LABEL[account];
}

/** The officer audit line names the account. Empty when the request has none. */
export function adminCreditGrantAuditClause(account: AdminCreditGrantAccount | null): string {
  return account ? ` Account: ${ADMIN_CREDIT_GRANT_ACCOUNT_LABEL[account]}.` : "";
}

/**
 * `MEMBER_OWN_MONEY` posts to `hutFeeRefunds`. `GOODWILL` posts to
 * `goodwillWriteOffs`, which still falls back to `hutFeeRefunds` while unset
 * (`INV-INT-021`). The worker copies this key; it does not read the description.
 * Since #5527 only a goodwill grant is approved onto a note: a new own-money
 * grant is a receipt, and `MEMBER_OWN_MONEY` stays here for notes queued
 * before then, which a retry still raises as they were queued.
 */
export function adminCreditGrantMappingKey(
  account: AdminCreditGrantAccount,
): "hutFeeRefunds" | "goodwillWriteOffs" {
  return account === "MEMBER_OWN_MONEY" ? "hutFeeRefunds" : "goodwillWriteOffs";
}

/**
 * #5204: a conversion of a Xero overpayment or prepayment names its document
 * instead of an account; its money is already in Xero, so no note is raised.
 */
export const XERO_CASH_CREDIT_SOURCE_LABEL: Record<XeroCashCreditKind, string> = {
  OVERPAYMENT: "From a Xero overpayment (no credit note)",
  PREPAYMENT: "From a Xero prepayment (no credit note)",
};

/** A request as the server (the document's id) or a screen (its kind) reads where its money comes from. */
export interface AdjustmentSourceFields {
  amountCents: number;
  grantAccount: AdminCreditGrantAccount | null;
  /** #5527: where a member's own money arrived. */
  ownMoneyReceiptAccount?: OwnMoneyReceiptAccount | null;
  xeroCashCreditId?: string | null;
  xeroCashCredit?: { kind: XeroCashCreditKind } | null;
  /** #5682: the grant's request a mark, or a deduction of the duplicate it left, names. */
  overlapGrantRequestId?: string | null;
}

/** When a grant became credit: its approval, or, while it waits, when it was asked for. Every screen that dates a grant reads it here (`INV-SSOT`). */
export const creditGrantedAt = <T>(grant: { reviewedAt: T | null; createdAt: T }): T => grant.reviewedAt ?? grant.createdAt;

/** #5682: what the approval screens show as the account of a mark that an overlap was sorted in Xero. */
export const OVERLAP_MARK_SOURCE_LABEL = "No credit is added: overlap sorted in Xero";

/** How money that left a Xero document by hand reached the member again, so it settles no duplicate: the words every screen and refusal use (`INV-SSOT`). */
export const REACHED_MEMBER_AGAIN_TEXT = "paid back to the member or used by hand in Xero for something they owe";

/**
 * #5682: when a mark is right, on every screen that asks for or approves one
 * (`INV-PAY-187`): it follows "Mark it" or "Approve". The app cannot see an
 * unnamed deduction's reason or who a Xero refund went to, so the officer says.
 * Other credit, because a deduction off the same overpayment leaves the page
 * asking only for what is still held twice, and a mark would leave it so.
 */
export const OVERLAP_MARK_WHEN_TEXT =
  `only if the member no longer has this money twice, counting anything ${REACHED_MEMBER_AGAIN_TEXT}: finance settled it in Xero in any other way, or an ordinary deduction already took the duplicate off the member's other credit. If they still have it twice, deduct the credit instead, even if the grant itself was spent.`;

/**
 * Whether a request is such a mark: it names a grant's request, for a positive
 * amount. It adds no credit, so its amount never carries a plus sign. The one
 * definition (`INV-SSOT`); {@link OVERLAP_MARK_WHERE} is the same test as a query.
 */
export function adjustmentIsOverlapMark(request: Pick<AdjustmentSourceFields, "amountCents" | "overlapGrantRequestId">): boolean {
  return Boolean(request.overlapGrantRequestId) && request.amountCents > 0;
}

/** {@link adjustmentIsOverlapMark} as a query filter. */
export const OVERLAP_MARK_WHERE = { overlapGrantRequestId: { not: null }, amountCents: { gt: 0 } } as const;

/**
 * ALP-1205: whether a request is a deduction that names the grant's request
 * and the Xero document it is for, which it takes only from credit converted
 * from that document. The one definition (`INV-SSOT`);
 * {@link NAMED_DEDUCTION_WHERE} is the same test as a query.
 */
export function adjustmentIsNamedDeduction(request: Pick<AdjustmentSourceFields, "amountCents" | "overlapGrantRequestId">): boolean {
  return Boolean(request.overlapGrantRequestId) && request.amountCents < 0;
}

/** {@link adjustmentIsNamedDeduction} as a query filter. */
export const NAMED_DEDUCTION_WHERE = { overlapGrantRequestId: { not: null }, amountCents: { lt: 0 } } as const;

/** The grant's request and the document a request names, a mark or a deduction. */
export interface OverlapNames {
  grantRequestId: string;
  xeroCashCreditId: string;
}

/** A stored request as {@link overlapMarkOf} and {@link namedDeductionOf} read its two names. */
interface StoredOverlapNames {
  amountCents: number;
  overlapGrantRequestId?: string | null;
  overlapXeroCashCreditId?: string | null;
}

const storedNames = ({ overlapGrantRequestId, overlapXeroCashCreditId }: StoredOverlapNames): OverlapNames | null =>
  overlapGrantRequestId && overlapXeroCashCreditId ? { grantRequestId: overlapGrantRequestId, xeroCashCreditId: overlapXeroCashCreditId } : null;

/** What a stored request that is a mark names, or null when it is any other kind of request. */
export const overlapMarkOf = (request: StoredOverlapNames): OverlapNames | null => adjustmentIsOverlapMark(request) ? storedNames(request) : null;

/** What a stored request that is a named deduction names, or null when it is any other kind of request. */
export const namedDeductionOf = (request: StoredOverlapNames): OverlapNames | null => adjustmentIsNamedDeduction(request) ? storedNames(request) : null;

/** What the approval screens show as the account of such a deduction. */
export const NAMED_DEDUCTION_SOURCE_LABEL = "Deducts a duplicate, only from the Xero overpayment or prepayment it names";

/**
 * A positive request stored with neither an account nor a document, and no
 * mark that an overlap was sorted in Xero: it cannot be approved. The approval refuses it and the screens withhold Approve on it.
 */
function adjustmentAwaitsAccount(request: AdjustmentSourceFields): boolean {
  return request.amountCents > 0 && !request.grantAccount && !request.xeroCashCreditId && !request.xeroCashCredit && !request.ownMoneyReceiptAccount && !adjustmentIsOverlapMark(request);
}

/** #5527: a "Member's own money" request from before receipts, which cannot be approved now. */
function adjustmentIsLegacyOwnMoneyGrant(request: AdjustmentSourceFields): boolean {
  return request.amountCents > 0 && request.grantAccount === "MEMBER_OWN_MONEY";
}

/**
 * What funds an approved grant, as the member-money ledger posts it (design R11): the one rule, for the approval and
 * for the old grants the ledger's history takes in (#4521, `INV-SSOT`). The approval refuses the last two
 * (`adjustmentApprovalBlock`), so only history meets them: a grant approved before officers chose an account, and
 * one of the member's own money from before the app asked where it arrived.
 */
export type ApprovedGrantFunding =
  | { classification: "conversion" }
  | { classification: "own-money"; receiptAccount: OwnMoneyReceiptAccount }
  | { classification: "officer" }
  | { classification: "no-account-chosen" }
  | { classification: "own-money-account-unknown" };

export function approvedGrantFunding(request: AdjustmentSourceFields): ApprovedGrantFunding {
  if (request.xeroCashCreditId) return { classification: "conversion" };
  if (request.ownMoneyReceiptAccount) return { classification: "own-money", receiptAccount: request.ownMoneyReceiptAccount };
  if (adjustmentIsLegacyOwnMoneyGrant(request)) return { classification: "own-money-account-unknown" };
  return { classification: request.grantAccount ? "officer" : "no-account-chosen" };
}

/** Why a request cannot be approved, or null when it can: the approval refuses it and the screens withhold Approve on it. */
export function adjustmentApprovalBlock(request: AdjustmentSourceFields): string | null {
  if (adjustmentAwaitsAccount(request)) return GRANT_ACCOUNT_MISSING_MESSAGE;
  if (adjustmentIsLegacyOwnMoneyGrant(request)) return LEGACY_OWN_MONEY_GRANT_MESSAGE;
  return null;
}

/** What the approval screens show as a request's account: the account, the document, or why it cannot be approved. */
export function adjustmentSourceLabel(request: AdjustmentSourceFields): string | null {
  if (adjustmentIsNamedDeduction(request)) return NAMED_DEDUCTION_SOURCE_LABEL;
  if (request.amountCents <= 0) return null;
  if (adjustmentIsOverlapMark(request)) return OVERLAP_MARK_SOURCE_LABEL;
  if (request.xeroCashCredit) return XERO_CASH_CREDIT_SOURCE_LABEL[request.xeroCashCredit.kind];
  if (request.ownMoneyReceiptAccount) {
    return `${ADMIN_CREDIT_GRANT_ACCOUNT_LABEL.MEMBER_OWN_MONEY}, received in: ${OWN_MONEY_RECEIPT_ACCOUNT_LABEL[request.ownMoneyReceiptAccount]} (recorded in Xero as an overpayment)`;
  }
  return request.grantAccount ? adminCreditGrantAccountLabel(request.grantAccount) : GRANT_ACCOUNT_MISSING_MESSAGE;
}
