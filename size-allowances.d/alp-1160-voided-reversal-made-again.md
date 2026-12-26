# File-size allowances for ALP-1160

file: src/lib/xero-hardening-report.ts
lines: 1165
reason: one import line. The advice itself lives in `xero-resolve-reversal-copy.ts`
  with the button it names; the report only quotes it.

file: src/lib/xero-refund-note-link-repair.ts
lines: 926
reason: the same import line, for the same sentence in the repair's own reason.

file: src/lib/xero-sync.ts
lines: 1185
reason: `replacedByHand` on `completeXeroSyncOperation`, asked before the outcome is
  written and by the late write's trace. It has to be read on this write's own
  transaction, so the caller cannot decide it. How it is asked is in `xero-operation-outcome-guard.ts`.
