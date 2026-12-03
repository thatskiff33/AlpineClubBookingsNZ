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

file: src/app/(admin)/admin/membership/membership-cancellations/page.tsx
lines: 1318
reason: the cancellation and archive queues each gain a failed-read branch with
  Try again beside their own loading and empty branches, so one queue's read
  no longer clears the other's error; the shared component holds the markup,
  and splitting the page is a refactor of its own.

function: src/app/(admin)/admin/membership/membership-cancellations/page.tsx#MembershipCancellationRequests
lines: 955
reason: each queue's failed-read branch has to sit in the list chain it
  guards, before its loading and empty branches.

function: src/components/admin/booking-requests/booking-approvals-panel.tsx#BookingApprovalsPanel
lines: 561
reason: the failed-read branch has to sit in the list chain it guards, before
  the panel's loading and empty branches.

function: src/components/admin/booking-requests/booking-change-requests-panel.tsx#BookingChangeRequestsPanel
lines: 564
reason: the failed-read branch has to sit in the list chain it guards, before
  the panel's loading and empty branches.

file: src/app/(admin)/admin/membership/member-applications/page.tsx
lines: 897
reason: the failed-read branch replaces the page's own alert region and sits in
  the list chain it guards, and the pending count is shown only while a read
  stands; splitting the page is a refactor of its own.

function: src/app/(admin)/admin/membership/member-applications/page.tsx#MemberApplicationsPage
lines: 724
reason: the failed-read branch and the gated pending count belong inside the
  page's own render, beside the list chain they guard.
