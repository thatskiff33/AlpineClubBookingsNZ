- **CI runs the advisory-lock race test in a job of its own, so a pull request's
  checks can finish sooner (#5672).** That one test file took 8.9 of the 11.7
  minutes of the `Migration drift check` job. It now runs as the job
  `Advisory-lock race protocol`, with its own database, at the same time as the
  drift check, which keeps every other check and its name.

  The test still runs on every pull request, and `verify` still fails unless it
  passes, so a failed, cancelled, timed-out, skipped or missing run still blocks
  a merge and the release image. Nothing changes for a running club; this is a
  change to the project's own checks only.
