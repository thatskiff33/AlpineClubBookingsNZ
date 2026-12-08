import { defineHub, hubRoot } from "../define";

/**
 * Members. The prefix is not `members`: `/admin/members` is already the Members
 * page and a `membership`-area route prefix, and `/admin/members/[id]` would sit
 * under the hub prefix (see the prefix census).
 */
export const MEMBERS_HUB = defineHub({
  key: "members",
  label: "Members",
  prefix: "membership",
  pages: [
    {
      id: "members-landing",
      label: "Members",
      oldPath: hubRoot("membership"),
      area: "overview",
      kind: "landing",
      landing: true,
      moved: false,
    },
    {
      id: "members",
      label: "Members",
      oldPath: "/admin/members",
      area: "membership",
      keywords: ["users", "people", "contacts", "membership"],
      moved: true,
    },
    {
      id: "member-detail",
      label: "Member",
      oldPath: "/admin/members/[id]",
      area: "membership",
      kind: "detail",
      moved: true,
    },
    {
      id: "member-merge",
      label: "Merge Member",
      oldPath: "/admin/members/[id]/merge",
      area: "membership",
      kind: "detail",
      moved: true,
    },
    {
      id: "member-applications",
      label: "Applications",
      keywords: ["member applications"],
      oldPath: "/admin/member-applications",
      area: "membership",
      moved: true,
    },
    {
      // S1 (#4796): the settings tab holds what was
      // `/admin/membership-cancellation` and `/admin/setup/cancellation`.
      id: "membership-cancellations",
      label: "Cancellation Requests",
      keywords: ["membership cancellations"],
      oldPath: "/admin/membership-cancellations",
      area: "membership",
      tabs: ["requests", "settings"],
      moved: true,
    },
    {
      // S1 (#4796): the suggestions tab is what was `/admin/family-suggestions`.
      id: "family-groups",
      label: "Family Groups",
      oldPath: "/admin/family-groups",
      area: "membership",
      tabs: ["groups", "suggestions"],
      // "Family Suggestions" is the palette's own entry for the retired page.
      keywords: ["suggested families"],
      moved: true,
    },
    {
      id: "induction",
      label: "Induction",
      keywords: ["induction register"],
      oldPath: "/admin/induction",
      area: "membership",
      flags: ["induction"],
      moved: true,
    },
    {
      id: "induction-print",
      label: "Print Induction",
      oldPath: "/admin/induction/[id]/print",
      area: "membership",
      flags: ["induction"],
      kind: "print",
      moved: true,
    },
    {
      id: "induction-settings",
      label: "Induction Settings",
      oldPath: "/admin/induction/settings",
      area: "membership",
      flags: ["induction"],
      moved: true,
    },
    {
      id: "deletion-requests",
      label: "Deletion Requests",
      oldPath: "/admin/deletion-requests",
      area: "membership",
      moved: true,
    },
    {
      id: "committee",
      label: "Committee",
      oldPath: "/admin/committee",
      area: "membership",
      moved: true,
    },
    {
      id: "membership-setup",
      label: "Membership & Members",
      oldPath: "/admin/membership-setup",
      area: "membership",
      moved: true,
    },
    {
      id: "membership-types",
      label: "Membership Types",
      oldPath: "/admin/membership-types",
      area: "membership",
      moved: true,
    },
    {
      id: "member-fields",
      label: "Member Fields",
      oldPath: "/admin/member-fields",
      area: "membership",
      moved: true,
    },
    {
      // #4581: the area of its API, /api/admin/membership-lockout-settings. It
      // was support, so a Membership Officer could call the API but not open
      // the page; the panel hides its finance and bookings sections from a
      // viewer whose matrix lacks them.
      id: "subscription-lockout",
      label: "Subscription Lockout",
      keywords: ["subscription lockout settings"],
      oldPath: "/admin/subscription-lockout",
      area: "membership",
      moved: true,
    },
    {
      // Subscription categories (#4496): a second billing axis alongside
      // membership type, so it sits beside membership-types.
      id: "subscription-categories",
      label: "Subscription Categories",
      oldPath: "/admin/subscription-categories",
      area: "membership",
      keywords: ["category", "billing", "flat fee", "couple", "family rate"],
      moved: true,
    },
  ],
});
