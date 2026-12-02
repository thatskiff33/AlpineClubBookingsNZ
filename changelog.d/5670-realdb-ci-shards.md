- **CI runs the real-database tests in four parallel jobs, so a pull request's
  checks finish sooner (#5670).** The real-PostgreSQL tests used to run in one
  job that took 33 to 37 minutes and set how long every pull request waited.
  They now run as `Real-PostgreSQL suites (1/4)` to `(4/4)`, each with its own
  database and a quarter of the test files.

  Every real-database test file still runs in exactly one of the four jobs, and
  `verify` still fails unless all four pass, so a failed, cancelled, timed-out,
  skipped or missing job still blocks a merge and the release image. Nothing
  changes for a running club; this is a change to the project's own checks only.
