# File-size allowances for ALP-912 (lodge kiosk main landmark)

Each screen of the lodge kiosk and the roster wizard gains a `<main>` landmark.
The loading and "Kiosk needs attention" screens swap an existing `<div>` for a
`<main>` at no cost; the ordinary screens wrap their content in a new one.

file: src/app/(lodge)/lodge/kiosk/page.tsx
lines: 1429
reason: the `<main>` opening and closing tags and a one-line comment, placed
  between the day view's own header and footer in the page's one return.
  Moving that markup elsewhere would mean splitting the 1,200-line page
  component, a refactor of its own and not part of a landmark fix.

function: src/app/(lodge)/lodge/kiosk/page.tsx#KioskPage
lines: 1211
reason: the same three lines, which sit in the component's return.

file: src/app/(lodge)/lodge/roster/[date]/setup/page.tsx
lines: 930
reason: the `<main>` opening and closing tags and a one-line comment after the
  wizard's header, in its one return.

function: src/app/(lodge)/lodge/roster/[date]/setup/page.tsx#RosterSetupWizard
lines: 828
reason: the same three lines, which sit in the component's return.
