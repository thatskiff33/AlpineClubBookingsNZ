# File-size allowance for #5858

The status badge's "was a payment taken?" answer became a required input
(ALP-941), so diagnostics hands it the one rule's answer. The finance payments
page and its list service needed no allowance: the page's badge call moved into
`getPaymentListRowDisplayStatus`, and both are shorter than on main.

file: src/lib/diagnostics/tools/packs/finance-evidence.ts
lines: 852
reason: five lines, two imports, two booking columns on the select this
  module owns and the one argument that passes the rule's answer to the badge.
  The capture evidence costs no line (it replaces `source: true`). Splitting is
  worse here: the selects sit beside the single reads they feed so a reviewer
  can see each read is made once, and moving two columns or one argument to
  another file would hide that for no gain.
