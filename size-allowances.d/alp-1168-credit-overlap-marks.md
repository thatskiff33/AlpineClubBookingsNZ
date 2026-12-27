# File-size allowances for ALP-1168 (#5682, marks that an overlap was sorted in Xero)

A credit adjustment request now records the officer who withdrew a mark
(`overlapWithdrawnById`). A member who did that cannot be deleted, like one who
asked for or reviewed a request.

file: src/lib/member-lifecycle-actions.ts
lines: 1752
reason: one more clause in the existing list of request columns that block a
  member's deletion. The list is one query; the clause belongs in it and
  nowhere else, so there is nothing to split out.
