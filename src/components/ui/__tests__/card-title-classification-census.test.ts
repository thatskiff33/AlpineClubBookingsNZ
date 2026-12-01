import { describe, expect, it } from "vitest";
import type { AdminHubInput } from "@/lib/admin-hubs/define";
import { BOOKINGS_HUB } from "@/lib/admin-hubs/hubs/bookings";
import { FINANCE_HUB } from "@/lib/admin-hubs/hubs/finance";
import { LODGE_OPS_HUB } from "@/lib/admin-hubs/hubs/lodge-ops";
import { MEMBERS_HUB } from "@/lib/admin-hubs/hubs/members";
import { MESSAGES_HUB } from "@/lib/admin-hubs/hubs/messages";
import { RULES_HUB } from "@/lib/admin-hubs/hubs/rules";
import { SYSTEM_HUB } from "@/lib/admin-hubs/hubs/system";
import { WEBSITE_HUB } from "@/lib/admin-hubs/hubs/website";
import {
  CARD_TITLE_OPEN,
  headingClassification,
  lineOf,
  MEMBER_FACING_ROOTS,
  read,
  SOURCE_FILES,
} from "./support/card-title-source";

/**
 * #4951 (`INV-PUB-006`) — every `CardTitle` classifies itself, ratcheted to
 * get there.
 *
 * The owner decided on #2796 (D1) that every card title says whether it is a
 * heading and at what level: `headingLevel={1…6}`, or `headingLevel="none"`
 * when the call site has looked and decided it is not part of the outline. An
 * opt-in that defaults to "no heading" is never finished — leaving the prop out
 * always compiles — so this census makes leaving it out fail instead:
 *
 * 1. **Member-facing code may not omit it at all.** Those are the screens a
 *    member reaches from an email link or their account, where #4951 found the
 *    screen-reader heading list empty.
 * 2. **Everywhere else is held at a falling baseline.** Admin and finance
 *    titles are swept area by area; each sweep lowers the baseline in the same
 *    change and adds what it swept to the lists below, so it cannot regress.
 *    When it reaches zero, `headingLevel` becomes required by the type and
 *    this census retires.
 *
 * Limits of a count. It is one number, so two sweeps that land together both
 * edit it, and a change that classifies one title while adding another
 * unclassified one in the same PR leaves it unchanged. Review a diff that
 * touches `CardTitle` for the second case; the first is a plain merge conflict
 * on one line.
 */

/**
 * Roots swept since #4951 that the shared `MEMBER_FACING_ROOTS` list does not
 * hold (#5216). Kept here rather than added to that list because the tab-title
 * guard (`member-route-titles.test.ts`) reads it too, and these pages are not
 * in its scope. The public website is two roots: `src/app/(website)/` holds
 * its pages, and `src/components/website/` holds the cards those pages draw,
 * the membership application form among them (#5372). Both are needed: the
 * pages root alone holds no card title.
 */
const SWEPT_ROOTS = [
  "src/app/(website)/",
  "src/components/website/",
  // #5216 PR 2, the Finance area: the admin Finance hub's pages, the finance
  // workspace (`/finance`) and the charts only it draws.
  "src/app/(admin)/admin/finance/",
  "src/app/(finance)/",
  "src/components/finance/",
  // #5216 PR 3, the Bookings area: the admin Bookings hub's pages, the Fees &
  // booking rules hub's pages, and the booking-policy sections and
  // booking-request queues only those pages draw.
  "src/app/(admin)/admin/booking-desk/",
  "src/app/(admin)/admin/rules/",
  "src/components/admin/booking-policies/",
  "src/components/admin/booking-requests/",
  // #5216 PR 4, the Membership area: the admin Members hub's pages, and the
  // family-group suggestion and login-holder sections only those pages draw.
  "src/app/(admin)/admin/membership/",
  "src/components/admin/family-groups/",
  // #5216 PR 5, the Website, Messages and System hubs' pages and the admin
  // home (`/admin/dashboard`, which never moved).
  "src/app/(admin)/admin/website/",
  "src/app/(admin)/admin/messages/",
  "src/app/(admin)/admin/system/",
  "src/app/(admin)/admin/dashboard/",
  // #5216 PR 6, the Lodge area: every page of the Lodge hub (`/admin/lodge-ops`),
  // Lobby Display and Lodges among them since #5177 and #4808 moved them there.
  "src/app/(admin)/admin/lodge-ops/",
];

