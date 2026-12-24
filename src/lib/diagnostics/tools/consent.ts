/**
 * AI Diagnostics — the INVESTIGATION CONSENT LEDGER (AID-7a, #2785; contract in
 * ADR-004 §1; owner decisions on #2378, 11 Aug 2026).
 *
 * ADR-004 §1 says a tool surfaces personal fields "only when the operator has
 * explicitly included that specific record". Until this module existed,
 * `surfacesPersonalData` was a declaration with no consumer: the flag recorded that
 * a row could identify a person and gated nothing at all, which the booking pack's
 * own docs disclosed in as many words. This is the gate.
 *
 * WHY IT IS A LEDGER AND NOT ONE RECORD. The obvious design — consent is one
 * `{kind, id}` pair, and an entry runs when its argument equals that id — cannot
 * drive the tool graph it has to drive. The flagship investigation ("why will this
 * booking not confirm?") crosses record kinds by the registry's OWN authored
 * guidance: `booking_block_state`'s scope text says, of the subscription blocker,
 * "its absence on a priced draft or a confirmed booking says nothing about the
 * owner's subscription; member_eligibility_state answers that". A booking-scoped
 * consent refuses that second call on both the kind and the argument. So consent is
 * granted over a bounded INVESTIGATION, which is exactly what epic #2369's owner
 * comment authorises: "for an explicit bounded investigation the agent may receive
 * the personal and financial information reasonably required… the restriction is
 * against unrestricted or bulk access, not against useful per-record evidence."
 *
 * THE FOUR RULES THAT KEEP "BOUNDED" TRUE:
 *
 *  1. SEEDED ONLY FROM WHAT THE OPERATOR PICKED. Entries with origin
 *     `operator_selected` come from the request's selected records, which the ask
 *     route must have re-resolved through the operator's own authority first (the
 *     owner's 3 Aug directive: client-provided record values are selectors only).
 *     This module cannot check that — it has no database — so it is stated as the
 *     caller's obligation on `createDiagnosticsConsentLedger` and asserted there.
 *  2. EXTENDED ONLY BY THE SERVER, FROM SERVER-OWNED PROJECTIONS. The only way to
 *     add an entry after seeding is `absorbRelatedRecordRefs`, which reads only the
 *     PROJECTED fields an entry DECLARES as related-record refs, only after a
 *     successful and audited call, and only for a call whose own record was already
 *     consented. Never from model text, never from free text, never from the client,
 *     never from a failed call. The projections are closed sets built by typed
 *     helpers, so a booking note an attacker wrote cannot become an id here.
 *  3. ONE HOP FROM THE OPERATOR'S OWN CHOICE. Absorption runs only when the calling
 *     entry's own record has origin `operator_selected`. A derived record can be
 *     READ (that is the point) but cannot be used to derive further, so the reachable
 *     set is the operator's selections plus their direct links — and not a walk of
 *     the club's membership graph one family link at a time. The plan did not state a
 *     depth bound; without one there is no bound at all. A `search_joined` record
 *     (below) is in the same position as a derived one: readable, and a dead end.
 *  4. ONE QUESTION, AND NEVER PERSISTED. Nothing here is written to a database, a
 *     cookie or a session, so no consent survives the process. That alone does not
 *     make "reset on a new submission / a changed record / a changed investigation"
 *     automatic, and saying it did was the honest gap in the first cut of this
 *     module: a multi-turn loop that built the ledger once when a conversation opened
 *     would read, on turn two, records absorbed under a tick the operator had since
 *     cleared. So the rule is ENFORCED rather than described. `bindToLoopSession`
 *     attaches the ledger to the FIRST `DiagnosticsToolSession` it serves — the
 *     substrate's own "one session per operator question" unit — and refuses a
 *     second. A new submission opens a new session, the stale ledger refuses it, and
 *     `invoke.ts` turns that into a no-rows `internal_error` rather than a read on
 *     withdrawn consent. Building a fresh ledger per submission is therefore not an
 *     instruction the AID-7 loop can forget: it is the only thing that works.
 *
 * WHAT THE OWNER LOOSENED ON 18 DEC 2026 (ALP-945), AND WHAT STILL BOUNDS IT.
 *
 *  - BEING IN THE LEDGER IS ENOUGH TO READ A RECORD'S STATE. The personal-details
 *    tick now gates only the entries that can return a name, an email address or
 *    typed text (`requiresPersonalDetailsTick` in `personal-detail.ts` is the one place that
 *    decides which). The TEXT of rules 1-4 is untouched, but what they reach is
 *    not: before ALP-945 every per-record entry flagged `surfacesPersonalData`
 *    needed the tick, so those reads neither ran nor absorbed a link without it.
 *    Now a chosen record's state is read with NO TICK AT ALL, and that read absorbs
 *    its declared links (rule 3), so the state of records one step from the chosen
 *    one is readable with no tick too.
 *    That reach is an owner decision in its own right, recorded on the pull
 *    request (https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5860#issuecomment-7845491654):
 *
 *      DECIDED, 19 Dec 2026 (owner, decision pop-up in the Sekreton lane session):
 *      "Yes, one step (Recommended)". With no tick at all, the assistant may read
 *      the state of records directly linked to the one chosen, one step only
 *      (identifiers-only reads). Names, emails and typed text still need the
 *      personal-details tick.
 *  - A HIT OF AN EXACT SEARCH MAY JOIN, with origin `search_joined`. This is the one
 *    relaxation of rule 1: with the search tick on, the assistant — not the operator
 *    — chooses which exactly-searched record to read. `absorbSearchHits` bounds it
 *    four ways: the search entry must DECLARE the projected field and its exact
 *    modes, the call must have used one of those modes (a reference, an id, a whole
 *    email address; never a name prefix, a mobile number or an amount), the value
 *    must be id-shaped, and at most `DIAGNOSTICS_CONSENT_SEARCH_JOIN_MAX` records
 *    join one question. A joined record follows no links (rule 3), and it lasts for
 *    the one question (rule 4).
 *  - THE CAP IS THE BOUND ON HOW MANY; THE EXACT MODES ONLY DECIDE WHICH CALL ADDS
 *    ONE. Nothing checks where the assistant got the identifier it searched for, so
 *    an id a list search returned, or one shown on a record it already found, can be
 *    searched exactly and join like any other. A hit of a name or lodge-night search
 *    is not unreachable; it is unreachable without a second, exact search that
 *    spends one of the question's places. Never describe the exact-mode rule or
 *    rule 3 as keeping a particular record out — only the number does that.
 *
 * THE MODEL CAN NEVER WRITE TO IT DIRECTLY. There is no public method that takes an
 * arbitrary identifier. `absorbRelatedRecordRefs` and `absorbSearchHits` are instance
 * methods rather than the free function the plan sketched precisely so the mutator
 * can stay `#private`: a free function would have needed a public `add`, and a public
 * `add` is a seam a later caller could reach with a value the model chose. What the
 * model CAN do since ALP-945 is choose which exact search to run — and what comes
 * back is a row the server projected, not the text the model sent.
 *
 * PURE. No IO, no clock, no database. That is what lets `invoke.ts` hold one of
 * these without acquiring a dependency, and what lets the rules above be tested
 * exhaustively.
 */

