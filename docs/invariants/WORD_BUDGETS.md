# Word-budget register: invariant exceptions, migration ratchet, agent-doc ceilings

Audience: Developer, Agent.

Index: [`docs/DOMAIN_INVARIANTS.md`](../DOMAIN_INVARIANTS.md) · the rule this
register serves: [`SCHEME.md`](SCHEME.md) §8.1 · deciding issues: #2789 (the
invariant tables), #4462 (the agent-doc table).

Every invariant entry is at most **300 words** and every index-row description
at most **12 words** (`SCHEME.md` §8.1). This file is the only place an entry
may be allowed more, and `pnpm run docs:indexcheck` reads it: an id listed here
is held to the limit on its row, an id not listed here is held to 300, and the
index cap has no register at all. **Nothing in the two invariant tables is a
rule and nothing there has an id**; they are an inventory the gate enforces
exactly, so a row that is stale, duplicated, malformed or for an id nothing
defines fails the check.

The [Agent docs](#agent-docs) table holds the ceilings for the agent
guides under `docs/agents/`, under the looser rules stated there.

To read a figure the way the gate does, run
`node scripts/ci/check-doc-index-integrity.mjs --words`. Do not measure with a
script of your own: two instruments that measure differently agree where both
are blind (`INV-SSOT-004`).

## Approved exceptions

An entry may exceed 300 words only where it is genuinely one atomic standing
rule that cannot be split or compacted without semantic damage or artificial
fragmentation. Convenience, history, copied rationale, rejected alternatives
and narrative are not reasons. Each row is an owner approval taken on the
deciding issue, and the ceiling on the row is the exact number CI enforces.
The reason may not contain a `|`, even inside backticks (cells are split on pipes). Exact form, one row per id:

| ID | Ceiling | Deciding issue | Reason |
| --- | ---: | --- | --- |

There are no approved exceptions yet. Candidates are proposed on each entry's
deciding issue as the compaction waves (#4990) reach them; until the owner
approves one, an oversize entry is migration debt below.

## Migration ratchet

Temporary. Each row is the exact word count an oversize entry had when it was
last measured, and the gate holds the entry to that number: it may only shrink
(record the new count when it does) and it leaves this table the moment it is
within budget. A compliant entry can never join it. One row is a restore rather than a
regression: `INV-CAP-027` measured 317 words on the epic base (82f820dfb), was
briefly 298 after a lossy rewrite, and stands at 303 with its original wording
put back — a shrink against the base. A row can also ARRIVE, and one has:
`INV-MOD-055` came in on the fourth `main`-into-epic sync as #3219/#3257's
settle-time re-price rule, written on `main` where this register does not exist
and therefore never measured against a budget. The sync gave it its own id
rather than leaving it stacked under `INV-MOD-038`, whose own 263 words it had
pushed to 1420 while they were sharing a heading. Nothing was reworded to fit:
compacting an owner-decided rule is a compaction-wave job on #4990, not
something a conflict resolution should do. The fifth sync added `INV-MONEY-029`
the same way, at 667 words: #3276's promo build-up rule, also written on `main`.
The sixth added two more from #3340 — `INV-PAY-047` at 1211 and `INV-ADDPAY-023`
at 598 — and the pattern is now established enough to state plainly: a long-lived
epic branch inherits every oversize entry `main` writes while it is open, because
`main` has no register to measure them against. That is not debt this branch
created and it is not this branch's to pay down.

**And a row can GROW, which the "may only shrink" rule above forbids and which
this one nonetheless did.** `INV-MOD-005` went 351 to 381 on that same sync. It
is not a regression by this epic: the entry here is byte-identical to `main`'s,
so `main` grew it where no register was watching, and the merge took that side
cleanly without a conflict. The number is therefore re-measured rather than
enforced downward, for the same reason nothing was reworded to fit above. What
the shrink-only rule protects is this branch's own edits, and it still does:
every row an epic child touches may only go down — with one owner-decided
exception: `INV-MONEY-029` went 655 to 808 on #4317, because the owner amended
the rule itself (24 Oct 2026, on #4302: a capped carried promotion's night rows
are scaled, the one rule-derived amount it allows, with every case that writes
none listed), and an amendment the owner decides is new rule text, not drift to
be compacted. When the last row goes, delete this section's table; the file
stays for the agent-doc ceilings below.

The waves that empty it are owned by #4990, which carries the wave plan. Wave 1
compacted the ten largest rows to rule, pin and link; none reached 300 without
semantic damage. By owner decision on #4990 (15 Nov 2026) each stays here at its
new, lower count, and later waves take them off. After wave 1 the table held 88
rows and 56,846 words (70,395 before it). Wave 2 compacted the sixteen
`INV-HOST` rows: twelve reached 300 and left, and `INV-HOST-029`,
`INV-HOST-045`, `INV-HOST-046` and `INV-HOST-050` stay at their new counts
while exceptions are proposed on their deciding issues (#2576, #3040, #3039,
#3232). Before wave 3 the table held 75 rows and 45,946 words; the 76 rows and
46,700 words once written here no longer matched it, and the table is what the
gate reads. Wave 3 compacted the eleven `INV-ADDPAY` rows: four reached 300 and
left, and `INV-ADDPAY-017`, `-023`, `-034`, `-036`, `-037`, `-038` and `-039`
keep their rows at their new counts, as #4990's wave rule allows for an entry a
wave cannot finish. Wave 3 proposed no exception for any of the seven. The
table then held 71 rows and 42,541 words, and 42,540 once `INV-ADDPAY-036` lost
one (#4990).

The owner decided on 20 Dec 2026 (a decision pop-up, no GitHub issue) that none
of the seven becomes an exception. Each was split, by moves with only linking
and pointer wording changed, into new ids, `INV-ADDPAY-054` to `INV-ADDPAY-068`, every one within 300, and all
seven rows left. The table then held 64 rows and 38,020 words (42,540 less
4,520), and 38,012 once `INV-SSOT-003` and `INV-LOCK-004` lost eight between
them (#5604).

Wave 4 brought seven `INV-MOD` rows to 300 or fewer, and all seven left. The
money half of `INV-MOD-025` became `INV-MOD-066`, as the `INV-ADDPAY` splits did.
`INV-MOD-017` stays: an open pull request was changing it. The tables then held
57 rows and 32,500 words.

Each table below holds one invariant file's rows. **A later wave edits only its
own files' rows**, so waves can run side by side, and deletes a table with its
last row. Totals after wave 4 are kept on #4990, not here.

### adult-member-hosting.md

| ID | Words |
| --- | ---: |
| `INV-HOST-050` | 532 |
| `INV-HOST-029` | 530 |
| `INV-HOST-045` | 467 |
| `INV-HOST-046` | 409 |

### analytics-and-privacy.md

| ID | Words |
| --- | ---: |
| `INV-PRIV-016` | 1512 |
| `INV-PRIV-012` | 857 |
| `INV-PRIV-011` | 809 |
| `INV-PRIV-013` | 623 |
| `INV-PRIV-015` | 458 |
| `INV-PRIV-014` | 421 |

### booking-dates-and-capacity.md

| ID | Words |
| --- | ---: |
| `INV-DATE-013` | 780 |
| `INV-LIFE-062` | 639 |
| `INV-DATE-026` | 430 |
| `INV-DATE-025` | 418 |
| `INV-CAP-023` | 360 |
| `INV-CAP-031` | 351 |
| `INV-DATE-024` | 350 |
| `INV-CAP-030` | 337 |
| `INV-CAP-032` | 331 |
| `INV-DATE-027` | 316 |
| `INV-CAP-027` | 303 |
| `INV-CAP-036` | 303 |

### booking-modifications.md

| ID | Words |
| --- | ---: |
| `INV-MOD-017` | 412 |

### booking-policy-exceptions.md

| ID | Words |
| --- | ---: |
| `INV-EXCEPT-009` | 505 |

### booking-requests.md

| ID | Words |
| --- | ---: |
| `INV-REQ-007` | 391 |

### integrations.md

| ID | Words |
| --- | ---: |
| `INV-INT-016` | 762 |
| `INV-INT-017` | 489 |

### member-guest-consent.md

| ID | Words |
| --- | ---: |
| `INV-GUEST-016` | 781 |

### membership-lifecycle.md

| ID | Words |
| --- | ---: |
| `INV-LIFE-042` | 562 |
| `INV-LIFE-064` | 516 |
| `INV-LIFE-054` | 449 |
| `INV-LIFE-050` | 359 |
| `INV-LIFE-085` | 352 |
| `INV-LIFE-024` | 346 |
| `INV-LIFE-018` | 338 |
| `INV-LIFE-065` | 325 |

### money.md

| ID | Words |
| --- | ---: |
| `INV-MONEY-003` | 867 |
| `INV-MONEY-029` | 808 |
| `INV-MONEY-024` | 348 |

### operations.md

| ID | Words |
| --- | ---: |
| `INV-OPS-013` | 1354 |
| `INV-OPS-012` | 1198 |
| `INV-LOCK-002` | 573 |
| `INV-OPS-014` | 561 |
| `INV-LOCK-004` | 506 |
| `INV-OPS-001` | 406 |

### payment-and-settlement.md

| ID | Words |
| --- | ---: |
| `INV-PAY-047` | 1160 |
| `INV-PAY-058` | 363 |
| `INV-PAY-025` | 345 |
| `INV-PAY-023` | 332 |
| `INV-PAY-046` | 308 |

### product-configuration.md

| ID | Words |
| --- | ---: |
| `INV-CONFIG-004` | 1304 |
| `INV-CONFIG-002` | 874 |
| `INV-CONFIG-005` | 676 |
| `INV-CONFIG-003` | 578 |

### single-source-of-truth.md

| ID | Words |
| --- | ---: |
| `INV-SSOT-003` | 918 |
| `INV-SSOT-004` | 471 |
| `INV-SSOT-001` | 427 |

## Agent docs

Every top-level `docs/agents/*.md` page has a word ceiling here (#4462), measured
over the whole file the same way. Agent guidance is read under context
pressure, so it may not grow by default: a page over its ceiling fails, and a
page with no row fails. A ceiling a change adds or alters must sit at most 50
words above its page; a row the change leaves alone is never failed for sitting
further above a page that shrank (two lanes shrinking one page would otherwise
redden `main` between them), and the check prints a note suggesting it be
lowered. Raising one is a deliberate edit a reviewer sees; the cheaper fix is
usually to compact, to move detail to the doc that owns it, or to turn a
mechanical rule into a hook (`scripts/agent-hooks/rules.mjs`). Exact form, one
row per page:

| File | Ceiling |
| --- | ---: |
| `docs/agents/CODEX_PROMPTS.md` | 1050 |
| `docs/agents/CODEX_WORKFLOW.md` | 2460 |
| `docs/agents/COORDINATION.md` | 2400 |
| `docs/agents/DATASET_RESET_INVENTORY.md` | 750 |
| `docs/agents/EPIC_PLAYBOOK.md` | 3150 |
| `docs/agents/ISSUE_WORKFLOW.md` | 3400 |
| `docs/agents/MODELS.md` | 850 |
| `docs/agents/PROFILE_GUIDE.md` | 200 |
| `docs/agents/PROMPT_INJECTION_GUIDE.md` | 300 |
| `docs/agents/REVIEW_SEVERITY.md` | 400 |
| `docs/agents/SCOPED_CONTEXT.md` | 850 |
| `docs/agents/SEKRETON_ORCHESTRATOR.md` | 1870 |
| `docs/agents/SUBAGENT_GUIDE.md` | 1100 |

## Screen map

The [UX flow map](../UX_FLOW_MAP.md) is a screen directory, grouped by area,
with short journeys and links to the detailed guides. `docs:indexcheck` enforces
this ceiling using its existing word counter. History belongs in the linked
[archive](../UX_FLOW_HISTORY.md), rather than being appended to the map. A new
screen's section is not history: #5005 raised the ceiling from 8000 to 8050 for
Import Paid Bookings, #4810 raised it from 8050 to 8400 for the nine
hub-root landings, and ALP-947 raised it from 8400 to 8500 for the Help bubble's
Diagnostics tab, which is on every admin page and on `/finance` and had no
section. The map was full on `main` each time.

| Document | Ceiling |
| --- | ---: |
| `docs/UX_FLOW_MAP.md` | 8500 |
