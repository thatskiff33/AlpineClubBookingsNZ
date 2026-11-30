/**
 * The two accounts a manual credit grant can post to (#4431).
 *
 * Safe to import from the client: labels, the wire values, and the mapping
 * key. It does not import the mint-account module, which pulls in the Xero
 * client. The two mapping strings are two of the `MintSliceMappingKey`
 * values (the third, `openingCredits`, is never a grant's); this file is the
 * one place a screen or a request reads them.
 */

import type { XeroCashCreditKind } from "@prisma/client";

export const ADMIN_CREDIT_GRANT_ACCOUNTS = ["MEMBER_OWN_MONEY", "GOODWILL"] as const;

export type AdminCreditGrantAccount = (typeof ADMIN_CREDIT_GRANT_ACCOUNTS)[number];

export const ADMIN_CREDIT_GRANT_ACCOUNT_LABEL: Record<AdminCreditGrantAccount, string> = {
  MEMBER_OWN_MONEY: "Member's own money (overpayment, double charge)",
  GOODWILL: "Goodwill",
};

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
  xeroCashCreditId?: string | null;
  xeroCashCredit?: { kind: XeroCashCreditKind } | null;
}

/**
 * A positive request stored with neither an account nor a document: it cannot
 * be approved. The approval refuses it and the screens withhold Approve on it.
 */
export function adjustmentAwaitsAccount(request: AdjustmentSourceFields): boolean {
  return request.amountCents > 0 && !request.grantAccount && !request.xeroCashCreditId && !request.xeroCashCredit;
}

/** What the approval screens show as a request's account: the account, the document, or why it cannot be approved. */
export function adjustmentSourceLabel(request: AdjustmentSourceFields): string | null {
  if (request.amountCents <= 0) return null;
  if (request.xeroCashCredit) return XERO_CASH_CREDIT_SOURCE_LABEL[request.xeroCashCredit.kind];
  return request.grantAccount ? adminCreditGrantAccountLabel(request.grantAccount) : GRANT_ACCOUNT_MISSING_MESSAGE;
}
