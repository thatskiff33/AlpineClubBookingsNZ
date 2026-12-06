# File-size allowances for #5748

Each of these grows by the one import, or the one `useClubFormat()` line, a
form needs before its amount label or refusal can name the club's currency.

file: src/app/(admin)/admin/finance/refund-requests/page.tsx
lines: 1051
reason: one import of the shared amount-label helper, so "Refund Amount" names
  the club's currency instead of "$"; splitting a 1,050-line page for a
  one-line wording change would be a refactor of its own.

file: src/app/(admin)/admin/membership/member-applications/_components/approval-mapping-panel.tsx
lines: 741
reason: two imports and one hook line so "Amount override" names the club's
  currency; the label sits inside the joining-fee block this panel already
  owns, and lifting that block out is a separate change.

function: src/app/(admin)/admin/membership/member-applications/_components/approval-mapping-panel.tsx#ApprovalMappingPanel
lines: 623
reason: the one `useClubFormat()` line the label above needs; a hook has to
  be called in the component that renders the label.

function: src/app/(admin)/admin/lodge-ops/lodges/_components/other-lodges-panel.tsx#OtherLodgesPanel
lines: 616
reason: the one `useClubFormat()` line that lets the save refusal for a rate
  be written in the club's currency; the refusal is raised in this
  component's own submit handler.

file: src/app/(admin)/admin/finance/payments/page.tsx
lines: 1423
reason: one import of the shared amount-label helper, so the three gross-amount
  filter boxes name the club's currency (review of #5754); splitting a
  1,420-line page for a one-line label change would be a refactor of its own.