/**
 * Where the swept hubs' pages lived before the admin hubs epic (#4468) moved
 * them under `admin/finance/`, `admin/booking-desk/`, `admin/rules/`,
 * `admin/membership/`, `admin/website/`, `admin/messages/`, `admin/system/` and
 * `admin/lodge-ops/`. None holds a file today; they are forbidden too, so a
 * branch cut before the move, or a move undone, cannot bring an unclassified
 * title back by path.
 */
const LEGACY_SWEPT_ROOTS = [
  "src/app/(admin)/admin/payments/",
  "src/app/(admin)/admin/internet-banking/",
  "src/app/(admin)/admin/refund-requests/",
  "src/app/(admin)/admin/subscriptions/",
  "src/app/(admin)/admin/reports/",
  "src/app/(admin)/admin/xero/",
  // Bookings hub (#5216 PR 3).
  "src/app/(admin)/admin/bookings/",
  "src/app/(admin)/admin/booking-requests/",
  "src/app/(admin)/admin/booking-approvals/",
  "src/app/(admin)/admin/booking-change-requests/",
  "src/app/(admin)/admin/book/",
  "src/app/(admin)/admin/bed-allocation/",
  "src/app/(admin)/admin/waitlist/",
  "src/app/(admin)/admin/booking-import/",
  // Fees & booking rules hub (#5216 PR 3).
  "src/app/(admin)/admin/fees/",
  "src/app/(admin)/admin/fee-configuration/",
  "src/app/(admin)/admin/seasons/",
  "src/app/(admin)/admin/age-tier-settings/",
  "src/app/(admin)/admin/promo-codes/",
  "src/app/(admin)/admin/booking-policies/",
  "src/app/(admin)/admin/bookings-setup/",
  // Members hub (#5216 PR 4).
  "src/app/(admin)/admin/members/",
  "src/app/(admin)/admin/member-applications/",
  "src/app/(admin)/admin/membership-cancellations/",
  "src/app/(admin)/admin/family-groups/",
  "src/app/(admin)/admin/induction/",
  "src/app/(admin)/admin/deletion-requests/",
  "src/app/(admin)/admin/committee/",
  "src/app/(admin)/admin/membership-setup/",
  "src/app/(admin)/admin/membership-types/",
  "src/app/(admin)/admin/member-fields/",
  "src/app/(admin)/admin/subscription-lockout/",
  "src/app/(admin)/admin/subscription-categories/",
  // Website hub (#5216 PR 5).
  "src/app/(admin)/admin/appearance/",
  "src/app/(admin)/admin/site-style/",
  "src/app/(admin)/admin/site-content/",
  "src/app/(admin)/admin/page-content/",
  "src/app/(admin)/admin/site-banners/",
  "src/app/(admin)/admin/image-manager/",
  "src/app/(admin)/admin/mountain-conditions/",
  // Messages & email hub (#5216 PR 5).
  "src/app/(admin)/admin/notifications/",
  "src/app/(admin)/admin/communications/",
  "src/app/(admin)/admin/notices/",
  "src/app/(admin)/admin/message-board/",
  "src/app/(admin)/admin/email-messages/",
  "src/app/(admin)/admin/booking-messages/",
  "src/app/(admin)/admin/notification-rules/",
  "src/app/(admin)/admin/notification-recipients/",
  // Support & system hub (#5216 PR 5).
  "src/app/(admin)/admin/health/",
  "src/app/(admin)/admin/issue-reports/",
  "src/app/(admin)/admin/stuck-states/",
  "src/app/(admin)/admin/background-jobs/",
  "src/app/(admin)/admin/email-deliverability/",
  "src/app/(admin)/admin/audit-log/",
  "src/app/(admin)/admin/ai-diagnostics/",
  "src/app/(admin)/admin/ai-assistant/",
  "src/app/(admin)/admin/ai-connections/",
  "src/app/(admin)/admin/backups/",
  "src/app/(admin)/admin/testing/",
  // Lodge hub (#5216 PR 6). `lodge/` is the kiosk page's old home; the trailing
  // slash keeps it from matching `lodges/` or `lodge-ops/`.
  "src/app/(admin)/admin/lodges/",
  "src/app/(admin)/admin/lodge/",
  "src/app/(admin)/admin/rooms-beds/",
  "src/app/(admin)/admin/hut-leaders/",
  "src/app/(admin)/admin/roster/",
  "src/app/(admin)/admin/chores/",
  "src/app/(admin)/admin/work-parties/",
  "src/app/(admin)/admin/lodge-instructions/",
  "src/app/(admin)/admin/maintenance-reports/",
  "src/app/(admin)/admin/food-orders/",
  "src/app/(admin)/admin/display/",
  "src/app/(admin)/admin/lockers/",
  "src/app/(admin)/admin/calendar/",
];

