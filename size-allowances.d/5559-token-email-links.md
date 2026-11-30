# File-size allowances for #5559 (single-use email links)

The link building, the token-link table, the legacy-form upgrade and the
set-aside rule live in a new file, `src/lib/email-token-links.ts`. What lands in
these already-oversized files is only where each one meets that rule.

file: src/lib/email-message-renderer.ts
lines: 1037
reason: the editor's validator gains the stand-alone link check, and the send
  path gains the settings pass and the set-aside of an unsafe saved template,
  which reads the rich body after the same sanitising pass the renderer uses.
  Both have to sit beside `validateEmailTemplateContent` and
  `prepareEmailMessage`, which they extend; a separate module would import the
  renderer and be imported by it.

file: src/components/admin/email-settings/email-message-settings-panel.tsx
lines: 1016
reason: one sentence in `staleContentSentences` telling the officer a saved
  copy is not being sent; it belongs with the other stale-content sentences.

file: src/app/api/admin/email-templates/route.ts
lines: 670
reason: the stored overrides are read through the legacy-form upgrade, and the
  stale-content reasons gain the set-aside flag; both extend logic already in
  this handler.

function: src/app/api/admin/email-templates/route.ts#GET
lines: 342
reason: one more stale-content reason in the existing list, computed by the
  shared `tokenLinkOverrideProblems` so the editor and the send path agree.
