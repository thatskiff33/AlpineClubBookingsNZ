/**
 * #5433: every kind of owed notice this release can deliver, and every place
 * its markers can be. A kind added here is swept by both jobs that run the
 * drain; a kind not listed is left alone (`./drain.ts`). The kinds a marker may
 * be written with are `OWED_NOTICE_KINDS` (`./kinds.ts`), and
 * `owed-notice-registry.test.ts` holds that list and this one equal.
 *
 * Built on first use, never at import: a deliverer's module may import the
 * drain (the confirm-pending job does), the drain imports this module, and this
 * module imports the deliverers. Reading their exports only when a drain runs,
 * after every module has loaded, keeps that cycle harmless whatever order the
 * modules load in.
 */
import { BUMP_NOTICE_DELIVERERS, legacyBumpMarkerSource } from "@/lib/booking-bump-notice-owed";
import { REVIEW_WAITING_NOTICE_DELIVERERS } from "@/lib/booking-review-waiting-notice";
import { CANCELLED_CREDIT_NOTICE_DELIVERERS } from "@/lib/cancelled-credit-notice";
import { FREE_HOLD_FULL_NOTICE_DELIVERERS } from "@/lib/free-hold-full-notices";
import { HOLD_ENDED_NOTICE_DELIVERERS } from "@/lib/hold-ended-cancellation-notices";
import { LODGE_FULL_NOTICE_DELIVERERS } from "@/lib/lodge-full-cancellation-notices";
import { owedNoticeTableSource, type OwedNoticeDeliverer, type OwedNoticeSource } from "@/lib/owed-notice/deliver";
import { PAID_CONFIRMATION_NOTICE_DELIVERERS } from "@/lib/paid-booking-confirmation-notice";
import { SAVED_CARD_UNUSABLE_NOTICE_DELIVERERS } from "@/lib/saved-card-unusable-notices";
import { SPLIT_GUEST_PAYMENT_LINK_NOTICE_DELIVERERS } from "@/lib/split-guest-payment-link-notice";
import { WAITLIST_LAPSE_NOTICE_DELIVERERS } from "@/lib/waitlist-offer-expired-notice";
import { WAITLIST_OFFER_NOTICE_DELIVERERS } from "@/lib/waitlist-offer-notices";
import { WAITLIST_REFUSAL_NOTICE_DELIVERERS } from "@/lib/waitlist-refusal-notices";

export interface OwedNoticeRegistry {
  deliverers: readonly OwedNoticeDeliverer[];
  /**
   * The `OwedNotice` table, and the bump markers a release before #5433 wrote
   * to `AlertCooldown` (it may still be running beside this one, and its
   * markers outlive the deploy). The legacy source goes once two minor
   * releases have shipped with the table (`docs/UPGRADING.md`, principle 5;
   * #5433's last pull request).
   */
  sources: readonly OwedNoticeSource[];
}

let registry: OwedNoticeRegistry | null = null;

export function owedNoticeRegistry(): OwedNoticeRegistry {
  registry ??= {
    deliverers: [
      ...BUMP_NOTICE_DELIVERERS,
      ...WAITLIST_OFFER_NOTICE_DELIVERERS,
      ...WAITLIST_LAPSE_NOTICE_DELIVERERS,
      ...PAID_CONFIRMATION_NOTICE_DELIVERERS,
      ...HOLD_ENDED_NOTICE_DELIVERERS,
      ...SPLIT_GUEST_PAYMENT_LINK_NOTICE_DELIVERERS,
      ...SAVED_CARD_UNUSABLE_NOTICE_DELIVERERS,
      ...LODGE_FULL_NOTICE_DELIVERERS,
      ...REVIEW_WAITING_NOTICE_DELIVERERS,
      ...FREE_HOLD_FULL_NOTICE_DELIVERERS,
      ...WAITLIST_REFUSAL_NOTICE_DELIVERERS,
      ...CANCELLED_CREDIT_NOTICE_DELIVERERS,
    ],
    sources: [owedNoticeTableSource, legacyBumpMarkerSource],
  };
  return registry;
}
