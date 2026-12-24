import { defineHub, hubRoot } from "../define";

/**
 * Help & system. The owner placed `ai-assistant` here on 11 Nov 2026 (decision
 * pop-up in the independent review session, recorded on #4468), and put the
 * four setup wizards in Club settings beside Integrations.
 */
export const SYSTEM_HUB = defineHub({
  key: "system",
  label: "Help & system",
  prefix: "system",
  pages: [
    {
      id: "system-landing",
      label: "Help & system",
      oldPath: hubRoot("system"),
      area: "overview",
      kind: "landing",
      landing: true,
      moved: false,
    },
    {
      // S1 (#4796): its integration readiness section is what was
      // `/admin/setup/integrations`, which was `support` too.
      id: "health",
      label: "System Health",
      oldPath: "/admin/health",
      area: "support",
      anchors: ["integration-readiness"],
      keywords: ["status", "diagnostics", "uptime", "monitoring"],
      moved: true,
    },
    {
      id: "issue-reports",
      label: "Issue Reports",
      oldPath: "/admin/issue-reports",
      area: "support",
      moved: true,
    },
    {
      id: "stuck-states",
      label: "Stuck States",
      oldPath: "/admin/stuck-states",
      area: "support",
      // The voided bank refund notes panel (#4162) and the voided card refund
      // notes panel (#6010), each linked from its stuck-state row, and the rows that name their bookings on this page (#4959).
      anchors: [
        "bank-refund-voids",
        "card-refund-voids",
        "payment-group-settlement-refund-unexecuted",
        "payment-cancelled-refund-unrecorded",
        "payment-recovery-exhausted",
        "payment-group-settlement-stale",
        "booking-unnamed-placeholder-guests",
        "payment-booking-money-census-drift",
        "payment-booking-money-census-known",
        "payment-negative-credit-balances",
        "payment-orphaned-applied-credit",
      ],
      moved: true,
    },
    {
      id: "background-jobs",
      label: "Background Jobs",
      oldPath: "/admin/background-jobs",
      area: "support",
      moved: true,
    },
    {
      id: "email-deliverability",
      label: "Email Deliverability",
      oldPath: "/admin/email-deliverability",
      area: "support",
      moved: true,
    },
    {
      id: "audit-log",
      label: "Audit Log",
      oldPath: "/admin/audit-log",
      area: "support",
      keywords: ["history", "activity", "changes", "trail"],
      moved: true,
    },
    {
      id: "ai-diagnostics",
      label: "AI Diagnostics",
      oldPath: "/admin/ai-diagnostics",
      area: "overview",
      admission: "any-admin",
      flags: ["aiDiagnostics"],
      // The sections a refusal or a status item links straight to (ALP-947); the
      // page carries these ids, and `DIAGNOSTICS_PAGE_ANCHORS` names them.
      anchors: ["diagnostics-key", "diagnostics-budget"],
      keywords: [
        "diagnose", "investigate", "why", "blocked", "evidence", "troubleshoot",
        "explain",
      ],
      moved: true,
    },
    {
      id: "ai-assistant",
      label: "AI help assistant",
      oldPath: "/admin/ai-assistant",
      area: "support",
      flags: ["aiAssistant"],
      keywords: ["ai", "assistant", "anthropic", "llm", "help", "spend cap"],
      moved: true,
    },
    {
      // ALP-653: who may connect an AI app, and every connection in the club.
      id: "ai-connections",
      label: "AI app connections",
      oldPath: "/admin/ai-connections",
      area: "support",
      flags: ["mcpServer"],
      keywords: [
        "mcp", "claude", "chatgpt", "connector", "connected apps", "ai", "oauth",
      ],
      moved: true,
    },
    {
      id: "backups",
      label: "Database Backups",
      oldPath: "/admin/backups",
      area: "support",
      keywords: ["backup", "s3", "restore", "disaster recovery", "pg_dump"],
      moved: true,
    },
    {
      id: "backups-setup",
      label: "Backup Setup",
      keywords: ["database backup setup"],
      oldPath: "/admin/backups/setup",
      area: "support",
      moved: true,
    },
    {
      // Test-only route-error probe (#4467); 404 in production.
      id: "testing-route-error",
      label: "Route Error Probe",
      oldPath: "/admin/testing/route-error",
      area: "overview",
      kind: "test",
      moved: true,
    },
  ],
});
