- **The legacy finance dashboard route no longer passes the app's cookies to
  the dashboard (#5611).** Only an installation with `CADDY_LEGACY_ROUTES=on`
  is affected. Caddy now removes every cookie the app's own code sets, and
  every Auth.js cookie including the session cookie, from each
  `/finance-legacy*` request before forwarding it. The dashboard's responses
  can no longer set or clear those cookies, and their `Clear-Site-Data` header
  is removed. The dashboard's own cookies pass through unchanged, and so do
  cookies that third-party scripts the club turns on set on the app's address.

  The app's export for the dashboard is unchanged: it still needs a signed-in
  finance viewer as well as `LEGACY_DASHBOARD_EXPORT_TOKEN`. A dashboard
  behind this route no longer has the officer's cookie, and fetching the
  export from the browser would need the token in the page, which
  `CONFIGURATION.md` says not to do, so in practice the export is not
  available to it. An installation whose dashboard depends on the export
  should keep the route off.

  Turning the route on still serves the dashboard's pages on the app's own
  address, outside the app's content security policy, so a page the dashboard
  serves can still make requests to the app in the officer's browser as that
  officer. Only a dashboard the club runs and trusts belongs there; a separate
  hostname for it is the stronger setup. See
  [the upgrade guide](../docs/UPGRADING.md).
