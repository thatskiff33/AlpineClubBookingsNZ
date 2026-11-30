- **The legacy finance dashboard route no longer passes the app's cookies to
  the dashboard (#5611).** Only an installation with `CADDY_LEGACY_ROUTES=on`
  is affected. Caddy now removes every cookie the app sets, including the
  session cookie, from each `/finance-legacy*` request before forwarding it,
  and the dashboard's responses can no longer set or clear them. The
  dashboard's own cookies pass through unchanged.

  The app's export for the dashboard is unchanged: it still needs a signed-in
  finance viewer as well as `LEGACY_DASHBOARD_EXPORT_TOKEN`. So a dashboard
  that fetched it from its own server with the officer's forwarded cookie
  stops getting data; one that fetches it from the officer's browser is
  unaffected. An affected installation should keep the route off.

  Turning the route on still serves the dashboard's pages on the app's own
  address, outside the app's content security policy, so a page the dashboard
  serves can still make requests to the app in the officer's browser as that
  officer. Only a dashboard the club runs and trusts belongs there; a separate
  hostname for it is the stronger setup. See
  [the upgrade guide](../docs/UPGRADING.md).
