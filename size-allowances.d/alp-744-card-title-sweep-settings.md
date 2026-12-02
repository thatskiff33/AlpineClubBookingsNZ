# File-size allowances for #5216 (Club settings and setup card titles)

file: src/app/(admin)/admin/config-transfer/page.tsx
lines: 659
reason: the page's not-a-Full-Admin state had no h1; a visually hidden one is
  one line inside that state's existing box. Splitting the page is a refactor
  of its own, out of scope for a heading sweep.

function: src/app/(admin)/admin/config-transfer/page.tsx#ConfigTransferPage
lines: 568
reason: the same one-line hidden h1, inside the early return for an officer
  who is not a Full Admin. Splitting the 567-line function is a refactor of
  its own, out of scope for a heading sweep.
