# Size allowances for #5451 and #5458

The three admin lists read the club's stored role-default membership types
once per request and hand them to the shared liability helpers, so each list's
growth is that one read and the argument that carries it. Splitting it out
would separate the read from the settings it is judged with. The billing route
maps a lost wait on the season key to a 503 around exactly the two calls whose
transaction rolled back whole; a shared catch would also cover the enqueue that
runs after charges commit.

file: src/app/api/admin/members/export/route.ts
lines: 535
reason: loads the stored role-default types beside the liability settings and
  passes them to the SQL filter and the per-row status.

function: src/app/api/admin/members/export/route.ts#GET
lines: 473
reason: loads the stored role-default types beside the liability settings and
  passes them to the SQL filter and the per-row status.

file: src/app/api/admin/subscriptions/route.ts
lines: 371
reason: loads the stored role-default types beside the liability settings for
  the SQL filter and the per-row flag and note.

file: src/lib/admin-members-service.ts
lines: 1671
reason: the members list loads the stored role-default types beside the
  liability settings and passes them to the SQL filter and the per-row status.

function: src/lib/admin-members-service.ts#listAdminMembers
lines: 934
reason: the members list loads the stored role-default types beside the
  liability settings and passes them to the SQL filter and the per-row status.

file: src/app/api/admin/subscription-billing/route.ts
lines: 399
reason: answers a refresh or confirm whose season-key transaction rolled back
  with a 503, scoped to those two calls so the post-commit enqueue keeps its
  own handling.
