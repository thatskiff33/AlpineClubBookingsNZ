- **The lodge display preview's temporary access code no longer appears in the
  logs.** The application log, Caddy's log and Sentry, including Replay
  recordings, now hide it. Every one-time code carried after the `?` in an address
  is now hidden as well when that address sits inside a sign-in page's address,
  together with anything that follows it there. Log lines written before the
  upgrade are not changed.
