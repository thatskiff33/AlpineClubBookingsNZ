# Function-length allowance for ALP-927

Setup's Test email, Acknowledge, Skip, Reopen and Mark Setup Complete must hand
keyboard focus back after the request that disables them (#5442), as Refresh
does since ALP-926. That costs the component three `useActionFocusReturn`
instances with their comment, a `capture()` and `release()` per action, and the
check card's group name and return-focus region (with a comment saying why it
is a group, not a landmark).
Splitting the Setup page component is a refactor of its own and no clearer.

function: src/app/(admin)/admin/settings/setup/setup-page-client.tsx#SetupPageClient
lines: 480
reason: focus return for five disabled-while-busy actions and a named check card
  (#5442); splitting the component to avoid them would be a separate refactor.
