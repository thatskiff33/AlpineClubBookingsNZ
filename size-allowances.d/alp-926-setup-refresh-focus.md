# Function-length allowance for ALP-926

Setup's Refresh must hand keyboard focus back after the reload that disables it
(#5442). That costs the component two lines: the shared `useActionFocusReturn`
hook and the `capture()` call, with the comment shortened to absorb the rest.
Splitting the Setup page component is a refactor of its own and no clearer.

function: src/app/(admin)/admin/settings/setup/setup-page-client.tsx#SetupPageClient
lines: 456
reason: two lines to return focus to Refresh after its reload (#5442); splitting
  the component to avoid them would be a separate refactor.
