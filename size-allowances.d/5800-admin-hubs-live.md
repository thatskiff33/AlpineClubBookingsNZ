# File-size allowances for #5800

Admin hubs C18 (#4815) moved the old Family Suggestions page onto the Family
Groups Suggestions tab, where an accessibility check found the suggested
family name field had no accessible name.

function: src/components/admin/family-groups/family-suggestions-panel.tsx#FamilySuggestionsPanel
lines: 326
reason: the six lines give each suggested name field an accessible name and
  tie it to its card's reason, so two same-named suggestions are told apart.
  They belong on the field inside the existing suggestion card. Lifting the
  card out of this 320-line component to absorb them is a refactor of its own.
