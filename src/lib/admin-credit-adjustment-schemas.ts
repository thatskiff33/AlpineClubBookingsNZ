/**
 * What an officer sends to request, and to decide, a manual account credit
 * adjustment (`POST` and `PATCH` under `/api/admin/members/[id]/credits`),
 * and to list the requests waiting for review (`GET /api/admin/credit-approvals`).
 * The routes and their AI app actions read these (ALP-721, `INV-SSOT`).
 * Amounts are integer cents.
 */
import { z } from "zod";

import { ADMIN_CREDIT_GRANT_ACCOUNTS, OWN_MONEY_RECEIPT_ACCOUNTS, OWN_MONEY_RECEIPT_ACCOUNT_REQUIRED_MESSAGE } from "@/lib/admin-credit-grant-account";
import { CONVERSION_NEEDS_POSITIVE_AMOUNT_MESSAGE, NAMED_DEDUCTION_NEEDS_NEGATIVE_AMOUNT_MESSAGE, OVERLAP_MARK_NEEDS_POSITIVE_AMOUNT_MESSAGE } from "@/lib/policies/member-credit";

/** An approved grant (its request's id) and a Xero overpayment or prepayment (`XeroCashCredit.id`). */
const overlapNamesSchema = z.object({
  grantRequestId: z.string().min(1).max(64),
  xeroCashCreditId: z.string().min(1).max(64),
});

export const adminCreditAdjustmentRequestSchema = z
  .object({
    amountCents: z.number().int().refine((v) => v !== 0, "Amount cannot be zero"),
    description: z.string().min(1, "Description is required").max(500),
    idempotencyKey: z.string().uuid("Idempotency key must be a UUID"),
    grantAccount: z.enum(ADMIN_CREDIT_GRANT_ACCOUNTS).optional(),
    /**
     * #5204: convert this Xero overpayment or prepayment (`XeroCashCredit.id`)
     * into credit. Its money is already in Xero, so it names no grant account.
     */
    xeroCashCreditId: z.string().min(1).max(64).optional(),
    /**
     * #5527: with `grantAccount` `MEMBER_OWN_MONEY`, where the member's money
     * arrived. Approval records it in Xero as a receive overpayment into that
     * account; no credit note is raised. Required for that account.
     */
    ownMoneyReceiptAccount: z.enum(OWN_MONEY_RECEIPT_ACCOUNTS).optional(),
    /**
     * #5682: say finance sorted in Xero the overlap between an approved grant
     * and an overpayment or prepayment, for the amount. It adds no credit.
     */
    sortedInXero: overlapNamesSchema.optional(),
    /**
     * ALP-1205: with a negative amount, the grant this deduction takes back as
     * a duplicate and the overpayment or prepayment it duplicates. It takes
     * only credit converted from that document, on this member.
     */
    duplicateDeduction: overlapNamesSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.duplicateDeduction !== undefined) {
      if (value.amountCents >= 0) {
        ctx.addIssue({ code: "custom", path: ["amountCents"], message: NAMED_DEDUCTION_NEEDS_NEGATIVE_AMOUNT_MESSAGE });
      }
      if (value.sortedInXero !== undefined || value.xeroCashCreditId !== undefined || value.grantAccount || value.ownMoneyReceiptAccount) {
        ctx.addIssue({ code: "custom", path: ["duplicateDeduction"], message: "A deduction of a duplicate names only its grant and its overpayment or prepayment." });
      }
      return;
    }
    if (value.sortedInXero !== undefined) {
      if (value.amountCents <= 0) {
        ctx.addIssue({ code: "custom", path: ["amountCents"], message: OVERLAP_MARK_NEEDS_POSITIVE_AMOUNT_MESSAGE });
      }
      if (value.xeroCashCreditId !== undefined || value.grantAccount || value.ownMoneyReceiptAccount) {
        ctx.addIssue({ code: "custom", path: ["sortedInXero"], message: "A mark adds no credit, so it names no Xero account and converts nothing." });
      }
      return;
    }
    if (value.xeroCashCreditId !== undefined) {
      if (value.amountCents <= 0) {
        ctx.addIssue({ code: "custom", path: ["amountCents"], message: CONVERSION_NEEDS_POSITIVE_AMOUNT_MESSAGE });
      }
      if (value.grantAccount || value.ownMoneyReceiptAccount) {
        ctx.addIssue({ code: "custom", path: ["grantAccount"], message: "A conversion does not choose a Xero account." });
      }
      return;
    }
    if (value.ownMoneyReceiptAccount && (value.amountCents <= 0 || value.grantAccount !== "MEMBER_OWN_MONEY")) {
      ctx.addIssue({
        code: "custom",
        path: ["ownMoneyReceiptAccount"],
        message: "Only a credit of the member's own money says where the money arrived.",
      });
    }
    if (value.amountCents > 0 && value.grantAccount === "MEMBER_OWN_MONEY" && !value.ownMoneyReceiptAccount) {
      ctx.addIssue({ code: "custom", path: ["ownMoneyReceiptAccount"], message: OWN_MONEY_RECEIPT_ACCOUNT_REQUIRED_MESSAGE });
    }
    if (value.amountCents > 0 && !value.grantAccount) {
      ctx.addIssue({
        code: "custom",
        path: ["grantAccount"],
        message: "Choose which account this credit belongs to.",
      });
    }
    if (value.amountCents < 0 && value.grantAccount) {
      ctx.addIssue({
        code: "custom",
        path: ["grantAccount"],
        message: "A deduction does not choose a Xero account.",
      });
    }
  });

export const adminCreditAdjustmentReviewSchema = z.object({
  decision: z.enum(["APPROVE", "REJECT"]),
  ownMoneyConfirmation: z.object({
    confirmed: z.boolean(),
    snapshot: z.string().regex(/^[a-f0-9]{64}$/),
  }).optional(),
});

/** `[id]` is the member, `[requestId]` the adjustment request. */
export const adminCreditAdjustmentReviewParamsSchema = z.object({
  id: z.string().min(1),
  requestId: z.string().min(1),
});

/** What a finance officer sends to withdraw an approved mark (`POST /api/admin/members/[id]/credits/[requestId]/withdraw-mark`). */
export const overlapMarkWithdrawalSchema = z.object({
  reason: z.string().trim().min(1, "Say why the mark is withdrawn").max(500),
});

/** The review queue's filter (`GET /api/admin/credit-approvals`). */
const ADMIN_CREDIT_APPROVAL_STATUSES = ["PENDING", "APPROVED", "REJECTED", "ALL"] as const;

/**
 * `status` is read case-insensitively and anything else, or nothing, lists the
 * pending requests: the queue never refuses a filter it does not know.
 */
export const adminCreditApprovalsQuerySchema = z.object({
  status: z
    .preprocess(
      (value) => (typeof value === "string" ? value.toUpperCase() : value),
      z.enum(ADMIN_CREDIT_APPROVAL_STATUSES).catch("PENDING"),
    )
    .default("PENDING"),
});
