- **A new database migration with several statements must now run as one
  transaction (ALP-1227).** Without its own `BEGIN;` and `COMMIT;`, a migration
  stopped by a lock timeout could leave some of its changes in the database, and
  someone had to finish it by hand. A test now fails a new migration written that
  way and says what to add.

  Nothing changes for a club running a release, and existing migrations stay as
  they are. If you maintain a fork with migrations of its own, read
  [One transaction per migration](../docs/BLUE_GREEN_MIGRATION_POLICY.md#one-transaction-per-migration):
  it covers the exceptions, and what to do about later migrations you have already
  applied.
