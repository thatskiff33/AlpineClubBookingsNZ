/**
 * Alerts whose email-registry entries live outside the registry: the owed-notice
 * alerts (#5433, `email-message-owed-notice-triggers.ts` and
 * `email-message-owed-notice-samples.ts`), the officers' complaint alert
 * (#5469, `email-message-complaint-alert.ts`), the nightly booking money
 * check's alert (#4910, `email-message-booking-money-census-alert.ts`), the
 * held-back email alert (`email-message-withheld-alert.ts`), the interrupted
 * email alert (`email-message-interrupted-alert.ts`), the notice of a
 * dashboard refund matched by itself (#5535,
 * `email-message-dashboard-refund-matched-alert.ts`) and the member's and
 * officers' notices of a booking cancelled because the lodge was full when its
 * payment arrived (ALP-1376, `email-message-lodge-full-notices.ts`), the
 * member's notice of a free booking on hold cancelled for a full lodge
 * (ALP-1431, `email-message-free-hold-full.ts`), and the
 * waiting member's notice that a lodge cannot offer them a place (ALP-1447,
 * `email-message-waitlist-blocked.ts`). Each one's
 * entries are defined once, in its own module; this one only combines them, so
 * `email-message-registry.ts` and `email-message-audit-defaults.ts`, both past
 * their size budgets, import one thing and spread each kind of entry once.
 */
import {
  BOOKING_MONEY_CENSUS_ALERT_DEFAULTS,
  BOOKING_MONEY_CENSUS_ALERT_TRIGGER,
} from "@/lib/email-message-booking-money-census-alert";
import {
  EMAIL_COMPLAINT_ALERT_DEFAULTS,
  EMAIL_COMPLAINT_ALERT_REQUIRED_TOKENS,
  EMAIL_COMPLAINT_ALERT_TOKENS,
  EMAIL_COMPLAINT_ALERT_TRIGGER,
  emailComplaintAlertSampleValue,
} from "@/lib/email-message-complaint-alert";
import {
  EMAIL_INTERRUPTED_ALERT_DEFAULTS,
  EMAIL_INTERRUPTED_ALERT_REQUIRED_TOKENS,
  EMAIL_INTERRUPTED_ALERT_TOKENS,
  EMAIL_INTERRUPTED_ALERT_TRIGGER,
} from "@/lib/email-message-interrupted-alert";
import {
  DASHBOARD_REFUND_MATCHED_ALERT_DEFAULTS,
  DASHBOARD_REFUND_MATCHED_ALERT_REQUIRED_TOKENS,
  DASHBOARD_REFUND_MATCHED_ALERT_TOKENS,
  DASHBOARD_REFUND_MATCHED_ALERT_TRIGGER,
  dashboardRefundMatchedAlertSampleValue,
} from "@/lib/email-message-dashboard-refund-matched-alert";
import {
  FREE_HOLD_FULL_DEFAULTS,
  FREE_HOLD_FULL_REQUIRED_TOKENS,
  FREE_HOLD_FULL_TRIGGERS,
} from "@/lib/email-message-free-hold-full";
import {
  LODGE_FULL_NOTICE_DEFAULTS,
  LODGE_FULL_NOTICE_REQUIRED_TOKENS,
  LODGE_FULL_NOTICE_TOKENS,
  LODGE_FULL_NOTICE_TRIGGERS,
} from "@/lib/email-message-lodge-full-notices";
import {
  REVIEW_WAITING_DEFAULTS,
  REVIEW_WAITING_REQUIRED_TOKENS,
  REVIEW_WAITING_TOKENS,
  REVIEW_WAITING_TRIGGERS,
} from "@/lib/email-message-review-waiting";
import { owedNoticeAlertSampleValue } from "@/lib/email-message-owed-notice-samples";
import {
  OWED_NOTICE_ALERT_DEFAULTS,
  OWED_NOTICE_ALERT_REQUIRED_TOKENS,
  OWED_NOTICE_ALERT_TRIGGERS,
} from "@/lib/email-message-owed-notice-triggers";
import {
  WAITLIST_BLOCKED_DEFAULTS,
  WAITLIST_BLOCKED_REQUIRED_TOKENS,
  WAITLIST_BLOCKED_TOKENS,
  WAITLIST_BLOCKED_TRIGGERS,
} from "@/lib/email-message-waitlist-blocked";
import {
  EMAIL_WITHHELD_ALERT_DEFAULTS,
  EMAIL_WITHHELD_ALERT_REQUIRED_TOKENS,
  EMAIL_WITHHELD_ALERT_TOKENS,
  EMAIL_WITHHELD_ALERT_TRIGGER,
} from "@/lib/email-message-withheld-alert";