/** Every root where an unclassified `CardTitle` is never allowed. */
const FORBIDDEN_ROOTS = [...MEMBER_FACING_ROOTS, ...SWEPT_ROOTS];

/**
 * Shared member screens that live outside `MEMBER_FACING_ROOTS`, the roots
 * where an unclassified `CardTitle` is never allowed (#4951 §2): the cards
 * a member or delegate reaches from an email link, held to the same rule.
 */
const MEMBER_FACING_SHARED_FILES = [
  "src/components/member-guest-delegate-consent-card.tsx",
  "src/components/membership-cancellation-confirm-card.tsx",
  "src/components/nomination-confirm-card.tsx",
  "src/components/partner-invite-claim-card.tsx",
  // Cards that only /dashboard and /bookings/[id] render, directly under the
  // page's h1, so each is level 2 like the cards declared in those pages.
  "src/components/additional-payment-card.tsx",
  "src/components/confirm-draft-button.tsx",
  "src/components/dashboard/lodge-kiosk-card.tsx",
  "src/components/group-booking/organiser-group-booking-card.tsx",
  "src/components/message-board-card.tsx",
  "src/components/recent-news-card.tsx",
  "src/components/refund-appeal-button.tsx",
  "src/components/self-remove-from-booking-card.tsx",
  "src/components/waitlist-offer-card.tsx",
  // #5216: the member bucket #4951 left at the baseline. Every card below
  // renders directly under /bookings/[id]'s "Booking Details" h1 (the booking
  // editor's read view, the edit-booking panel that replaces it, the guest's
  // consent card and the officer's cards on the same page), so each is level
  // 2. /join/apply's card is under `src/components/website/`, a swept root.
  "src/components/admin/admin-booking-tools-card.tsx",
  "src/components/admin/booking-additional-payment-panel.tsx",
  "src/components/admin/confirm-pending-guests-button.tsx",
  "src/components/booking-editor.tsx",
  "src/components/edit-booking/account-credit-card.tsx",
  "src/components/edit-booking/admin-override-card.tsx",
  "src/components/edit-booking/change-request-card.tsx",
  "src/components/edit-booking/edit-dates-card.tsx",
  "src/components/edit-booking/edit-guests-card.tsx",
  "src/components/edit-booking/finished-stay-promo-correction-card.tsx",
  "src/components/edit-booking/price-summary-card.tsx",
  "src/components/edit-booking/promo-code-card.tsx",
  "src/components/member-guest-consent-card.tsx",
];

/**
 * Shared components the Finance sweep (#5216 PR 2) classified that live outside
 * its roots: the refund cards `/admin/finance/payments` draws, and the Xero
 * activity panel of `/admin/finance/xero/records/…` (also a tab on the member
 * page, where its compact title is not a heading).
 */
const FINANCE_SHARED_FILES = [
  "src/components/admin/automatic-refund-notices-card.tsx",
  "src/components/admin/manual-refund-task-queue.tsx",
  "src/components/admin/manual-refund-task-reopen-card.tsx",
  "src/components/admin/xero-record-activity-panel.tsx",
];

