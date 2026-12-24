# File-size allowances for alp-946 (AI Diagnostics: who an event was recorded against, and email delivery)

The six new entries live in two new pack modules (`packs/audit-actor.ts`,
`packs/email-delivery.ts`), and the exemption, its checks and the gate's own
decision live in `tools/personal-detail.ts`. What is left is what each existing
declaration and gate needs to say where it is enforced.

file: src/lib/diagnostics/tools/define.ts
lines: 1059
reason: the spec and the built entry each need the new `personalReadExemption`
  field beside the consent fields it qualifies, and the definer has to call the
  new check; the check and its explanation are in `personal-detail.ts`.

file: src/lib/diagnostics/tools/invoke.ts
lines: 1179
reason: gate 4b gains one branch that asks `exemptPersonalReadRefusal`, and step 11
  one call that counts what an exempt read returned; each has to sit at its own
  gate, and both decisions live in `personal-detail.ts`.

function: src/lib/diagnostics/tools/invoke.ts#invokeDiagnosticsTool
lines: 708
reason: the same growth as the file's; the gate order is the contract the
  executor's tests pin, and the decision itself was moved out.

file: src/lib/diagnostics/tools/provision-role.ts
lines: 1266
reason: the allowlist is one reviewed list, and each grant is argued for in the
  paragraph above it; a second file would split the list from its reasons.

file: src/lib/diagnostics/tools/types.ts
lines: 778
reason: one new member of the closed refusal list, its operator sentence, and
  the audit row's field comments, all beside the values they document.

file: src/lib/member-email-inheritance.ts
lines: 1089
reason: one import, so that the `system:` prefix has a single home; the constant
  that uses it now takes two lines.
