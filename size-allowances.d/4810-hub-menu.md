# File-size allowances for #4810

The hub-root admission rule, and the two sidebar edits this issue is allowed
to make, both sit in files that were already over the domain-module budget.

file: src/components/admin-sidebar.tsx
lines: 1014
reason: the palette's landing entries and the hub-menu call are the only
  edits this issue may make in the sidebar, and another lane owns the Full
  Admin flags in the same file. Lifting the search index out would move code
  this change is not allowed to move.

file: src/lib/admin-permissions.ts
lines: 783
reason: a hub root is an exception inside the one path-admission function,
  and a path under that root which is not a page stays on the same function.
  The #2984 exclusion (a named any-admin page, or a finance page in another
  hub, does not open that hub) stays in the same function. Moving the
  exception out is how the fee-console rule drifted when it was written in
  two places.
