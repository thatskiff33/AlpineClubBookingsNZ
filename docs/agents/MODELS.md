# Models and Effort

**Audience: agent.** Last reviewed **29 Dec 2026**. Re-check this page when a
new model ships; if it is more than three months old, treat the names below as
possibly stale and say so in your brief.

[`AGENTS.md`](../../AGENTS.md) → "Model selection" is the policy: the
orchestrator chooses model and effort per task, preferring the least costly
combination expected to meet the quality bar, and `xhigh` is the ceiling. This
page names the current models so that policy can be applied. It is a default,
not a routing table — depart from it with a one-line reason in the brief.

## Why the defaults are the cheaper flagship

Anthropic and OpenAI both name Opus 5.6 and GPT-6.2 Sol as the model to start
with, and both cost a fraction of Fable 5.2 and Astra 6.3. Where the expensive
model's lead is small or unmeasured, the usage saving wins.

| Comparison | Where the default is as good or better | Where it falls short |
| --- | --- | --- |
| Opus 5.6 vs Fable 5.2 | Agentic coding. No published head-to-head yet; the last one measured the models before them (Anthropic, SWE-bench Pro subset: Opus 5.5 at `medium` 92.8%, Fable 5.1 at `high` 92.3%, about 1/5 the cost per solved task) | Demanding reasoning and long-horizon agentic work, or when Opus at higher effort still falls short: Anthropic recommends Fable there |
| Sol 6.2 vs Astra 6.3 | OpenAI's go-to for everyday work, coding included, at 1/4 the token price | OpenAI's "hardest projects"; no published head-to-head for coding, code review or security |

Token prices are 2× (Fable over Opus) and 4× (Astra over Sol); subscription
usage is not a direct conversion, and retries, context and effort all count.

## Defaults

| Work | Claude Code | Codex | Effort |
| --- | --- | --- | --- |
| Orchestrator | Opus 5.6 | Sol 6.2 | `medium`; `high` for a gated wave; `xhigh` for long unattended Critical runs |
| Implementor — gated area (money, capacity, lifecycle, schema, auth, providers) | Opus 5.6 | Sol 6.2 | `high` |
| Implementor — well-specified Low/Medium work, docs, UI copy | Sonnet 5.6 | Sol 6.2 | `medium` |
| Review lens — correctness, invariants, concurrency, security, money | Opus 5.6 | Sol 6.2 | `high`; `xhigh` for a Critical security or money lens |
| Review lens — UX, docs, drift | Sonnet 5.6 | Sol 6.2 | `medium` |
| Search, extraction, mechanical checks with checkable output | Haiku 5.5 or Sonnet 5.6 | Luna | `low` |
| Planning and blueprints for High/Critical work | Opus 5.6 | Sol 6.2 | `high`–`xhigh` |

Exact identifiers: Claude aliases `opus` (Opus 5.6), `sonnet` (Sonnet 5.6),
`haiku` (Haiku 5.5), `fable` (Fable 5.2); Codex slugs `gpt-6.2-sol`,
`gpt-6-luna`, `gpt-6.3-astra`, `gpt-6.1-terra`. Older slugs such as
`gpt-6-sol`, `gpt-6-astra` and `gpt-5.6-sol` are superseded — don't pick them
by accident. The Codex role files still pin `gpt-6.1-sol`, the previous Sol.

Every model here has an effort setting, Haiku 5.5 included. Keep Haiku to
bounded, verifiable tasks. Prefer Luna to Terra for cheap bounded work: it
costs a tenth as much.

## Escalating to Fable 5.2 or Astra

Escalate only when one of these is true, and say which in the brief:

- the default at `xhigh` has produced a wrong answer on this task twice, after
  context and instructions were checked;
- the task is in a category in the "falls short" column above and the result
  cannot be cheaply verified.

Never escalate silently, never as a fallback when a model is unavailable, and
never above `xhigh`.

## Setting model and effort

What a subagent actually runs on, first match wins:

- **Claude Code.**
  1. a `model` or `effort` passed on the `Agent` call;
  2. the role definition in [`.claude/agents/`](../../.claude/agents/):
     `implementor` and `reviewer` set both model and effort, `explorer` sets
     only its model;
  3. otherwise the main session's model, and for effort the user's
     per-model default (`modelSettings` in `settings.json`) or the session's.

  A launch with no role (`general-purpose`, a fork) takes step 3 for both.
- **Codex.**
  1. launch flags, `-m <model>` and `-c model_reasoning_effort=<level>`;
  2. the role file in [`.codex/agents/`](../../.codex/agents/), which sets both
     model and effort for all three roles;
  3. the `[agents]` subagent default in
     [`.codex/config.toml`](../../.codex/config.toml), read only in a trusted
     project;
  4. otherwise the session's own.

  The profiles in [`codex/profiles`](codex/profiles/README.md) set only
  sandbox, network and approval.

A role default is a starting point, not a requirement. Choose per task as
`AGENTS.md` → "Model selection" says, state the choice on the launch, and
never exceed `xhigh` whichever source sets it. Check the effective model
where the runtime shows it, and report any substitution.

## Sources

- Anthropic, [Models overview](https://platform.claude.com/docs/en/about-claude/models/overview),
  [Effort](https://platform.claude.com/docs/en/build-with-claude/effort),
  [Prompting Opus 5.6](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-6)
  and [Optimizing for cost and intelligence](https://platform.claude.com/docs/en/about-claude/models/optimizing-for-cost-and-intelligence).
- OpenAI, the [model catalogue](https://developers.openai.com/api/docs/models)
  and [Codex models](https://learn.chatgpt.com/docs/models).
- Vendor benchmarks, not measurements of this repository.
