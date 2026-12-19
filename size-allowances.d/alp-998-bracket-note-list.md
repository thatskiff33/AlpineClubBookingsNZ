# File-size allowances for ALP-998 (a bracketed note holding " | " named whole)

file: src/lib/email-message-token-contract.ts
lines: 739
reason: the three added lines are the type guard 1 now returns, its notes as a
  list, which must sit beside `TemplateFinding` it is built from and the guard
  that returns it; moving guard 1 out of the token contract is a split of its
  own, not part of this fix.
