import { defineHub, hubRoot } from "../define";

/**
 * Club settings. The four setup wizards (`stripe`, `google`, `alpine-server`,
 * `video-meetings`) sit beside Integrations: the owner placed them here on
 * 11 Nov 2026 (decision pop-up in the independent review session, recorded on
 * #4468), and put the AI help assistant in Help & system.
 *
 * C12 part 1 (#4809) moved `setup` (with `finance` and `foundations`) and the
 * four wizards under `/admin/settings`; part 2 (#4809) moved the other nine
 * pages (`modules`, `security`, `access-roles`, `privacy-retention`,
 * `club-time`, `club-format`, `environment`, `config-transfer`,
 * `integrations`), so every page of this hub but its landing has moved.
 *
 * `setup` holds only this hub's pages since S1 (#4796) retired the three that
 * belonged to other hubs (`setup/booking-rules`, `setup/cancellation`,
 * `setup/integrations`; `retired.ts`), so its directory moves in one `git mv`.
 * The registry suite still refuses a moved page with an unmoved page beneath it.
 */
export const SETTINGS_HUB = defineHub({
  key: "settings",
  label: "Club settings",
  prefix: "settings",
  pages: [
    {
      id: "settings-landing",
      label: "Club settings",
      oldPath: hubRoot("settings"),
      area: "overview",
      kind: "landing",
      landing: true,
      moved: false,
    },
    {
      id: "setup",
      label: "Setup",
      keywords: ["setup wizard", "setup checklist"],
      oldPath: "/admin/setup",
      area: "support",
      moved: true,
    },
    {
      id: "setup-finance",
      label: "Finance Setup",
      oldPath: "/admin/setup/finance",
      area: "finance",
      moved: true,
    },
    {
      id: "setup-foundations",
      label: "Foundations Setup",
      keywords: ["initial setup"],
      oldPath: "/admin/setup/foundations",
      area: "support",
      moved: true,
    },
    {
      id: "modules",
      label: "Modules",
      oldPath: "/admin/modules",
      area: "support",
      moved: true,
    },
    {
      // Login & Security (epic #2030, #2033): system configuration, like Modules.
      id: "security",
      label: "Login & Security",
      oldPath: "/admin/security",
      area: "support",
      keywords: ["password", "2fa", "two-factor", "sign-in", "magic link"],
      moved: true,
    },
    {
      id: "access-roles",
      label: "Access Roles",
      oldPath: "/admin/access-roles",
      area: "support",
      fullAdminOnly: true,
      keywords: ["permissions", "rbac", "staff roles", "admin roles"],
      moved: true,
    },
    {
      id: "privacy-retention",
      label: "Privacy & Retention",
      oldPath: "/admin/privacy-retention",
      area: "support",
      keywords: ["privacy", "retention", "anonymise", "replay", "pruning"],
      moved: true,
    },
    {
      // The one persisted IANA club timezone (CT-1 #2989, epic #2988).
      // Full Admin only: the route enforces that, and the menu reads this flag.
      id: "club-time",
      label: "Club Time Zone",
      oldPath: "/admin/club-time",
      area: "support",
      fullAdminOnly: true,
      keywords: [
        "timezone", "time zone", "clock", "daylight saving", "dst", "iana",
        "utc offset", "nzst", "nzdt",
      ],
      moved: true,
    },
    {
      id: "club-format",
      label: "Club Currency & Locale",
      oldPath: "/admin/club-format",
      area: "support",
      admission: "any-admin",
      keywords: [
        "currency", "dollars", "nzd", "money format", "locale", "language tag",
        "number format", "date format",
      ],
      moved: true,
    },
    {
      // Is this the club's live site or a copy (ENV-SAFETY 1 #3034, epic
      // #2986)? Full Admin only: the route enforces that, and the menu reads this flag.
      id: "environment",
      label: "Environment Safety",
      oldPath: "/admin/environment",
      area: "support",
      fullAdminOnly: true,
      keywords: [
        "production", "non-production", "staging", "test site", "copy", "live site",
        "environment", "safe mode",
      ],
      moved: true,
    },
    {
      id: "config-transfer",
      label: "Export & Import",
      oldPath: "/admin/config-transfer",
      area: "support",
      fullAdminOnly: true,
      keywords: ["configuration export & import", "backup", "migration", "config transfer", "restore"],
      moved: true,
    },
    {
      id: "integrations",
      label: "Integrations",
      oldPath: "/admin/integrations",
      area: "finance",
      // Google Analytics has no page of its own (#2573 put it in a dialog here),
      // so its words ride on this page; "analytics" alone also finds Reports.
      keywords: [
        "api", "connections", "third-party", "webhooks", "google analytics",
        "analytics", "ga4",
      ],
      moved: true,
    },
    {
      id: "stripe-setup",
      label: "Stripe Setup",
      oldPath: "/admin/stripe/setup",
      area: "finance",
      moved: true,
    },
    {
      // On the Integrations hub (finance), like Xero and Stripe (#2087). NOT
      // gated by googleLogin: setup and verify must work while it is still off.
      id: "google-setup",
      label: "Google Sign-in Setup",
      oldPath: "/admin/google/setup",
      area: "finance",
      moved: true,
    },
    {
      id: "alpine-server-setup",
      label: "Alpine Central Server Setup",
      oldPath: "/admin/alpine-server/setup",
      area: "finance",
      flags: ["alpineCentralServer"],
      moved: true,
    },
    {
      // MiroTalk setup (#2940), finance like the other integrations; its API is
      // under /api/admin/integrations. No module gate: there is no module to
      // turn off, and the page is where the club sets what was env-only.
      id: "video-meetings-setup",
      label: "Video Meetings Setup",
      oldPath: "/admin/video-meetings/setup",
      area: "finance",
      moved: true,
    },
  ],
});
