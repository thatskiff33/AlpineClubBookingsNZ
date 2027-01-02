# File-size allowance for ALP-1295

file: src/lib/xero-record-activity.ts
lines: 829
reason: one import and one field. The activity panel shows the same failure words as the
  operations list, so its rows carry the same answer, `createMayBeInXero`, which lives in
  its own module. Splitting this read for two lines would hide that.
