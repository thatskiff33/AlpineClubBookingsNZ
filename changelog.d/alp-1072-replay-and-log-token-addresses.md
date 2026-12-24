- **Three more emailed links no longer appear in full in the logs.** Family
  invitation, school booking confirmation and join verification addresses are now
  hidden in the application log, Caddy's log and Sentry, like the other links that
  carry a one-time code. **Sentry Replay recordings** no longer hold any such
  address, even for a moment: not the page's own, not the pages visited, and not
  a link on the page. Log lines written before the upgrade are not changed.