/**
 * Shared components the Bookings sweep (#5216 PR 3) classified that live
 * outside its roots: the member-guest policy card `/admin/rules/bookings-setup`
 * draws under its h1.
 */
const BOOKINGS_SHARED_FILES = ["src/components/admin/member-guest-settings-card.tsx"];

/**
 * Shared components the Membership sweep (#5216 PR 4) covers that live
 * outside its roots: the cards Committee, Family Groups, Induction, Induction
 * Settings and Subscription Lockout draw under their h1. The liability-rule
 * section was classified before the sweep and is listed so it stays so. The
 * family-group editor is also the body of the member page's "Family Group
 * Editor" dialog, where its level-3 title sits under the dialog's own level-2
 * title.
 */
const MEMBERSHIP_SHARED_FILES = [
  "src/components/admin/committee-photo-display-control.tsx",
  "src/components/admin/family-group-editor.tsx",
  "src/components/admin/induction-register-table.tsx",
  "src/components/admin/induction-settings-panel.tsx",
  "src/components/admin/induction-template-manager.tsx",
  "src/components/admin/subscription-liability-rule-section.tsx",
  "src/components/admin/subscription-lockout-settings-panel.tsx",
];

/**
 * Shared components the Website, Messages, System and admin home sweep
 * (#5216 PR 5) classified that live outside its roots: the website editors
 * Page Content, Site Banners and Site Content draw; the notice editor (the
 * notice pages' h1) and the message board's retention card; the Stuck States
 * refund cards; the dashboard's handovers card; and the hub card grid every
 * hub page draws, whose level its caller passes.
 */
const WEBSITE_MESSAGES_SYSTEM_SHARED_FILES = [
  "src/components/admin-hub-page.tsx",
  "src/components/admin/bank-refund-voids-to-answer-panel.tsx",
  "src/components/admin/card-refund-list-card.tsx",
  "src/components/admin/club-posts/club-post-retention-section.tsx",
  "src/components/admin/hut-leader-handovers-card.tsx",
  "src/components/admin/notice-editor.tsx",
  "src/components/admin/page-content-panel.tsx",
  "src/components/admin/site-banners-panel.tsx",
  "src/components/admin/site-content-panel.tsx",
];

/**
 * Shared components the Lodge sweep (#5216 PR 6) classified that live outside
 * its root: the Rooms & Beds manager (the page's h1 and its cards) with the
 * allocation-preferences card it draws, the Lodge Instructions documents, the
 * four Lodge Maintenance tabs, and the school hut-leader card on a lodge's
 * page.
 */
const LODGE_SHARED_FILES = [
  "src/components/admin/allocation-preferences-section.tsx",
  "src/components/admin/lodge-instructions-panel.tsx",
  "src/components/admin/maintenance/maintenance-qr-section.tsx",
  "src/components/admin/maintenance/maintenance-questions-section.tsx",
  "src/components/admin/maintenance/maintenance-queue-section.tsx",
  "src/components/admin/maintenance/maintenance-settings-section.tsx",
  "src/components/admin/rooms-beds-manager.tsx",
  "src/components/admin/school-hut-leader-kinds-card.tsx",
];

/** Every single file where an unclassified `CardTitle` is never allowed. */
const FORBIDDEN_FILES = [
  ...MEMBER_FACING_SHARED_FILES,
  ...FINANCE_SHARED_FILES,
  ...BOOKINGS_SHARED_FILES,
  ...MEMBERSHIP_SHARED_FILES,
  ...WEBSITE_MESSAGES_SYSTEM_SHARED_FILES,
  ...LODGE_SHARED_FILES,
];

/**
 * The number of production `CardTitle`s that still omit `headingLevel`. Only
 * ever lower it: a sweep that classifies titles sets it to the new count.
 */
const UNCLASSIFIED_BASELINE = 22;

function isForbidden(file: string) {
  return (
    [...FORBIDDEN_ROOTS, ...LEGACY_SWEPT_ROOTS].some((root) => file.startsWith(root)) ||
    FORBIDDEN_FILES.includes(file)
  );
}

