- **Three more emailed links no longer appear in full in the logs.** Family
  invitation, school booking confirmation and join verification addresses are now
  hidden in the application log, Caddy's log and Sentry, like the other links that
  carry a one-time code. That now holds too when such a link sits inside the
  address of a sign-in page reached from another page. **Sentry Replay** redacts
  every such address in a recording before it is sent: the page's own, the pages
  visited and any link on the page. Log lines written before the upgrade are not
  changed.
