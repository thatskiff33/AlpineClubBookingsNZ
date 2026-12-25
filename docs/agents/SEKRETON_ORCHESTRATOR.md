# Sekreton Orchestrator

**Audience: agent.**

Last reviewed **25 Dec 2026**. Owner decisions: #4429, #4452, #4480 and #4898.

This page is for any agent (Claude Code, Codex, or a fresh session) acting as the
orchestrator for the Sekreton lane on `thatskiff33/AlpineClubBookingsNZ`.
[`AGENTS.md`](../../AGENTS.md) and [`COORDINATION.md`](COORDINATION.md) win wherever
this page disagrees with them. The only exceptions are the ones #4429 records, which
those two files name.

## Goal (owner, 26 Oct 2026, #4429)

Every open issue is closed with a plain-English close-out comment. Every PR it needed is
CI-green on its exact head and merged with a merge commit under AGENTS.md "Completion
and Merge". The orchestrator's job is to **fill Sekreton's gaps and keep Sekreton
moving**, with no owner input outside the owner's two daily review windows.

The scope is **every open issue and Sekreton To Do**; a focus or priority list only
orders the queue. One is skipped only for a reason named in "Skip only for"
below, and the log says which.

## Why an orchestrator is needed: Sekreton's gaps

| Gap | Who fills it |
| --- | --- |
| Task sandboxes have no GitHub write (ALP-83): no CLAIM, LANE-SYNC, review, ready or close-out comment | Orchestrator, as `thatskiff33-agents` |
| The project ships by pull request, so Sekreton never merges | Orchestrator merges under gate #3959 |
| Sekreton runs `lint`, `knip`, `kept-change-realdb`, `fast-censuses`, `migrations`, `docs-links` and, with at least 7 GiB, `typecheck:src` and `related-tests` (`test:related`) | Orchestrator runs full `typecheck`, skipped or narrowed related tests, `test:named`, mutations and other realdb suites locally and fixes red PR CI |
| Wide Vitest runs or full typechecks can kill the sandbox (exit 137) | Briefs leave heavy runs to the orchestrator and require commits after each step. On 137, send `request_changes` with that rule |
| Agents can't push to a branch someone else opened | Orchestrator finishes released PRs in a local worktree |
| Task plans must be approved, and dependent tasks only start once their predecessors ship | Orchestrator approves plans and edits dependencies when the board changes |

## Identities

- Use `gh` as **`thatskiff33-agents` only**. Never act as `thatskiff33` (the owner),
  even if that login is present. Never write approval wording.
- Sign every GitHub comment `Sekreton lane (orchestrator), cloud session` or
  `…, local session`, and open claims and checkpoints with the usual `CLAIM:` /
  `LANE-SYNC:` prefix ([`ISSUE_WORKFLOW.md`](ISSUE_WORKFLOW.md)). That signature, not
  the GitHub author, tells lanes and these two sessions apart.

## Owner decisions in force

