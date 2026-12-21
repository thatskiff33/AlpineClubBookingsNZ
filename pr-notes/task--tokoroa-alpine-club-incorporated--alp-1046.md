## Plan Deviation

None

## Concurrency And Lock Impact

- [x] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook, cron, or concurrency-sensitive writer changed.

## Review Fixes: Orchestrator Hook-Bypass And INV-SSOT Lens (Sonnet, head 2050e43f99)

Each item was committed as a failing test first, then fixed. The mutation check switched each guard off and ran `scripts/agent-hooks/agent-hooks.test.mjs` to see the named tests fail, then restored it.

| # | Finding | Red commit | Fix commit | Mutation (guard off → tests red) |
| --- | --- | --- | --- | --- |
| 1 | A substitution in single quotes inside arithmetic. The `$(( … ))` forms (plain, double-quoted, here-document, backtick, assignment) were already fixed in 18f5d62d04, after the reviewed head, and passed when their tests were added. `(( … ))`, `for (( … ))` and `$[ … ]` were still missed | 9fd884c8b1 | 4b1ca51f06 | quote scan off: 30; `((` command off: 6; `$[` off: 2 |
| 2 | Subscripted assignment prefix (`A[0]=1 git push -f`) | d74edae046 | 07cb374fdc | 8 |
| 3 | `sudo a-b=1 …` assignment | 74925ec8b9 | e4845eee50 | 6 |
| 4 | Nesting deeper than `MAX_DEPTH` dropped the rest of the line; it now refuses the whole line (`unreadable-shell-script`, or `unreadable-env-split` for an `env -S` value) | e6862c43aa | 8a68d63dff | parseSequence: 4; readSubstitution: 1; normalise: 5; env -S: 1 |
| 5 | pnpm option values before `exec`/`dlx` | 37dfef7e99 | 30a937148d, c9ed2a51d3 (limit text) | 10 |
| 6 | INV-SSOT: `-Fc` read as shell mode; `MAX_DEPTH` text; one `UNREADABLE_TEXT` list | cd6059d004 | 60ec029d4b | shell-mode regex: 1; each of the three reason copies: 1; depth text: 1 |

Rejected with no change (limits that predate this PR, still listed in `rules.mjs`): a process substitution ending the command (`git push <(true) -f`) and `zsh --emulate sh -c`.
