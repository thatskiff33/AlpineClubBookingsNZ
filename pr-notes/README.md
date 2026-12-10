# Pull request notes

**Audience: developer and agent.**

A pull request may commit two of its description's sections as a file here,
`pr-notes/<branch-name>.md`, instead of (or as well as) writing them in the
description (#5308). The `verify` job reads the file when the description lacks
the section. It exists because some builders (Sekreton) rewrite a pull
request's description after the agent writes it, and a gate section deleted
that way failed `verify` on otherwise finished work.

## Which sections

Only these two, copied from
[`.github/pull_request_template.md`](../.github/pull_request_template.md) with
the heading and field labels unchanged:

- `## Plan Deviation`
- `## Concurrency And Lock Impact`

Everything else stays in the description. In particular a `changelog: none`
line or a `large-pr:` reason in this file counts for nothing: the changelog,
after-deploy and size gates read the description only.

## Naming

The file name is the pull request's branch name with each `/` written `--`, so
branch `lane/issue-5308` uses `pr-notes/lane--issue-5308.md`. A branch name
holding anything outside letters, digits, `.`, `_`, `/` and `-` has no notes
file. The one definition of the rule is `prNotesPath` in
[`scripts/lib/pr-notes.mjs`](../scripts/lib/pr-notes.mjs).

The name that counts is the branch's name on GitHub (the pull request's head
ref), which a tool that pushes for you may choose. A gate that finds a section
nowhere names any other notes file the pull request writes and the file it
expected. A path here that is not a regular `.md` file directly inside
`pr-notes/` (a symlink, say) fails the plan-deviation check, because the release
step refuses it.

A Sekreton task names its file from the branch's name on GitHub, which may
differ from the local branch name: `task/<team>/alp-NNN` gives
`pr-notes/task--<team>--alp-NNN.md`. Check it before pushing with
`pnpm run pr:check <body-file> --branch <name on GitHub>`; if the name is
wrong, the failing check names the file it expected.

## How the gates read it

- **The description wins.** When the description has the section, that section
  is judged and the file is ignored, even when the description's section is
  wrong and the file's is right (owner decision D2, 29 Nov 2026).
- **Same rules.** A section read from the file is judged exactly as one in the
  description, and a failure message ends `(section read from pr-notes/...)`.
- **Head commit only.** `verify` reads the file from the pull request's head
  commit, never the working tree, only under its own branch's name, and only
  when the description lacks the section. A symlink or other non-regular file
  there fails a gate that needs it.
- **Changed by this pull request.** A file identical to the one at the merge
  base belongs to an earlier pull request that used the same name, so it is not
  read; rewrite it to have it count.

`pnpm run pr:check <body-file>` reads the committed file the same way. It
takes the branch name from `--branch <name>`, else the upstream's name on its
remote, else the current branch, and prints it with where each of the two
sections came from: `(from description; branch x)`,
`(from pr-notes/x.md; branch x)`, `(missing; branch x)` or
`(not required; branch x)` when the diff owes none and the file has no such
section. A file that has one is judged even then.

## Clean-up

Merged notes files stay on `main` until the next release:
`pnpm run release:cut prepare` deletes them with the consumed changelog
fragments (owner decision D3, 29 Nov 2026). This README is never deleted.