import { DIAGNOSTICS_CONSENT_SEARCH_JOIN_MAX } from "../consent-copy";
import type { DiagnosticsSearchHitRefs } from "./personal-detail";
import {
  DIAGNOSTICS_CONSENT_RECORD_KINDS,
  type DiagnosticsConsentRecordKind,
  type DiagnosticsRelatedRecordRef,
  type DiagnosticsToolRow,
} from "./types";

/**
 * The identifier shape the ledger will hold.
 *
 * It mirrors `RECORD_ID` in `packs/finance-shared.ts` — a 20-40 character lowercase
 * alphanumeric cuid, the shape every per-record entry's argument schema accepts —
 * and is RESTATED here rather than imported because `packs/` imports from `tools/`
 * and never the other way round. `consent.test.ts` reconciles the two against the
 * real schema, so a future widening on either side fails a test rather than drifting.
 *
 * Restating it is also what makes the ledger safe against the projection helpers'
 * own sentinels: `recordRefOrNull` returns the literal `(unparseable)` for a value
 * that is not id-shaped and the entries coalesce a missing ref to `""`. Neither can
 * match this pattern, so neither can enter the ledger as a record.
 *
 * IT IS DELIBERATELY NARROWER THAN `PROJECTABLE_RECORD_REF`, which admits
 * `[A-Za-z0-9_-]` because "this codebase does hand-set ids in imports, fixtures and
 * migrations". The ledger tracks the ARGUMENT schema instead, and the two must not be
 * reconciled by widening this one: a record whose id no per-record entry will accept
 * cannot be read whatever the ledger says, so consenting to it would only move the
 * refusal one gate later and dress an argument rejection up as a consent decision.
 * What the ledger owes the operator instead is a SIGNAL — `rejectedSelections.
 * malformedId` — so the caller can say "diagnostics cannot read records with that
 * kind of id" rather than leaving them to re-tick a box that was never the problem
 * (#2785 review).
 */
