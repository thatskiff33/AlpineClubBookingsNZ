# Size allowances for #5476 (Xero contact grouping by subscription category)

file: src/app/(admin)/admin/finance/xero/member-grouping/page.tsx
lines: 726
reason: the new card is its own component under _components; what stays in
  the page is its one-line mount, the two optional config fields it reads,
  the dry-run row naming a planned category add, and the rule picker leaving
  out groups a category uses. Each belongs beside the page's existing config
  type, rule picker and diff rows it extends.

function: src/app/(admin)/admin/finance/xero/member-grouping/page.tsx#XeroMemberGroupingPage
lines: 590
reason: the same mount, rule-picker filter and dry-run row as above, inside
  the page component's single render; splitting that render is a page
  refactor outside this change.

file: src/app/api/admin/xero/member-grouping/route.ts
lines: 419
reason: the two new actions' request schemas, the categories and mappings in
  the one config read every action answers with, and the cross-axis refusal
  on create-rule and update-rule. The edit logic itself lives in
  src/lib/xero-category-group-admin.ts; the route only parses and dispatches.

file: src/lib/xero-member-grouping-resync.ts
lines: 863
reason: the dry run, its fingerprint and planned digest, the category-group count, and the bulk re-sync
  short-circuit all live here and each must see the category axis; the
  additions are the batch category read, the merged plan, two additive diff
  fields and the byte-compatibility guards that keep existing dry runs valid.
  The category resolver itself is in src/lib/xero-category-grouping.ts.