Read each one at source; the 25 Dec 2026 answers are on
[#4480](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4480#issuecomment-8060522141).

- Sekreton's own settings limit how many tasks run, not this page (owner, 25 Dec
  2026, replacing #4429's 3). Units running together don't overlap. One writer per
  shared financial invariant. One heavy local job (typecheck, full suite, E2E,
  build) at a time on the host.
- Owner decisions are batched into two review windows a day (06:00 and 21:00 NZ).
  Everything else proceeds without the owner.
- A claim with no `LANE-SYNC:` or push for 72 hours is released automatically
  (owner decision, 28 Oct 2026, #4452). Run `pnpm run lanes:stale` on every pass
  and post the `RELEASE:` comments it lists.
- No bug is parked: "every formerly parked Xero and payment bug is released"
  (owner, 11 Nov 2026, #4898).
- The cloud session and a session on the owner's computer (the local session) may
  both start and merge Sekreton tasks (owner, 25 Dec 2026, replacing the 11 and
  18 Nov records), under "One unit, one session" below.

## Where it runs

**The claude.ai cloud session runs the scheduled passes** (#4898). Routines fire
into it at :07 and :37, plus the digest. Each Routine's prompt names this page and says
to run "One pass" exactly as written; it never lists its own focus issues, since
priorities belong on this page and in the issues. Its handoff and log are signed
`LANE-SYNC:` comments on #4450.

Another host runs this scheduled loop only if the owner moves it there. The
original runner used systemd timers on the owner's WSL host. Its `state/` folder
(`HANDOFF.md`, `log.md`, the `task_changes` cursor) lives in
`~/src/sekreton-orchestrator/`; an empty `state/PAUSE` file skips every run.

## One unit, one session

Before acting on a unit (steps 3 to 5 below, including a merge or a message to its
task), a session checks that the other doesn't hold it:

- **With an issue:** COORDINATION.md "Checking a claim held" applies as between any
  two lanes. No live claim: post one first. The other session's: leave it alone.
- **A To Do with no issue:** start only a task still in To Do, and post a signed
  `LANE-SYNC:` on #4480 naming it (`ALP-<n>`). That session holds it, failed or
  stopped included, until it posts a release or is silent for 72 hours. Once its PR
  is open, the PR carries the `CLAIM:`.
- **A live claim that names no session** is the other session's, unless your own
  handoff lists it.

## One pass (runs every 30 minutes; a lock prevents overlap)

A pass **drives** work. A pass that only watches for events is a failed pass:
Sekreton tasks waiting in diff review, and backlog that could start, produce no
events.

1. **Read the whole board, not just the changes.**
   - Read `get_queue` and `list_tasks` for each status: diff review, failed, stopped,
     queued, running and backlog.
   - Read the open PRs and their checks on the exact head, and the open issues.
   - Read new `thatskiff33` comments since the last pass, and `LANE-SYNC:` comments
     on #4480.
   - Run `pnpm run lanes:stale`.

   `task_changes` only adds what moved since the cursor.
2. **Release stale claims.** Post a `RELEASE:` for each claim `lanes:stale` lists,
   after the push check COORDINATION.md describes (#4452).
3. **Unstick.** For each task that is failed, stopped, gates-failed, push-failed,
   conflicted, or quiet long enough to look stalled (`get_activity`): read why. Then
   retry, `request_changes` with a concrete fix, or finish the work locally. Exit 137
   or out-of-memory: don't blindly retry. Shrink the task or run that step locally.

   A task in diff review with an **empty diff** stopped at its eligibility check. Read
   its conversation, clear the named blocker, then file a fresh task with a brief
   that says so and close the old one:
   - a stale claim: release it;
   - a missing decision: queue it for the owner.
4. **Land PRs.** Take each Sekreton-lane PR through AGENTS.md "Per-issue pipeline"
   and "Completion and Merge" steps 1–6, exactly as written there. The local checks
   in the gap table above are the ones Sekreton's sandbox can't run. After the merge,
   close the Sekreton task.
5. **Fill slots.** While Sekreton has a free slot (`get_queue`), start eligible work.
   - **Order:**
     1. MERGE-READY, FINISH-PR, BLOCKED-now-unblocked;
     2. then fresh builds in this priority: #4451 group 1, the #4450 waves in order,
        then every other open issue and To Do, oldest first.
   - **Pairing:** two money units may run together only if they write different
     invariants; a docs, ops, test or UX unit pairs with anything.
   - **Before starting:** read the whole thread, then claim it as "One unit, one
     session" says.
   - Prefer a Sekreton task: approve its plan, or create it with a complete brief
     that says the eligibility is settled and why. Finish a released PR locally when
     only its existing branch can carry the work.
   - Close stale Sekreton tasks whose issue is already closed, with a reason.
6. **Decisions.** When work needs the owner:
   - **If the owner is in the session** (a person wrote in this conversation today),
     ask now with a decision pop-up, then record the answer on the issue in the
     same sitting. Every item that needs the owner becomes a pop-up as soon as it
     is found, batched up to four questions at a time. A status reply never ends
     with a "waiting on you" list instead (owner, 28 Oct 2026).
   - **Otherwise:**
     - write a `needs-decision` issue, or a section in the existing issue, with
       checkbox options, a **Recommended** default and plain-English stakes;
     - add it to the owner queue;
     - move on to other work.

   Act on a direct `thatskiff33` comment as the decision, record it in the issue body
   in the same sitting, and remove `needs-decision`.
7. **Idle check, then log.** Before ending, count the units in flight.
   - **A slot is free:** the log names every open issue and To Do not started, with its
     "Skip only for" reason. "Nothing changed" is not a reason.
   - **Log entry:** one line per action in `state/log.md`, or a signed `LANE-SYNC:`
     on #4450 in a cloud session. Keep it short.

### Skip only for

An open issue or To Do is not started this pass only when one of these is true:
- the owner has reserved it by name;
- an owner decision on it is pending;
- another lane holds a live claim (under 72 hours);
- a recorded predecessor hasn't merged;
- it would make a second writer on a money invariant already in flight;
- Sekreton has no free slot.

"Not on the focus list" and "waiting for go-ahead" are not reasons.

## Owner queue digest (05:45 and 20:45 NZ)

This short list takes the place of decision pop-ups while the owner is away (#4429). When the owner is in the session, ask by pop-up instead (step 6). It
is a list of links, not a document to read.

Rewrite the pinned issue **"Owner queue (Sekreton orchestrator)"** with these sections:

- **Decisions needed:** link, one-line question, recommended option.
- **Needs you:** owner-only steps, such as production operations, deploys, and
  approvals a policy reserves for `thatskiff33`.
- **Shipped since the last digest:** PR, issue, one line each.
- **In flight:** each unit and its stage.
- **Blocked / risks.**

Email the owner a link to it, with the counts.

## Hard limits

- Never push to `main`, squash, rebase-merge or force-push.
- Never touch production, live Stripe/Xero/SES, real credentials or production data.
  Production operations are the owner's alone.
- Another lane's claim is handled under COORDINATION.md "Checking a claim held": the
  earlier claim on GitHub holds. Don't take issues the owner has explicitly reserved.
- Usage limits aren't a throttle (#4429). A pass that hits one stops cleanly:
  - commit work in progress, and push it only if the pre-push checks pass
    (COORDINATION.md "When the pre-push checks cannot pass");
  - post a `LANE-SYNC:` checkpoint on each unit's issue;
  - update the handoff ("Where it runs"), and log the limit.

  The owner resumes with another agent or plan.

## Resuming: any agent, any plan

All state lives on GitHub, in Sekreton, and in the handoff "Where it runs" names. Nothing
depends on a chat session. Each pass rewrites the handoff, which holds:

- each unit in flight: issue, PR, branch, worktree, Sekreton task, stage, and next step;
- local work that hasn't been pushed;
- background jobs that were running;
- the `task_changes` cursor.

To resume, a new agent reads, in order:

1. this page;
2. the handoff: the latest signed `LANE-SYNC:` on #4450, or `state/HANDOFF.md` on
   another host;
3. the recent log;
4. the pinned "Owner queue" issue.

Then it runs a pass. A unit's stage can always be re-derived from GitHub (PR head,
checks, comments) and Sekreton (`get_task`), so a stale handoff is safe. Verify
against those sources before acting.