const CONSENT_RECORD_ID = /^[a-z0-9]{20,40}$/;

/**
 * The most records one investigation's ledger may hold.
 *
 * A bound rather than a limit anybody is expected to hit: sixteen tool calls per
 * session, each of which may project up to its own row limit, is enough for a
 * pathological entry to grow this without one. It fails CLOSED — at the cap
 * absorption stops and reports that it stopped, and nothing is evicted, because
 * evicting an operator-selected record to make room for a derived one would revoke
 * consent the operator actually gave.
 */
export const DIAGNOSTICS_CONSENT_LEDGER_MAX_ENTRIES = 128;

/**
 * How a record came to be in the ledger: the operator chose it, the server derived
 * it from a declared field of a read about a record the operator chose, or it was a
 * hit of an exact search the assistant ran with the search tick on (ALP-945).
 */
export type DiagnosticsConsentEntryOrigin =
  | "operator_selected"
  | "derived"
  | "search_joined";

/** A record the ledger can hold, or be asked about. */
export interface DiagnosticsConsentRecordRef {
  kind: DiagnosticsConsentRecordKind;
  id: string;
}

/** One consented record, with its provenance. */
export interface DiagnosticsConsentEntry extends DiagnosticsConsentRecordRef {
  origin: DiagnosticsConsentEntryOrigin;
  /**
   * The consented record this one was derived from; null when the operator picked
   * it, and null when a search found it (a search has no source record).
   */
  derivedFrom: DiagnosticsConsentRecordRef | null;
}

/**
 * What the ledger needs to know about the entry being invoked.
 *
 * A structural shape rather than `DiagnosticsToolEntry`, so this module does not
 * import `define.ts` (which declares these fields and would then import back for the
 * record-kind type — a cycle whose `defineDiagnosticsTool` is `undefined` at module
 * body time, which is the exact bug that split `define.ts` out of `registry.ts`).
 * A registry entry satisfies it structurally.
 */
export interface DiagnosticsConsentToolDeclaration {
  consentRecordKind?: DiagnosticsConsentRecordKind;
  consentRecordArgKey?: string;
  consentRecordKindByArg?: {
    argKey: string;
    kinds: Readonly<Record<string, DiagnosticsConsentRecordKind | null>>;
  };
  relatedRecordRefs?: readonly DiagnosticsRelatedRecordRef[];
  searchHitRefs?: DiagnosticsSearchHitRefs;
}

/** True when this entry reads about ONE named record, so gate 4b governs it. */
export function declaresConsentRecord(
  tool: DiagnosticsConsentToolDeclaration,
): boolean {
  return (
    tool.consentRecordArgKey !== undefined &&
    (tool.consentRecordKind !== undefined ||
      tool.consentRecordKindByArg !== undefined)
  );
}

/**
 * Read one accepted argument WITHOUT invoking a getter. `acceptedArgs` is the parsed
 * argument object, and the code deciding whether a call is consented must never run
 * code the object carries.
 */
