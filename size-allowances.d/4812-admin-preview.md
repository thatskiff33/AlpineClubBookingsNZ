# File-size allowance for the view-only role preview

file: src/lib/admin-permissions.ts
lines: 820
reason: The preview write test and the exact control-path exemption have to
  sit beside methodRequiresEdit and EDIT_ON_GET_PREFIXES, which stay private
  to this module. Moving them would copy those prefixes or export them, and
  either one lets the two classifiers drift.
