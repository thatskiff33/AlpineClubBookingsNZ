# File-size allowances for ALP-1269 (the waitlist offers only the nights left)

The rule, its wording, the setting, the accept checks and the officer's
force-confirm are new modules of their own, and `waitlist.ts` is shorter than it
was. What is left below is one shared table's own entry.

file: src/lib/email-message-token-contract.ts
lines: 741
reason: one entry and its comment in the single table of tokens that may be empty;
  a second table would split the contract.
