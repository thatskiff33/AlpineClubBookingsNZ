# File-size allowances for #5803

`eslint-config-next` 16.5.0 flags the lodge kiosk's "Sign in" link, a plain
`<a>` to `/login`, so the link became `Link` from `next/link` like every other
`/login` link in the app.

file: src/app/(lodge)/lodge/kiosk/page.tsx
lines: 1425
reason: the one added line is the `next/link` import the kiosk's "Sign in"
  link needs. The link sits inside the page's own error banner, beside the
  state that decides whether to show it. Splitting a 1,424-line page to absorb
  one import is a refactor of its own, not part of a dependency update.
