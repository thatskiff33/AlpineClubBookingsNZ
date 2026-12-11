# File-size allowances for #5518

The bounce mailbox sign-in's callback is a GET that stores a secret, so the
route map must gate it at `support: edit`, as it gates Xero's OAuth callback at
`finance: edit`. That is one more entry in the one list of such routes.

file: src/lib/admin-permissions.ts
lines: 823
reason: one entry and its one-line note in EDIT_ON_GET_PREFIXES, the single
  list of admin GETs the route map gates at edit, plus the import of the
  callback path constant the entry names, so the route map and the sign-in
  cannot name different paths; a second list elsewhere would let the two
  disagree about which GETs write.
