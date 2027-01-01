# Size allowances for ALP-1394

function: src/lib/member-merge.ts#executeMemberMerge
lines: 886
reason: two calls with their place in the lock order, the fee rows' lock beside the charges' and the repair before the moves; what they do is in joining-fee-invoice.ts.

function: src/lib/nomination.ts#approveMemberApplication
lines: 1122
reason: one call answers with the fee as charged and one field carries a refusal out to the warnings; the rule is in joining-fee-charge.ts.
