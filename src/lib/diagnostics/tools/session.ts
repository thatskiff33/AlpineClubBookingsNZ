/**
 * AI Diagnostics — the BOUNDED tool loop (AID-5, #2374; contract in ADR-005 §3).
 *
 * A diagnostics answer is an agentic loop: the model asks for a tool, reads the
 * result, and may ask again. Two things have to be finite for that to be safe,
 * and they are different things:
 *
 *  - PROVIDER ROUNDS bound the money. AID-2 already owns that number
 *    (`DIAGNOSTICS_MAX_TOOL_ROUNDS`) because each round reserves budget before it
 *    spends. This module holds the loop to it.
 *  - TOOL CALLS bound the database. A single round can ask for several tools, so
 *    rounds alone do not bound the reads. `maxToolCallsPerRound` and
 *    `maxToolCallsPerSession` do.
 *
 * A third bound is on PEOPLE: `claimEventActorLookup` counts the audit events whose
 * recorded member may be named, because those reads are about no selected record and
 * nothing else would bound them (owner decision, 18 Dec 2026, ALP-946).
 *
 * The session is an explicit object rather than ambient state because the bound
 * must belong to ONE operator's ONE question. A module-level counter would either
 * leak between concurrent admins or reset per process, and both are the kind of
 * "limit that is not really a limit" this exists to avoid.
 *
 * FAIL CLOSED: a claim is only granted when it can be proven to be within every
 * bound. An unstarted session grants nothing.
 */

import { DIAGNOSTICS_MAX_TOOL_ROUNDS } from "@/lib/ai-diagnostics-usage";
import { DIAGNOSTICS_EVENT_ACTOR_LOOKUP_MAX } from "@/lib/diagnostics/consent-copy";

import { DIAGNOSTICS_TOOL_BOUNDS } from "./types";

export interface DiagnosticsToolSessionLimits {
  maxRounds: number;
  maxToolCallsPerRound: number;
  maxToolCallsPerSession: number;
}

export const DIAGNOSTICS_TOOL_SESSION_LIMITS: DiagnosticsToolSessionLimits = {
  maxRounds: DIAGNOSTICS_MAX_TOOL_ROUNDS,
  maxToolCallsPerRound: DIAGNOSTICS_TOOL_BOUNDS.maxToolCallsPerRound,
  maxToolCallsPerSession: DIAGNOSTICS_TOOL_BOUNDS.maxToolCallsPerSession,
};

export interface DiagnosticsToolSessionStats {
  roundIndex: number;
  roundsStarted: number;
  callsThisRound: number;
  callsThisSession: number;
}

/** Distinct audit events, so an event looked up twice is still one event. */
export interface DiagnosticsEventActorCounts {
  /** Events a lookup returned, named or not. */
  found: number;
  /** Those whose recorded member was named. Never more than `found`. */
  named: number;
}

export interface DiagnosticsToolSession {
  readonly limits: DiagnosticsToolSessionLimits;
  /**
   * Open the next provider round. Called by the answer loop (AID-7, #2378)
   * BEFORE it reserves budget, so an exhausted loop never reserves.
   */
  beginRound(): { ok: true; roundIndex: number } | { ok: false; reason: "round_limit_exceeded" };
  /**
   * Claim one tool invocation inside the current round. Refuses when no round is
   * open, when this round has used its calls, or when the session has.
   */
  claimToolCall():
    | { ok: true; roundIndex: number }
    | { ok: false; reason: "call_budget_exhausted" };
  /**
   * Claim one of this question's `DIAGNOSTICS_EVENT_ACTOR_LOOKUP_MAX` event-actor
   * lookups. ONE COUNT FOR ALL FIVE DOMAINS, because the promise the operator reads
   * beside the tick is about the question, not about a tool. A claim is spent when it
   * is granted, whether or not the read then succeeds. It is separate from the tool
   * call the same invocation already claimed.
   */
  claimEventActorLookup():
    | { ok: true }
    | { ok: false; reason: "event_actor_limit_reached" };
  /** Record that an event-actor lookup returned one event, and whether it named anybody. */
  noteEventActor(event: { eventRef: string; named: boolean }): void;
  /** What this question's lookups returned, for the provenance line: counts, never whom. */
  eventActors(): DiagnosticsEventActorCounts;
  stats(): DiagnosticsToolSessionStats;
}

/**
 * A fresh, per-question tool session. `limits` is overridable ONLY downwards:
 * an override that tried to raise a bound is clamped to the shipped ceiling, so
 * a caller (or a future route with a config value) cannot widen the loop.
 */
export function createDiagnosticsToolSession(
  overrides: Partial<DiagnosticsToolSessionLimits> = {},
): DiagnosticsToolSession {
  const clamp = (requested: number | undefined, ceiling: number): number => {
    if (requested === undefined) return ceiling;
    const value = Math.trunc(requested);
    if (!Number.isFinite(value) || value < 0) return 0;
    return Math.min(value, ceiling);
  };

  const limits: DiagnosticsToolSessionLimits = {
    maxRounds: clamp(overrides.maxRounds, DIAGNOSTICS_TOOL_SESSION_LIMITS.maxRounds),
    maxToolCallsPerRound: clamp(
      overrides.maxToolCallsPerRound,
      DIAGNOSTICS_TOOL_SESSION_LIMITS.maxToolCallsPerRound,
    ),
    maxToolCallsPerSession: clamp(
      overrides.maxToolCallsPerSession,
      DIAGNOSTICS_TOOL_SESSION_LIMITS.maxToolCallsPerSession,
    ),
  };

  // -1 means "no round open yet", so `claimToolCall` before `beginRound` refuses
  // rather than defaulting into round 0.
  let roundIndex = -1;
  let roundsStarted = 0;
  let callsThisRound = 0;
  let callsThisSession = 0;
  let eventActorLookups = 0;
  const eventActors = new Map<string, boolean>();

  return {
    limits,
    beginRound() {
      if (roundsStarted >= limits.maxRounds) {
        return { ok: false, reason: "round_limit_exceeded" };
      }
      roundIndex = roundsStarted;
      roundsStarted += 1;
      callsThisRound = 0;
      return { ok: true, roundIndex };
    },
    claimToolCall() {
      if (roundIndex < 0) return { ok: false, reason: "call_budget_exhausted" };
      if (callsThisRound >= limits.maxToolCallsPerRound) {
        return { ok: false, reason: "call_budget_exhausted" };
      }
      if (callsThisSession >= limits.maxToolCallsPerSession) {
        return { ok: false, reason: "call_budget_exhausted" };
      }
      callsThisRound += 1;
      callsThisSession += 1;
      return { ok: true, roundIndex };
    },
    claimEventActorLookup() {
      if (eventActorLookups >= DIAGNOSTICS_EVENT_ACTOR_LOOKUP_MAX) {
        return { ok: false, reason: "event_actor_limit_reached" };
      }
      eventActorLookups += 1;
      return { ok: true };
    },
    noteEventActor({ eventRef, named }) {
      eventActors.set(eventRef, named || eventActors.get(eventRef) === true);
    },
    eventActors() {
      const named = [...eventActors.values()].filter(Boolean).length;
      return { found: eventActors.size, named };
    },
    stats() {
      return { roundIndex, roundsStarted, callsThisRound, callsThisSession };
    },
  };
}
