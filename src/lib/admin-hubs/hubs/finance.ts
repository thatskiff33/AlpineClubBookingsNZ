import { defineHub, hubRoot } from "../define";

/** Finance. */
export const FINANCE_HUB = defineHub({
  key: "finance",
  label: "Finance",
  prefix: "finance",
  pages: [
    {
      id: "finance-landing",
      label: "Finance",
      oldPath: hubRoot("finance"),
      area: "overview",
      kind: "landing",
      landing: true,
      moved: false,
    },
    {
      id: "payments",
      label: "Payments",
      oldPath: "/admin/payments",
      area: "finance",
      keywords: ["stripe", "transactions", "receipts"],
      moved: true,
    },
    {
      id: "internet-banking",
      label: "Internet Banking",
      oldPath: "/admin/internet-banking",
      area: "finance",
      flags: ["xeroIntegration", "internetBankingPayments"],
      moved: true,
    },
    {
      id: "refund-requests",
      label: "Refunds & Credits",
      keywords: ["refund appeals", "pending review queue"],
      oldPath: "/admin/refund-requests",
      area: "finance",
      moved: true,
    },
    {
      id: "subscriptions",
      label: "Subscriptions",
      oldPath: "/admin/subscriptions",
      area: "finance",
      moved: true,
    },
    {
      id: "reports",
      label: "Reports",
      oldPath: "/admin/reports",
      area: "finance",
      keywords: ["statements", "export", "analytics", "revenue"],
      moved: true,
    },
    {
      // ALP-757: the club's GST registration history. Not gated on Xero: the
      // journal and the app's own booking invoice read it with Xero off too.
      // finance:view reads; changing it is Full Admin, enforced in its route.
      id: "gst",
      label: "GST",
      oldPath: "/admin/gst",
      area: "finance",
      keywords: ["tax", "gst registration", "returns", "accounting basis"],
      moved: true,
    },
    {
      id: "xero",
      label: "Xero Sync",
      oldPath: "/admin/xero",
      area: "finance",
      flags: ["xeroIntegration"],
      keywords: ["accounting", "invoices", "reconcile"],
      moved: true,
    },
    {
      id: "xero-member-grouping",
      label: "Xero Member Grouping",
      oldPath: "/admin/xero/member-grouping",
      area: "finance",
      flags: ["xeroIntegration"],
      moved: true,
    },
    {
      // #5204: unallocated overpayments and prepayments in Xero.
      id: "xero-unallocated-payments",
      label: "Xero Unallocated Payments",
      oldPath: "/admin/xero/unallocated-payments",
      area: "finance",
      flags: ["xeroIntegration"],
      keywords: ["overpayments", "prepayments", "unallocated", "credit"],
      moved: true,
    },
    {
      id: "xero-record",
      label: "Xero Record",
      oldPath: "/admin/xero/records/[localModel]/[localId]",
      area: "finance",
      flags: ["xeroIntegration"],
      kind: "detail",
      moved: true,
    },
    {
      id: "xero-setup",
      label: "Xero Setup",
      oldPath: "/admin/xero/setup",
      area: "finance",
      flags: ["xeroIntegration"],
      moved: true,
    },
  ],
});
