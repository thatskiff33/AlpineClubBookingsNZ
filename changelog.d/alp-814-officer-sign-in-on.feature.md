- **Officers must now hold an authenticator app or a passkey, and confirm it's
  them before destructive admin actions (#4620).** Every Full Admin, and every
  officer whose role can edit Finance or Support & System, now gets a grace
  period (14 days by default, 0 to 60 under Admin, Login & Security) to set up
  an authenticator app or a passkey. A banner names the last day; after it,
  they can reach only the set-up pages, their profile's security card and
  sign-out until they do. An emailed code does not count. A role editor can
  add or drop a custom role under Access roles, and Full Admin always stays
  covered.

  Officers who hold an app or a passkey are asked for it at every sign-in,
  even where two-factor sign-in is off for the rest of the club. Restores,
  credentials, roles, erasure, refunds, the member export, the configuration
  export and the other listed admin actions ask "Confirm it's you" when the
  last sign-in or confirmation is more than five minutes old. Before adding or removing a
  sign-in factor, every member confirms with an app or passkey they already
  hold, or, holding neither, must have signed in within the last five minutes.

  A Full Admin sees who has not set up yet on the Officer two-factor card, and
  resets a lost factor from the member's page. A club with one Full Admin uses
  `pnpm run auth:reset-factors -- --member <email>` on the server. See
  [Upgrading](../docs/UPGRADING.md) before you deploy.

  Fixed: after a factor reset the member could not sign in again for 12 to
  13 hours, because the reset was time-stamped in the database's New Zealand
  time and read back as UTC. The reset and the start of an officer's grace
  period now use the app's clock.