/** Default subject and body, for the audit defaults' base map. */
export const EXTERNAL_ALERT_DEFAULTS = {
  ...OWED_NOTICE_ALERT_DEFAULTS,
  ...EMAIL_COMPLAINT_ALERT_DEFAULTS,
  ...BOOKING_MONEY_CENSUS_ALERT_DEFAULTS,
  ...EMAIL_WITHHELD_ALERT_DEFAULTS,
  ...EMAIL_INTERRUPTED_ALERT_DEFAULTS,
  ...DASHBOARD_REFUND_MATCHED_ALERT_DEFAULTS,
  ...LODGE_FULL_NOTICE_DEFAULTS,
  ...REVIEW_WAITING_DEFAULTS,
  ...FREE_HOLD_FULL_DEFAULTS,
  ...WAITLIST_BLOCKED_DEFAULTS,
} as const;

/** Tokens an edited body must keep, for the registry's `REQUIRED_TEMPLATE_TOKENS`. */
export const EXTERNAL_ALERT_REQUIRED_TOKENS = {
  ...OWED_NOTICE_ALERT_REQUIRED_TOKENS,
  ...EMAIL_COMPLAINT_ALERT_REQUIRED_TOKENS,
  ...EMAIL_WITHHELD_ALERT_REQUIRED_TOKENS,
  ...EMAIL_INTERRUPTED_ALERT_REQUIRED_TOKENS,
  ...DASHBOARD_REFUND_MATCHED_ALERT_REQUIRED_TOKENS,
  ...LODGE_FULL_NOTICE_REQUIRED_TOKENS,
  ...REVIEW_WAITING_REQUIRED_TOKENS,
  ...FREE_HOLD_FULL_REQUIRED_TOKENS,
  ...WAITLIST_BLOCKED_REQUIRED_TOKENS,
};

/** When each alert goes and how often, for the registry's `TEMPLATE_TRIGGER_METADATA`. */
export const EXTERNAL_ALERT_TRIGGERS = {
  ...OWED_NOTICE_ALERT_TRIGGERS,
  ...EMAIL_COMPLAINT_ALERT_TRIGGER,
  ...BOOKING_MONEY_CENSUS_ALERT_TRIGGER,
  ...EMAIL_WITHHELD_ALERT_TRIGGER,
  ...EMAIL_INTERRUPTED_ALERT_TRIGGER,
  ...DASHBOARD_REFUND_MATCHED_ALERT_TRIGGER,
  ...LODGE_FULL_NOTICE_TRIGGERS,
  ...REVIEW_WAITING_TRIGGERS,
  ...FREE_HOLD_FULL_TRIGGERS,
  ...WAITLIST_BLOCKED_TRIGGERS,
};

/** Tokens these alerts add to the registry's approved list. */
export const EXTERNAL_ALERT_TOKENS = [
  ...EMAIL_COMPLAINT_ALERT_TOKENS,
  ...EMAIL_WITHHELD_ALERT_TOKENS,
  ...EMAIL_INTERRUPTED_ALERT_TOKENS,
  ...DASHBOARD_REFUND_MATCHED_ALERT_TOKENS,
  ...LODGE_FULL_NOTICE_TOKENS,
  ...REVIEW_WAITING_TOKENS,
  ...WAITLIST_BLOCKED_TOKENS,
] as const;

/** The preview sample for one of these alerts' tokens, or undefined for any other token. */
export function externalAlertSampleValue(token: string): string | undefined {
  return owedNoticeAlertSampleValue(token) ?? emailComplaintAlertSampleValue(token) ?? dashboardRefundMatchedAlertSampleValue(token);
}
