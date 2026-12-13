# File-size allowances for ALP-896

Naming an admin page in a message needs one import line, `import { adminMenuPath } from "@/lib/admin-menu-path"`, in each file below. That is the whole growth: one line each. Splitting a large module to avoid one import line would be a refactor of its own and no clearer.

file: src/app/(admin)/admin/lodge-ops/display/setup/display-wizard-steps.tsx
lines: 1460
reason: one import line for adminMenuPath, which builds the admin menu direction
  this file gives; the file otherwise does not change in length.

file: src/app/(lodge)/lodge/kiosk/page.tsx
lines: 1426
reason: one import line for adminMenuPath, which builds the admin menu direction
  this file gives; the file otherwise does not change in length.

file: src/app/api/bookings/[id]/waitlist-confirm/route.ts
lines: 612
reason: one import line for adminMenuPath, which builds the admin menu direction
  this file gives; the file otherwise does not change in length.

file: src/components/admin/email-settings/email-message-settings-panel.tsx
lines: 1017
reason: one import line for adminMenuPath, which builds the admin menu direction
  this file gives; the file otherwise does not change in length.

file: src/instrumentation.node.ts
lines: 1725
reason: one import line for adminMenuPath, which builds the admin menu direction
  this file gives; the file otherwise does not change in length.

file: src/lib/admin-cron-health.ts
lines: 981
reason: one import line for adminMenuPath, which builds the admin menu direction
  this file gives; the file otherwise does not change in length.

file: src/lib/backup.ts
lines: 731
reason: one import line for adminMenuPath, which builds the admin menu direction
  this file gives; the file otherwise does not change in length.

file: src/lib/diagnostics/tools/packs/booking-records.ts
lines: 1428
reason: one import line for adminMenuPath, which builds the admin menu direction
  this file gives; the file otherwise does not change in length.

file: src/lib/diagnostics/tools/packs/finance-records.ts
lines: 1169
reason: one import line for adminMenuPath, which builds the admin menu direction
  this file gives; the file otherwise does not change in length.

file: src/lib/diagnostics/tools/packs/membership-records.ts
lines: 1157
reason: one import line for adminMenuPath, which builds the admin menu direction
  this file gives; the file otherwise does not change in length.

file: src/lib/setup-readiness.ts
lines: 2086
reason: one import line for adminMenuPath, which builds the admin menu direction
  this file gives; the file otherwise does not change in length.

file: src/lib/xero-contact-create-recovery.ts
lines: 826
reason: one import line for adminMenuPath, which builds the admin menu direction
  this file gives; the file otherwise does not change in length.
