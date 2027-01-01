import type { CreditNote as XeroCreditNote } from "xero-node";
import type { DeletedPaymentRecheckOutcome } from "./deleted-payment-links";
import type { JoiningFeeSweepOutcome } from "./joining-fee-sweep";


export interface StoredXeroInboundEvent {
  id: string;
  source: string;
  eventCategory: string | null;
  eventType: string;
  resourceId: string | null;
  correlationKey: string;
  payload: unknown;
  status: string;
  updatedAt?: Date | null;
}

export interface ResolvedXeroObjectLink {
  localModel: string;
  localId: string;
  xeroObjectType: string;
  role: string;
}

export interface XeroAuditLocalLink {
  localModel: string;
  localId: string;
  xeroObjectType: string;
  xeroObjectId: string;
  xeroObjectNumber?: string | null;
  role: string;
}

export interface CreditNoteAmounts {
  total?: number | null;
  appliedAmount?: number | null;
  remainingCredit?: number | null;
}

export interface AccountCreditAllocationTarget {
  invoiceId: string;
  amountCents: number;
}

export interface AccountCreditAllocationRepairResult {
  matchedPayments: number;
  createdAppliedCredits: number;
  updatedAppliedCredits: number;
  updatedAppliedPayments: number;
  skippedAllocations: number;
}

export interface RefundedPaymentBusinessStateRepairResult {
  matchedPayments: number;
  updatedPayments: number;
  /** #4095: the payments whose claim was lost twice, so nothing was written; absent when none. */
  unsettledPaymentIds?: string[];
}

export interface ProcessStoredXeroInboundEventsResult {
  found: number;
  processed: number;
  succeeded: number;
  failed: number;
  skipped: number;
}

export interface IncrementalMembershipReconciliationResult {
  seasonYear: number;
  cursorFrom: string | null;
  cursorTo: string | null;
  changedInvoices: number;
  changedInvoiceIds: string[];
  affectedMembers: number;
  checked: number;
  updated: number;
  errors: number;
  errorDetails: Array<{ member: string; error: string }>;
  skipped?: boolean;
  reason?: string;
}

export interface IncrementalContactReconciliationResult {
  cursorFrom: string | null;
  cursorTo: string | null;
  total: number;
  created: number;
  updated: number;
  skippedNoChanges: number;
  skippedNoEmail: number;
  skippedOther: number;
  errors: number;
  skipped?: boolean;
  reason?: string;
}

export interface IncrementalInvoiceReconciliationResult {
  processed: number;
  succeeded: number;
  failed: number;
  errorDetails: Array<{ invoiceId: string; error: string }>;
  skipped?: boolean;
  reason?: string;
}

export interface RunXeroInboundReconciliationCycleResult {
  inbound: ProcessStoredXeroInboundEventsResult & {
    batches: number;
  };
  contactReconciliation: IncrementalContactReconciliationResult | null;
  membershipReconciliation: IncrementalMembershipReconciliationResult | null;
  invoiceReconciliation: IncrementalInvoiceReconciliationResult | null;
  /** #4531: the scheduled re-check of links pending a deleted-payment check; an error message when it failed. */
  deletedPaymentRecheck?: DeletedPaymentRecheckOutcome | { error: string } | null;
  /** ALP-1394: the joining fee invoices read again in case their news was missed; an error message when it failed. */
  joiningFeeSweep?: JoiningFeeSweepOutcome | { error: string } | null;
  /** ALP-1342: the number, or null for none, of each invoice whose cash the cycle's last reading of it gave only in part. */
  partReadInvoiceNumbers: (string | null)[];
}

export class XeroInboundReplayError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "XeroInboundReplayError";
    this.status = status;
  }
}

/** #4288: named so this recount is not read as a transaction wrapper - it opens one, but this callback never runs in it. */
type RecomputeModificationRefundAmounts = () => Promise<Map<string, number>>;
/** #4449, #5466: named for the same reason; the recount calls it before it decides, outside any transaction. */
export type RecountedPaymentsListener = (paymentIds: readonly string[]) => void;

/** `repairRefundedPaymentBusinessState`'s input (`credit-note-repairs.ts`). */
export type RefundedPaymentRepairInput = {
  creditNoteId: string | null; // #4095: null for a recount with no note being synced; every note then counts from its links as read here
  creditNote: Pick<XeroCreditNote, "status" | "total" | "appliedAmount" | "remainingCredit" | "creditNoteNumber">;
  directPaymentIds: string[];
  modificationRefundAmountsByPaymentId: Map<string, number>;
  /**
   * #3979: how the caller derived `modificationRefundAmountsByPaymentId`, so a
   * repair that lost its claim to a concurrent writer recomputes it too - an
   * invoice correction's count depends on the payment's receipt, which that
   * writer (the inbound settle) may just have recorded.
   */
  recomputeModificationRefundAmounts?: RecomputeModificationRefundAmounts;
  /** Internal: the one re-run, for the payments whose claims were lost. */
  retryPaymentIds?: string[];
  /**
   * #5466 D2: false for the recount of the payments another payment's edit
   * notes spill into (`recountSpillRecipients`), so that recount follows no
   * further. Default true.
   */
  followSpills?: boolean;
  /**
   * #4449 (`INV-ADDPAY-021`): told the payments this recount decides, before it decides them, so the sync drops the
   * floor alerts its writes held for them (`withHeldFloorAlerts`): one alert per payment per sync. Not on the re-run.
   */
  onRecount?: RecountedPaymentsListener;
};
