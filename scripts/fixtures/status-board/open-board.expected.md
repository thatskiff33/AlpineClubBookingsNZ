# Status board

Generated 2026-07-01T00:00:00.000Z from the open issues, pull requests and scheduled workflows of `thatskiff33/AlpineClubBookingsNZ`. The scheduled job overwrites this body every run (#4464); edit nothing here. Claim text is shown as posted and is not verified.

5 scheduled workflows (3 with a schedule warning), 5 active claims (1 stale), 10 open pull requests (1 draft, 2 red, 1 conflicting).

## Scheduled workflows

A schedule gets a warning when its workflow is not active, when it has no completed scheduled run in its newest 100 completed runs on the default branch, or when the last one started longer ago than its limit: the schedule's interval plus an allowance for a late start, which is a day, or a second interval when the interval is longer than a day (48 hours for a nightly; times and schedules are UTC). A manual run does not clear a warning. This board is itself a scheduled workflow: if the time above is old, its own schedule has stopped.

| Workflow | Schedule | State | Last scheduled run | Schedule health | Result |
| --- | --- | --- | --- | --- | --- |
| [Branch sync](https://github.com/thatskiff33/AlpineClubBookingsNZ/actions/workflows/branch-sync.yml) | `20 */6 * * *` | disabled_manually | 2026-06-30 18:21Z | **WARNING** workflow is disabled_manually, not active; last run 5h ago, limit 30h | [success](https://github.com/thatskiff33/AlpineClubBookingsNZ/actions/runs/9004) |
| [Clock proof](https://github.com/thatskiff33/AlpineClubBookingsNZ/actions/workflows/clock-proof.yml) | `0 14 * * *` | active | 2026-06-30 14:05Z | on time: 9h ago, limit 48h | [failure](https://github.com/thatskiff33/AlpineClubBookingsNZ/actions/runs/9001) |
| [Load probe](https://github.com/thatskiff33/AlpineClubBookingsNZ/actions/workflows/load-probe.yml) | `23 16 * * 0` | active | — | **WARNING** no completed scheduled run in its newest 100 completed runs on the default branch | — |
| [Money mutation](https://github.com/thatskiff33/AlpineClubBookingsNZ/actions/workflows/money-mutation.yml) | `30 14 * * *` | active | 2026-06-30 14:31Z | on time: 9h ago, limit 48h | [floor met at `0123abc`](https://github.com/thatskiff33/AlpineClubBookingsNZ/actions/runs/9002) |
| [Rollover proof](https://github.com/thatskiff33/AlpineClubBookingsNZ/actions/workflows/rollover-proof.yml) | `20 15 * * 0`<br>`20 15 27 * *` | active | 2026-06-14 15:25Z | **WARNING** overdue: 16d ago, limit 14d | [success](https://github.com/thatskiff33/AlpineClubBookingsNZ/actions/runs/9003) |

## Lanes

| Thread | Holder | Claimed | Last LANE-SYNC | Last push | Status | Pull requests |
| --- | --- | --- | --- | --- | --- | --- |
| [#101](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/101) Add the flag-gated widget | Alpine lane | 2026-06-29 22:00Z | 2026-06-30 20:00Z | 2026-06-30 21:00Z | active | [#201](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/201) ready · CI pass · clean |
| [#102](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/102) Retire the legacy export | Summit lane | 2026-06-20 01:00Z | — | 2026-06-21 12:00Z | **STALE** (over 72h) | none |
| [#104](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/104) Move the rate table to a module | Ridge lane | 2026-06-30 01:00Z | 2026-06-30 23:00Z | 2026-06-30 22:30Z | active | [#202](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/202) ready · CI running: Playwright E2E · conflicts |
| [#105](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/105) Wire the early-warning digest | Col lane | 2026-06-30 02:00Z | — | 2026-06-30 10:00Z | active | [#203](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/203) ready · CI fail: verify (also failing, not required: Typecheck) · unstable |
| [#106](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/106) Draft the lodge handover guide | Moraine \| lane @&#8203;owner | 2026-06-30 03:00Z | — | 2026-06-30 11:00Z | active | [#204](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/204) draft · CI running: Data migration verification, Dependency audit, E2E multi-lodge +6 · no conflicts |

## Open pull requests

| Pull request | State | CI on head | Merge state | Head | Lane |
| --- | --- | --- | --- | --- | --- |
| [#201](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/201) feat(#&#8203;101): flag-gated widget | ready | pass | clean | `aaaaaaa` | #101 |
| [#202](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/202) refactor(#&#8203;104): rate table module | ready | running: Playwright E2E | conflicts | `bbbbbbb` | #104 |
| [#203](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/203) feat(#&#8203;105): early-warning digest | ready | fail: verify (also failing, not required: Typecheck) | unstable | `ccccccc` | #105 |
| [#204](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/204) docs(#&#8203;106): handover guide | draft | running: Data migration verification, Dependency audit, E2E multi-lodge +6 | no conflicts | `ddddddd` | #106 |
| [#205](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/205) fix: typo in the README (from a fork contributor \| with a p… | ready | pass | behind | `eeeeeee` | none |
| [#206](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/206) fix: unrelated fork change on a same-named branch | ready | pass | clean | `fffffff` | none |
| [#207](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/207) fix: change from a deleted fork | ready | pass | clean | `ggggggg` | none |
| [#208](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/208) feat(#&#8203;4001): child of an exception epic | ready | pass | clean | `hhhhhhh` | none |
| [#209](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/209) chore: into an epic branch whose protection is unreadable | ready | fail: Dependency audit | clean | `iiiiiii` | none |
| [#210](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/210) feat(#&#8203;101): stacked on the widget branch | ready | no CI on this base | clean | `jjjjjjj` | none |

## Stale claims

- [#102](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/102) Summit lane: last activity 2026-06-21 12:00Z. Check the thread, then post a `RELEASE:` (#4452).
