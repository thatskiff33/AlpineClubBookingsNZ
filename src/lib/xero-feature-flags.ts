import { REFUND_REQUEST_CREDIT_NOTE_ROLE } from "@/lib/refund-request-credit-note";

function isEnabled(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "true";
}

export function isXeroDailyMembershipRefreshEnabled(): boolean {
  return isEnabled(process.env.XERO_ENABLE_DAILY_MEMBERSHIP_REFRESH);
}

export function isXeroLiveMemberGroupLookupsEnabled(): boolean {
  return isEnabled(process.env.XERO_ENABLE_LIVE_MEMBER_GROUP_LOOKUPS);
}

/**
 * #4162 (owner decision 17 Oct 2026, `INV-ADDPAY-042`): the operator switch
 * that lets the nightly undo of a payment's OWN voided bank-transfer refund
 * notes WRITE. Unset or anything but "true" is report-only for those: the job
 * classifies each and logs what it would do, and moves nothing. The owner runs
 * the count script (`pnpm run xero:bank-refund-void-count`) first, then sets it.
 * Ask `mayWriteBankRefundVoid`, which also knows the notes it does not govern.
 */
function isXeroBankRefundVoidWritesEnabled(): boolean {
  return isEnabled(process.env.XERO_ENABLE_BANK_REFUND_VOID_WRITES);
}

/**
 * #4391 (owner decision 11 Nov 2026, option C, `INV-ADDPAY-042`): THE ONE GATE
 * on undoing, picking or answering a voided bank-transfer refund note, asked
 * per note of its link's role, which never changes. A refund request's own note
 * always writes: no switch, no report-only stage. The payment's own writes only
 * with the switch above on. `paymentNoteWrites` is the job's test seam for that
 * switch alone, so no caller can turn a request note's writes off.
 */
export function mayWriteBankRefundVoid(linkRole: string, paymentNoteWrites: boolean = isXeroBankRefundVoidWritesEnabled()): boolean {
  return linkRole === REFUND_REQUEST_CREDIT_NOTE_ROLE || paymentNoteWrites;
}

function isXeroAutoloadContactGroupsEnabled(): boolean {
  return isEnabled(process.env.XERO_ENABLE_AUTOLOAD_XERO_CONTACT_GROUPS);
}

export function getXeroFeatureFlags() {
  return {
    dailyMembershipRefresh: isXeroDailyMembershipRefreshEnabled(),
    liveMemberGroupLookups: isXeroLiveMemberGroupLookupsEnabled(),
    autoLoadContactGroups: isXeroAutoloadContactGroupsEnabled(),
  };
}
