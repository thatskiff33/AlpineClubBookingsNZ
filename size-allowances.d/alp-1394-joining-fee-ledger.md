# Size allowances for ALP-1394

file: src/lib/member-lifecycle-actions.ts
lines: 1758
reason: one entry in the list of what blocks a member's deletion, for the new table's RESTRICT key, and the line that deletes an exempt record with its member; the list is one rule and splitting it would hide an entry.

function: src/lib/member-merge.ts#executeMemberMerge
lines: 880
reason: two calls, each at its place in the merge's lock and move order; what they do is in member-merge-joining-fee.ts.

function: src/lib/member-lifecycle-actions.ts#reviewMemberDeleteRequest
lines: 321
reason: one statement, which must run beside the member's own delete, in its transaction and straight before it.
