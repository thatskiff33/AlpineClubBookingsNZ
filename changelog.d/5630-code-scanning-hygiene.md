- **Seven code scanning alerts addressed (#5613).** Maintenance only: nothing a
  club or member sees changes. The wiki sync now holds write access only on
  the job that pushes to the wiki, and the epic branch sync says beside its
  write access why it needs it. `SECURITY.md` now links GitHub's private
  vulnerability reporting form. The local Stripe stub used by the load tests
  checks each request key where it is used, and two test files were tidied.
  The Dockerfile's pnpm install is left unchanged.
