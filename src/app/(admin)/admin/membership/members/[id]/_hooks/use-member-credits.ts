"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { STAYS_UNTIL_CLOSED } from "@/components/admin/booking-requests/approval-result-notice";
import { useClubFormat } from "@/components/club-format-provider";
import { readApiObjectOrEmpty } from "@/lib/api-error-message";
import {
  loadRefusalFromResponse,
  saveErrorMessage,
  saveRefusalFromBody,
  saveRefusalFromResponse,
} from "@/hooks/use-section-edit-state";
import { OWN_MONEY_RECEIPT_ACCOUNT_REQUIRED_MESSAGE, type AdminCreditGrantAccount, type OwnMoneyReceiptAccount, type OwnMoneyDocumentNotice, type OwnMoneyGrantConfirmation } from "@/lib/admin-credit-grant-account";
import { invalidAmountMessage } from "@/lib/amount-field-copy";
import { parseSignedDecimalDollarsToCents } from "@/lib/money-input";
import type {
  CreditHistoryItem,
  OwnMoneyReceiptAccountCodes,
  PendingCreditAdjustmentItem,
  PendingCreditDeductionCorrectionItem,
} from "../_types";

/** A bare 403 on the member's credit read: it reads at Finance view. */
const CREDIT_VIEW_FORBIDDEN_REASON =
  "Your admin role cannot view this member's credit. Finance view access is required. Refresh the page to see the latest permissions.";

