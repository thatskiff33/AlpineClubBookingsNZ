# Size allowance for #5501 (the issue-report alert's page title line)

file: src/lib/email-message-token-contract.ts
lines: 736
reason: the two declarations that turn the dangling-line guard on for the
  issue-report alert's {{pageTitleLine}} and {{pageTitle}} belong in the two
  hand-maintained tables beside every other template's entry; a table split
  across files is the drift those tables exist to prevent.
