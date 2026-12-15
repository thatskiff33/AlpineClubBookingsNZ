<!-- #5308: this pull request's notes file, named from its head ref
     `task/tokoroa-alpine-club-incorporated/alp-908`. `verify` reads it only
     for a section the description lacks. pr-notes/README.md is the format. -->

## Plan Deviation

- None

## Concurrency And Lock Impact

- [ ] N/A — no transaction, lifecycle, capacity, settlement, credit, webhook,
      cron, or concurrency-sensitive writer changed.
- Writer class(es), canonical lock key(s), and acquisition order: No writer changed. The one write is the existing `POST /api/admin/integrations/credentials` credential write (`setIntegrationCredential`, last-write-wins with `expect: any`), unchanged and called from a new screen; no lock key is added or reordered.
- Immutable pre-lock key source and mutable under-lock re-read: None: no lock is taken by the new code.
- Status-guarded claim and proof that a lost claim runs no side effect: None: no status transition. Two Full Admins saving at once leave the later key, as on every other credential card.
- Relevant open/last-10 PR numbers, counterpart writers/tests, and compatibility evidence: #5809 (menu paths in the same sentences, merged); credentials route tests extended for `anthropic-diagnostics`. `ai-diagnostics-config.ts` and `ai-assistant-config.ts` change only where their provider names and state type come from.
- Provider calls inside a transaction (write `None`, or justify the bounded exception from `docs/CONCURRENCY_AND_LOCKING.md`): None