function acceptedArgValue(acceptedArgs: unknown, key: string): unknown {
  if (typeof acceptedArgs !== "object" || acceptedArgs === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(acceptedArgs, key);
  if (!descriptor || !("value" in descriptor)) return undefined;
  return descriptor.value;
}

/**
 * The record KIND one invocation is about, or `null` when the entry declares none
 * and when the arguments name a subject no consent kind covers (#2785 review).
 *
 * `null` is a REFUSAL, not a pass: `invoke.ts` treats an entry that reads one named
 * record and cannot say which kind it is as consent refused. That is what makes the
 * `null` values in a `consentRecordKindByArg` map — `manual_refund_task`,
 * `membership_subscription`, `family_request`, a Xero-linked `MemberCredit` — refuse
 * rather than run unbounded: those subjects are real records, but the investigation
 * ledger holds bookings, members and payments only, so there is no inclusion decision
 * that could ever cover them.
 */
function consentRecordKindForArgs(
  tool: DiagnosticsConsentToolDeclaration,
  acceptedArgs: unknown,
): DiagnosticsConsentRecordKind | null {
  if (tool.consentRecordKind !== undefined) return tool.consentRecordKind;
  const byArg = tool.consentRecordKindByArg;
  if (!byArg) return null;
  const discriminant = acceptedArgValue(acceptedArgs, byArg.argKey);
  if (typeof discriminant !== "string") return null;
  // An OWN-property lookup: a subject named `toString` must not resolve through the
  // map's prototype to something that is not a kind at all.
  const mapped = Object.prototype.hasOwnProperty.call(byArg.kinds, discriminant)
    ? byArg.kinds[discriminant]
    : null;
  return isConsentRecordKind(mapped) ? mapped : null;
}

export interface CreateDiagnosticsConsentLedgerInput {
  /**
   * The operator's tick for reading the names, email addresses and typed text of the
   * records in the investigation. Default OFF at every layer; this field is the
   * server's record of what the request actually carried. The panel holds the tick
   * for the conversation (owner decision, 18 Dec 2026, ALP-945), and still sends it
   * with every question — nothing is remembered here.
   */
  recordConsentGranted: boolean;
  /**
   * Whether that tick also covers a personal read about NO selected record: naming the
   * member recorded against an audit event (ALP-946). True only when the tick was made
   * under the current wording (`DIAGNOSTICS_CONSENT_WORDING_VERSION`), which the caller
   * decides. Left out, it is false, and it grants nothing without the tick itself.
   */
  unselectedPersonalReadsGranted?: boolean;
  /**
   * The operator's tick allowing the MODEL to run record search (owner decision,
   * #2378 Q2, 11 Aug 2026, overriding the operator-only recommendation). Default OFF,
   * never persisted, and sent with every question like the tick above.
   */
  peopleSearchGranted: boolean;
  /**
   * The records the operator selected for this investigation.
   *
   * THE CALLER MUST HAVE REVALIDATED THESE server-side, under this actor's own
   * freshly-read authority, before passing them: they arrive from a browser and are
   * selectors, not facts. An id this module cannot recognise as id-shaped is refused
   * rather than trusted, and counted in `rejectedSelections.malformedId` so the
   * caller can SAY SO to the operator — but that check is a backstop for a malformed
   * value, not a substitute for the re-resolution.
   */
  selectedRecords: readonly DiagnosticsConsentRecordRef[];
}

/** What one absorption did. Returned so a caller can audit or assert on it. */
export interface DiagnosticsConsentAbsorption {
  /** Records newly added to the ledger. */
  absorbed: number;
  /** True when at least one candidate was dropped because the ledger is full. */
  capReached: boolean;
}

function ledgerKey(kind: DiagnosticsConsentRecordKind, id: string): string {
  return `${kind}:${id}`;
}

function isConsentRecordKind(
  value: unknown,
): value is DiagnosticsConsentRecordKind {
  return (
    typeof value === "string" &&
    (DIAGNOSTICS_CONSENT_RECORD_KINDS as readonly string[]).includes(value)
  );
}

function isConsentRecordId(value: unknown): value is string {
  return typeof value === "string" && CONSENT_RECORD_ID.test(value);
}

/**
 * The record ONE invocation is about, read from the arguments the entry's own schema
 * already accepted — or `null` when the entry declares no record, or the accepted
 * arguments do not carry a usable one.
 *
 * `null` is a REFUSAL for a gated entry, not a pass: `invoke.ts` treats "no declared
 * record" on an entry that surfaces personal data OR reads one named record as
 * consent refused, so a declaration that goes missing closes the gate rather than
 * opening it.
 */
export function consentedRecordForToolCall(
  tool: DiagnosticsConsentToolDeclaration,
  acceptedArgs: unknown,
): DiagnosticsConsentRecordRef | null {
  const argKey = tool.consentRecordArgKey;
  if (argKey === undefined) return null;
  const kind = consentRecordKindForArgs(tool, acceptedArgs);
  if (kind === null) return null;
  const id: unknown = acceptedArgValue(acceptedArgs, argKey);
  if (!isConsentRecordId(id)) return null;
  return { kind, id };
}

/**
 * One investigation's consent, held by the server for the life of one request.
 *
 * Its state is `#private` in the JavaScript sense, not merely `private` in the
 * TypeScript sense: the entries are unreachable from a caller that has the object,
 * so the only ways to change them are the three this class offers — seeding at
 * construction, and `absorbRelatedRecordRefs` and `absorbSearchHits` under the rules
 * in the module docblock.
 *
 * "FOR ONE REQUEST" IS ENFORCED, not assumed: `bindToLoopSession` ties the instance
 * to the first tool session it serves and refuses a second, so a loop that kept one
 * across submissions gets no rows rather than stale consent (rule 4).
 */
export class DiagnosticsConsentLedger {
  /** The operator's tick for names, email addresses and typed text, as this request carried it. */
  readonly recordConsentGranted: boolean;
  /** Whether that tick, under its current wording, also covers reads about no selected record. */
  readonly unselectedPersonalReadsGranted: boolean;
  /** The operator's tick allowing the model to run record search, as this request carried it. */
  readonly peopleSearchGranted: boolean;
  /**
   * The selections that were dropped at construction, BY CAUSE (#2785 review).
   *
   * Two causes with two different operator remedies, which one counter conflated
   * into "some of your selections were not valid record ids" — advice that sends an
   * operator to re-check ids that were perfectly good. The caller (#2378) must tell
   * them apart before it says anything:
   *
   *  - `malformedId` — the id is not the shape any per-record entry accepts (see
   *    `CONSENT_RECORD_ID`). The honest sentence is that diagnostics cannot read a
   *    record with that kind of id, not that the operator should try again.
   *  - `overCap` — the id was fine and the investigation was already at
   *    `DIAGNOSTICS_CONSENT_LEDGER_MAX_ENTRIES`. The remedy is a narrower question.
   */
  readonly rejectedSelections: { malformedId: number; overCap: number };

  readonly #entries: Map<string, DiagnosticsConsentEntry>;

  /**
   * The ONE question's tool session this ledger serves, once it has served one.
   * `undefined` until the first invocation binds it; see `bindToLoopSession`.
   */
  #boundSession: object | undefined;

  constructor(input: CreateDiagnosticsConsentLedgerInput) {
    this.recordConsentGranted = input.recordConsentGranted === true;
    this.unselectedPersonalReadsGranted =
      this.recordConsentGranted && input.unselectedPersonalReadsGranted === true;
    this.peopleSearchGranted = input.peopleSearchGranted === true;
    this.#entries = new Map();
    this.#boundSession = undefined;

    let malformedId = 0;
    let overCap = 0;
    for (const selection of input.selectedRecords) {
      if (
        !isConsentRecordKind(selection?.kind) ||
        !isConsentRecordId(selection?.id)
      ) {
        malformedId += 1;
        continue;
      }
      if (this.#entries.size >= DIAGNOSTICS_CONSENT_LEDGER_MAX_ENTRIES) {
        overCap += 1;
        continue;
      }
      const key = ledgerKey(selection.kind, selection.id);
      if (this.#entries.has(key)) continue;
      this.#entries.set(key, {
        kind: selection.kind,
        id: selection.id,
        origin: "operator_selected",
        derivedFrom: null,
      });
    }
    this.rejectedSelections = { malformedId, overCap };
  }

  /**
   * Claim this ledger for ONE question's tool session, and refuse a second (rule 4).
   *
   * The first caller binds it; every later caller must present the SAME session
   * object or be refused. Identity comparison rather than an id because the session
   * has no id to compare and needs none: one question's loop holds exactly one
   * session object, so "same object" is precisely "same question", and nothing a
   * caller can name from outside can forge it.
   *
   * A LEDGER THAT GRANTS NOTHING IS EXEMPT, and that exemption is safe rather than
   * convenient: `createEmptyDiagnosticsConsentLedger` has both ticks off and no
   * entries, absorption requires a source record already in the ledger with origin
   * `operator_selected`, and a search hit joins only while the search tick is on —
   * so an empty ledger can never gain an entry and can never grant anything to
   * anybody. Binding it would only make the fail-closed default fail differently on
   * its second use.
   */
  bindToLoopSession(session: object): boolean {
    if (this.#grantsNothing()) return true;
    if (this.#boundSession === undefined) {
      this.#boundSession = session;
      return true;
    }
    return this.#boundSession === session;
  }

  #grantsNothing(): boolean {
    return (
      !this.recordConsentGranted &&
      !this.peopleSearchGranted &&
      this.#entries.size === 0
    );
  }

  /** How many records this investigation covers. */
  get size(): number {
    return this.#entries.size;
  }

  /** True when this exact record is covered by this investigation's consent. */
  has(kind: DiagnosticsConsentRecordKind, id: string): boolean {
    return this.#entries.has(ledgerKey(kind, id));
  }

  /** How this record came to be covered, or `null` when it is not covered. */
  originOf(
    kind: DiagnosticsConsentRecordKind,
    id: string,
  ): DiagnosticsConsentEntryOrigin | null {
    return this.#entries.get(ledgerKey(kind, id))?.origin ?? null;
  }

  /** A copy of the ledger, for assertions and operator-facing summaries. */
  entries(): DiagnosticsConsentEntry[] {
    return [...this.#entries.values()].map((entry) => ({ ...entry }));
  }

  /**
   * How many records an exact search added to this question (ALP-945). The answer's
   * provenance line states it, so an operator can see that the assistant read
   * records they did not choose — a count, never which.
   */
  get searchJoinedCount(): number {
    let joined = 0;
    for (const entry of this.#entries.values()) {
      if (entry.origin === "search_joined") joined += 1;
    }
    return joined;
  }

  /**
   * Extend the investigation with the records THIS ENTRY DECLARED it projects, from
   * the rows it actually returned.
   *
   * Every guard below is load-bearing, and each one is a way this could have become
   * an id oracle:
   *
   *  - the entry must DECLARE the field, so a projection that happens to contain an
   *    identifier does not silently widen consent;
   *  - the calling entry's own record must be in the ledger with origin
   *    `operator_selected` (rule 3 — one hop);
   *  - the value must be a string of exactly the id shape, which excludes both
   *    projection sentinels (`(unparseable)` and `""`);
   *  - the rows are the PROJECTED rows, so the value has already been through the
   *    entry's fixed column allowlist, redaction and per-field cap.
   *
   * The caller must only call it after a SUCCESSFUL, AUTHORISED, AUDITED invocation —
   * `invoke.ts` is the only caller and does exactly that.
   */
  absorbRelatedRecordRefs(input: {
    tool: DiagnosticsConsentToolDeclaration;
    acceptedArgs: unknown;
    rows: readonly DiagnosticsToolRow[];
  }): DiagnosticsConsentAbsorption {
    const declared = input.tool.relatedRecordRefs ?? [];
    if (declared.length === 0) return { absorbed: 0, capReached: false };

    const source = consentedRecordForToolCall(input.tool, input.acceptedArgs);
    if (!source) return { absorbed: 0, capReached: false };
    if (this.originOf(source.kind, source.id) !== "operator_selected") {
      return { absorbed: 0, capReached: false };
    }

    let absorbed = 0;
    let capReached = false;
    for (const row of input.rows) {
      for (const ref of declared) {
        if (!isConsentRecordKind(ref.kind)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(row, ref.field);
        if (!descriptor || !("value" in descriptor)) continue;
        const id: unknown = descriptor.value;
        if (!isConsentRecordId(id)) continue;
        const key = ledgerKey(ref.kind, id);
        if (this.#entries.has(key)) continue;
        if (this.#entries.size >= DIAGNOSTICS_CONSENT_LEDGER_MAX_ENTRIES) {
          capReached = true;
          continue;
        }
        this.#entries.set(key, {
          kind: ref.kind,
          id,
          origin: "derived",
          derivedFrom: { kind: source.kind, id: source.id },
        });
        absorbed += 1;
      }
    }
    return { absorbed, capReached };
  }

  /**
   * Let the hits of an EXACT search join the investigation (owner decision, 18 Dec
   * 2026, ALP-945: "any exact search the assistant runs").
   *
   * This is the one way a record the operator did not choose, and that is not linked
   * to one they chose, becomes readable — so every guard is a bound on how far text
   * the assistant read can steer it:
   *
   *  - THE SEARCH TICK MUST BE ON. `invoke.ts` only reaches a model-run search with
   *    it on, but the check is repeated here so a ledger that grants nothing can
   *    never gain an entry (the exemption in `bindToLoopSession` depends on that);
   *  - the entry must DECLARE which projected field is the hit's own record id;
   *  - THE CALL MUST HAVE USED AN EXACT MODE. A reference, an id or a whole email
   *    address names a record, or the few that share it: a booking reference is the
   *    first eight characters of an id, and a dependent can share a parent's email
   *    address. A name prefix, a mobile number, an owner, a span of lodge nights, a
   *    bank reference or an amount names a crowd, and a hit from one of those never
   *    joins;
   *  - the value must be a string of exactly the id shape;
   *  - AT MOST `DIAGNOSTICS_CONSENT_SEARCH_JOIN_MAX` JOIN ONE QUESTION, counted across
   *    every search in it. A hit already in the ledger keeps the origin it has and
   *    uses none of the allowance.
   *
   * THERE IS DELIBERATELY NO CHECK ON WHAT THE OPERATOR TYPED. The owner was asked
   * whether a hit should join only when its identifier appears in the question, and
   * chose the broader rule; the cap and the exact-mode rule are the bound instead.
   * NOR IS THERE ONE ON WHERE THE ASSISTANT GOT THE IDENTIFIER. An id from an earlier
   * result — a row of a list search, a field of a record already found — joins when
   * it is searched exactly, and takes one of the same places. So the exact-mode rule
   * makes every extra record cost a search of its own, and the cap is the whole
   * bound on how many (`consent.test.ts` pins this, so no doc may claim more).
   *
   * A joined record is origin `search_joined`, which `absorbRelatedRecordRefs` does
   * not hop from: it can be read, and it leads nowhere.
   *
   * The caller must only call it after a SUCCESSFUL, AUTHORISED, AUDITED invocation —
   * `invoke.ts` is the only caller and does exactly that.
   */
  absorbSearchHits(input: {
    tool: DiagnosticsConsentToolDeclaration;
    acceptedArgs: unknown;
    rows: readonly DiagnosticsToolRow[];
  }): DiagnosticsConsentAbsorption {
    const none = { absorbed: 0, capReached: false };
    const declared = input.tool.searchHitRefs;
    if (!declared) return none;
    if (!this.peopleSearchGranted) return none;
    if (!isConsentRecordKind(declared.kind)) return none;
    const arm = acceptedArgValue(input.acceptedArgs, declared.armArgKey);
    if (typeof arm !== "string" || !declared.exactArms.includes(arm)) return none;

    let joined = this.searchJoinedCount;
    let absorbed = 0;
    let capReached = false;
    for (const row of input.rows) {
      const descriptor = Object.getOwnPropertyDescriptor(row, declared.field);
      if (!descriptor || !("value" in descriptor)) continue;
      const id: unknown = descriptor.value;
      if (!isConsentRecordId(id)) continue;
      const key = ledgerKey(declared.kind, id);
      if (this.#entries.has(key)) continue;
      if (
        joined >= DIAGNOSTICS_CONSENT_SEARCH_JOIN_MAX ||
        this.#entries.size >= DIAGNOSTICS_CONSENT_LEDGER_MAX_ENTRIES
      ) {
        capReached = true;
        continue;
      }
      this.#entries.set(key, {
        kind: declared.kind,
        id,
        origin: "search_joined",
        derivedFrom: null,
      });
      joined += 1;
      absorbed += 1;
    }
    return { absorbed, capReached };
  }
}

/**
 * Build one investigation's ledger. See
 * `CreateDiagnosticsConsentLedgerInput.selectedRecords` for the caller's
 * revalidation obligation.
 */
export function createDiagnosticsConsentLedger(
  input: CreateDiagnosticsConsentLedgerInput,
): DiagnosticsConsentLedger {
  return new DiagnosticsConsentLedger(input);
}

/**
 * A ledger that consents to nothing — the fail-closed default for any caller that
 * has no operator decision to represent (a background path, a test, a route that
 * has not built one yet).
 *
 * A FACTORY AND NOT A SHARED CONSTANT, deliberately. A module-level singleton would
 * be one object every request holds a reference to, and `absorbRelatedRecordRefs`
 * mutates the object it is called on — so one shared instance would let consent leak
 * between requests, which is the single worst failure this module could have.
 */
export function createEmptyDiagnosticsConsentLedger(): DiagnosticsConsentLedger {
  return new DiagnosticsConsentLedger({
    recordConsentGranted: false,
    peopleSearchGranted: false,
    selectedRecords: [],
  });
}
