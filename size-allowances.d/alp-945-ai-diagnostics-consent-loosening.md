# File-size allowances for alp-945 (AI Diagnostics: selection as consent, conversation ticks, exact-search join)

The new rules themselves live in their own modules: `consent-copy.ts` (the one
home of every control label) and `tools/personal-detail.ts` (the personal-details
class, the search-hit declaration and the one function that reads the class,
moved out of `define.ts` and `types.ts`). The panel's subject row and consent
tick were lifted out of `DiagnosticsView` into their own components, so that
function is shorter than it was. What is left is the line or two each existing
gate, registry entry and call site needs to state the owner's decision where it
is enforced.

file: src/app/api/admin/ai-diagnostics/ask/route.ts
lines: 605
reason: the route is where the consent ledger is seeded and where the answer's
  provenance is assembled, so the comment saying a tick is still granted per
  request, and the two fields that report what was held back and how many
  searched records joined, have to sit at those two points.

function: src/app/api/admin/ai-diagnostics/ask/route.ts#POST
lines: 355
reason: the same growth as the file's; the handler is one ordered list of
  fail-closed gates and the two additions belong at gates 11 and 12, which a
  split would separate from the gates they follow.

file: src/lib/diagnostics/tools/define.ts
lines: 1022
reason: the spec and the built entry each need the two new fields
  (`personalDetail`, `searchHitRefs`) beside the consent fields they qualify,
  and the definer has to call the two new checks; the checks themselves and the
  long explanation moved to `personal-detail.ts`.

file: src/lib/diagnostics/tools/types.ts
lines: 761
reason: the growth is the audit row's field comments and the two refusal
  sentences, which now name the control by its shared label; they document
  fields declared here, and the new types went to `personal-detail.ts` instead.

file: src/lib/diagnostics/tools/invoke.ts
lines: 1148
reason: gate 4b now asks two questions in a fixed order (is the record in the
  investigation, then does this entry need the tick), and a search's exact hits
  are absorbed straight after its rows are projected; both are steps of the one
  executor whose order is the security argument.

function: src/lib/diagnostics/tools/invoke.ts#invokeDiagnosticsTool
lines: 685
reason: the same growth as the file's; the gate order is the contract the
  executor's tests pin, and moving gate 4b out would hide that order.

file: src/lib/diagnostics/tools/packs/booking-records.ts
lines: 1443
reason: each per-record entry declares its own `personalDetail` class with a
  comment naming the projected fields that justify it; the declaration has to
  be read beside the projection it describes.

file: src/lib/diagnostics/tools/packs/membership-records.ts
lines: 1169
reason: as for booking-records.ts: one `personalDetail` declaration and its
  justification per entry, beside that entry's projection.

file: src/lib/diagnostics/tools/packs/finance-records.ts
lines: 1179
reason: as for booking-records.ts: one `personalDetail` declaration and its
  justification per entry, beside that entry's projection.

file: src/lib/diagnostics/tools/packs/booking-search.ts
lines: 884
reason: the two searches declare which of their modes are exact
  (`searchHitRefs`) and the booking search's description was corrected; both
  are facts about the entry a reviewer reads with it.

function: src/components/help-widget/help-widget.tsx#HelpWidget
lines: 544
reason: two props passed to the Diagnostics panel (the chosen row's label and
  the callback that clears it); the widget is the only holder of both.