function unclassifiedCardTitles(): string[] {
  const sites: string[] = [];
  for (const file of SOURCE_FILES) {
    const source = read(file);
    for (const match of source.matchAll(CARD_TITLE_OPEN)) {
      if (headingClassification(match[1] ?? "") === "omitted") {
        sites.push(`${file}:${lineOf(source, match.index)}`);
      }
    }
  }
  return sites;
}

describe("every CardTitle declares a heading level or \"none\" (#4951)", () => {
  const unclassified = unclassifiedCardTitles();

  it("no member-facing or swept CardTitle omits headingLevel", () => {
    const forbidden = unclassified.filter((site) =>
      isForbidden(site.slice(0, site.lastIndexOf(":")))
    );
    expect(
      forbidden,
      "Give each of these CardTitles a headingLevel from its page's real " +
        "outline: 1 when the card is the page's whole content and nothing else " +
        "renders an h1 in that state, 2 under an existing h1, and \"none\" when " +
        "it is not a heading at all (INV-PUB-006; docs/ARCHITECTURE.md, \"Card " +
        "titles and heading semantics\"):\n" +
        forbidden.join("\n")
    ).toEqual([]);
  });

  it("holds the unclassified count at the ratcheted baseline", () => {
    expect(
      unclassified.length,
      unclassified.length > UNCLASSIFIED_BASELINE
        ? "A new CardTitle omits headingLevel. Classify it — a level, or " +
            "\"none\" — rather than raising the baseline."
        : `CardTitles were classified — lower UNCLASSIFIED_BASELINE to ` +
            `${unclassified.length} in this file so the ratchet holds.`
    ).toBe(UNCLASSIFIED_BASELINE);
  });

  it("scans a tree that actually contains what it claims to", () => {
    // A census that silently finds nothing passes for the wrong reason.
    expect(SOURCE_FILES.length).toBeGreaterThan(100);
    for (const root of FORBIDDEN_ROOTS) {
      expect(SOURCE_FILES.some((file) => file.startsWith(root))).toBe(true);
    }
    for (const file of FORBIDDEN_FILES) {
      expect(SOURCE_FILES).toContain(file);
    }
  });

  it("forbids exactly the legacy roots the swept hubs' pages moved from", () => {
    // A legacy root holds no file, so it cannot prove itself by matching one;
    // it must instead be the old home of a page the hub registry says moved.
    // And every page a swept hub moved has its old home forbidden, so a page
    // the registry gains cannot leave its old folder open.
    const sweptHubs: readonly AdminHubInput[] = [
      FINANCE_HUB,
      BOOKINGS_HUB,
      RULES_HUB,
      MEMBERS_HUB,
      WEBSITE_HUB,
      MESSAGES_HUB,
      SYSTEM_HUB,
      LODGE_OPS_HUB,
    ];
    const movedFrom = sweptHubs
      .flatMap((hub) => hub.pages)
      .filter((page) => page.moved)
      .map((page) => `src/app/(admin)${page.oldPath}/`);
    for (const root of LEGACY_SWEPT_ROOTS) {
      expect(movedFrom.some((path) => path.startsWith(root)), root).toBe(true);
    }
    for (const path of movedFrom) {
      expect(LEGACY_SWEPT_ROOTS.some((root) => path.startsWith(root)), path).toBe(true);
    }
  });
});

describe("headingClassification reads every spelling a call site can use", () => {
  it.each([
    ["", "omitted"],
    [' className="text-sm"', "omitted"],
    [" headingLevel={1}", "heading"],
    [" headingLevel={ 2 } className=\"x\"", "heading"],
    [' headingLevel="none"', "none"],
    [' headingLevel={"none"}', "none"],
    [" headingLevel={level}", "heading"],
    [" headingLevel={undefined}", "omitted"],
    [" headingLevel={ null }", "omitted"],
    [' headingLevel="undefined"', "heading"],
  ] as const)("%j is %s", (attrs, expected) => {
    expect(headingClassification(attrs)).toBe(expected);
  });
});
