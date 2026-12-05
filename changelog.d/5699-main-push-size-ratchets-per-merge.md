- **On a push to `main` that covers several merges, the file-size and
  function-length ratchets now judge each merge on its own (#5686).** When a
  newer merge cancels a `main` run, the next run covers more than one merge.
  Judged as one change, that range could fail where every pull request had
  passed: two merges each declaring an allowance for the same file, an
  allowance a later merge made unneeded, or a fragment a later merge trimmed.
  Each merge is now judged against its own first parent with only its own
  allowances counted, and the run fails if any one merge would fail alone,
  naming that merge. A merge that grows a file or function without its own
  allowance still fails. The usual single-merge push and pull-request runs are
  unchanged; on a push to `main`, a shallow checkout or an unreadable range
  fails rather than passing. Nothing changes for clubs or operators.
