- **Contributors: the plan-deviation and concurrency sections may live in a
  committed notes file (#5308).** A pull request can commit `## Plan Deviation`
  and `## Concurrency And Lock Impact` as `pr-notes/<branch>.md` (each `/` in
  the branch name written `--`). The `verify` check reads that file from the
  pull request's head commit only when the description lacks the section, and
  judges it by the same rules; the description wins when both have it.
  `pnpm run pr:check` now says which of the two each section came from, and
  which branch name it looked the file up under: the branch's upstream name
  when it has one, else the local name, or `--branch <name>`. A failure for a
  missing section points at a notes file written under another name, and a
  notes path the release could not delete fails the plan-deviation check. A
  release deletes the merged notes files along with the changelog fragments.