export function useMemberCredits(id: string) {
  const format = useClubFormat();
  const [creditBalance, setCreditBalance] = useState<number>(0);
  const [creditHistory, setCreditHistory] = useState<CreditHistoryItem[]>([]);
  const [pendingAdjustmentRequests, setPendingAdjustmentRequests] = useState<
    PendingCreditAdjustmentItem[]
  >([]);
  const [pendingCorrections, setPendingCorrections] = useState<PendingCreditDeductionCorrectionItem[]>([]);
  const [ownMoneyDocumentNotice, setOwnMoneyDocumentNotice] = useState<OwnMoneyDocumentNotice | null>(null);
  const [cancellingCorrectionId, setCancellingCorrectionId] = useState<string | null>(null);
  // #5527: which receipt accounts have a Xero code; an unmapped one cannot be chosen.
  const [ownMoneyReceiptAccounts, setOwnMoneyReceiptAccounts] = useState<OwnMoneyReceiptAccountCodes>({});
  const [creditLoading, setCreditLoading] = useState(true);
  const [creditError, setCreditError] = useState("");
  const [showAdjustmentForm, setShowAdjustmentForm] = useState(false);
  const [adjustmentAmount, setAdjustmentAmount] = useState("");
  const [adjustmentDescription, setAdjustmentDescription] = useState("");
  const [adjustmentIdempotencyKey, setAdjustmentIdempotencyKey] = useState<
    string | null
  >(null);
  const [adjustmentSaving, setAdjustmentSaving] = useState(false);
  const [adjustmentError, setAdjustmentError] = useState("");
  const [reviewingAdjustmentId, setReviewingAdjustmentId] = useState<
    string | null
  >(null);

  const fetchCredits = async () => {
    setCreditLoading(true);
    setCreditError("");
    try {
      const res = await fetch(`/api/admin/members/${id}/credits`);
      if (!res.ok) {
        const refusal = await loadRefusalFromResponse(
          res,
          "Failed to load credits",
          CREDIT_VIEW_FORBIDDEN_REASON,
        );
        setCreditError(refusal.message);
        return;
      }
      const data = await res.json();
      setCreditBalance(data.balanceCents);
      setCreditHistory(data.history);
      setPendingAdjustmentRequests(data.pendingRequests ?? []);
      setPendingCorrections(data.pendingCorrections ?? []);
      setOwnMoneyReceiptAccounts(data.ownMoneyReceiptAccounts ?? {});
      setOwnMoneyDocumentNotice(data.ownMoneyDocumentNotice ?? null);
    } catch {
      setCreditError("Failed to load credits");
    } finally {
      setCreditLoading(false);
    }
  };

  const handleAdjustmentSubmit = async (
    grantAccount: AdminCreditGrantAccount | null,
    ownMoneyReceiptAccount: OwnMoneyReceiptAccount | null = null,
  ) => {
    /*
      #2685: the exact parser, and the SIGNED one — a credit adjustment can be a
      debit, so "-25.00" is a real amount here. `parseFloat` used to accept a
      malformed entry like "25x" as $25.00 and turn anything it could not read
      at all into a bare "Enter a non-zero amount", which reads as though the
      admin typed a zero rather than a typo.
    */
    const cents = parseSignedDecimalDollarsToCents(adjustmentAmount);
    if (cents === null) {
      setAdjustmentError(invalidAmountMessage(format, { negative: "to take credit away" }));
      return;
    }
    if (cents === 0) {
      setAdjustmentError("Enter a non-zero amount");
      return;
    }
    if (!adjustmentDescription.trim()) {
      setAdjustmentError("Description is required");
      return;
    }
    if (cents > 0 && !grantAccount) {
      setAdjustmentError("Choose which account this credit belongs to.");
      return;
    }
    if (cents > 0 && grantAccount === "MEMBER_OWN_MONEY" && !ownMoneyReceiptAccount) {
      setAdjustmentError(OWN_MONEY_RECEIPT_ACCOUNT_REQUIRED_MESSAGE);
      return;
    }
    const idempotencyKey = adjustmentIdempotencyKey ?? crypto.randomUUID();
    if (!adjustmentIdempotencyKey) {
      setAdjustmentIdempotencyKey(idempotencyKey);
    }
    setAdjustmentSaving(true);
    setAdjustmentError("");
    try {
      const res = await fetch(`/api/admin/members/${id}/credits`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          amountCents: cents,
          description: adjustmentDescription.trim(),
          idempotencyKey,
          ...(cents > 0 ? { grantAccount } : {}),
          // #5527: a member's own money says where it arrived; the app records the Xero receipt there.
          ...(cents > 0 && grantAccount === "MEMBER_OWN_MONEY" ? { ownMoneyReceiptAccount } : {}),
        }),
      });
      const data = await readApiObjectOrEmpty(res);
      if (!res.ok) {
        throw saveRefusalFromBody(res.status, data, "Failed to save adjustment");
      }
      setShowAdjustmentForm(false);
      setAdjustmentAmount("");
      setAdjustmentDescription("");
      setAdjustmentIdempotencyKey(null);
      toast.success((typeof data.message === "string" && data.message) || "Credit adjustment submitted for approval");
      await fetchCredits();
    } catch (err) {
      setAdjustmentError(saveErrorMessage(err, "Failed to save adjustment"));
    } finally {
      setAdjustmentSaving(false);
    }
  };

  const toggleAdjustmentForm = () => {
    setAdjustmentError("");
    setAdjustmentIdempotencyKey(
      showAdjustmentForm ? null : crypto.randomUUID(),
    );
    setShowAdjustmentForm((current) => !current);
  };

  const handleReviewAdjustmentRequest = async (
    requestId: string,
    decision: "APPROVE" | "REJECT",
    ownMoneyConfirmation?: OwnMoneyGrantConfirmation,
  ) => {
    setReviewingAdjustmentId(requestId);
    setAdjustmentError("");
    try {
      const res = await fetch(`/api/admin/members/${id}/credits/${requestId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision, ...(decision === "APPROVE" && ownMoneyConfirmation ? { ownMoneyConfirmation } : {}) }),
      });
      if (!res.ok) {
        throw await saveRefusalFromResponse(res, "Failed to review adjustment");
      }

      const data = await res.json();
      toast.success(data.message || "Adjustment reviewed");
      await fetchCredits();
    } catch (err) {
      setAdjustmentError(saveErrorMessage(err, "Failed to review adjustment"));
    } finally {
      setReviewingAdjustmentId(null);
    }
  };

  const handleCancelCorrection = async (correctionId: string) => {
    setCancellingCorrectionId(correctionId);
    setAdjustmentError("");
    try {
      const res = await fetch(`/api/admin/members/${id}/credits/corrections/${correctionId}`, { method: "POST" });
      if (!res.ok) throw await saveRefusalFromResponse(res, "Failed to cancel Xero correction");
      const data: { message: string; warning?: boolean } = await res.json();
      if (data.warning) toast.warning(data.message, STAYS_UNTIL_CLOSED);
      else toast.success(data.message);
      await fetchCredits();
    } catch (err) {
      setAdjustmentError(saveErrorMessage(err, "Failed to cancel Xero correction"));
    } finally {
      setCancellingCorrectionId(null);
    }
  };

  useEffect(() => {
    fetchCredits();
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  return {
    creditBalance,
    creditHistory,
    pendingAdjustmentRequests,
    pendingCorrections,
    ownMoneyReceiptAccounts,
    ownMoneyDocumentNotice,
    cancellingCorrectionId,
    handleCancelCorrection,
    creditLoading,
    creditError,
    showAdjustmentForm,
    adjustmentAmount,
    adjustmentDescription,
    adjustmentSaving,
    adjustmentError,
    reviewingAdjustmentId,
    setAdjustmentAmount,
    setAdjustmentDescription,
    toggleAdjustmentForm,
    handleAdjustmentSubmit,
    handleReviewAdjustmentRequest,
  };
}
