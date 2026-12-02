# File-size allowances for #5658 (#5361)

Each queue screen says a failed read with the shared AdminLoadError, in the
same list chain as the loading and empty branches it comes before. The markup
is the shared component's; what is added here is the branch and its retry.

file: src/app/(admin)/admin/membership/deletion-requests/deletion-requests-client.tsx
lines: 1490
reason: both deletion queues gain a failed-read branch with Try again beside
  their own loading and empty branches; the shared component holds the markup,
  and splitting the client is a refactor of its own.

function: src/app/(admin)/admin/membership/deletion-requests/deletion-requests-client.tsx#DeletionRequestsClient
lines: 976
reason: the self-service queue's failed-read branch has to sit in the list
  chain it guards, before its loading and empty branches.

function: src/app/(admin)/admin/membership/deletion-requests/deletion-requests-client.tsx#AdminInitiatedDeletionSection
lines: 369
reason: the admin-initiated queue's failed-read branch has to sit in the list
  chain it guards, before its loading and empty branches.

file: src/app/(admin)/admin/membership/member-applications/page.tsx
lines: 894
reason: the failed-read branch replaces the page's own alert region and sits
  in the list chain it guards; the net growth is one line.

function: src/components/admin/booking-requests/booking-approvals-panel.tsx#BookingApprovalsPanel
lines: 561
reason: the failed-read branch has to sit in the list chain it guards, before
  the panel's loading and empty branches.

function: src/components/admin/booking-requests/booking-change-requests-panel.tsx#BookingChangeRequestsPanel
lines: 564
reason: the failed-read branch has to sit in the list chain it guards, before
  the panel's loading and empty branches.
