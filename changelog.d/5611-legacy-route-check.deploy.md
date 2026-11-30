## Who

operator

## What to do

Only if this installation has `CADDY_LEGACY_ROUTES=on`: sign in as a finance
viewer, open `https://<DOMAIN>/finance-legacy/`, and confirm the legacy
dashboard loads and shows current data. Caddy no longer forwards the app's
cookies to the dashboard, so a dashboard that fetched the app's export from
its own server with the officer's cookie stops getting data. If that happens,
set `CADDY_LEGACY_ROUTES=off` and redeploy; `docs/UPGRADING.md` explains why.
With the route off there is nothing to do.

## How to check it worked

The dashboard loads at `/finance-legacy/` and its latest figures match the
app's own Finance pages, or the installation has `CADDY_LEGACY_ROUTES=off`.
