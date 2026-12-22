"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { Stethoscope } from "lucide-react";

import { Button } from "@/components/ui/button";
import { adminHref } from "@/lib/admin-hubs";
import { adminPageLabelById } from "@/lib/admin-menu-path";
import {
  DIAGNOSTICS_WIRE_BOUNDS,
  type DiagnosticsAskRequest,
} from "@/lib/diagnostics/answer/contract";
import {
  DIAGNOSTICS_CONSENT_COPY,
  DIAGNOSTICS_NO_PAGE_CONTEXT_COPY,
  DIAGNOSTICS_SUBJECT_COPY,
} from "@/lib/diagnostics/consent-copy";
import {
  matchDiagnosticsPageRoute,
  selectDiagnosticsQuestionRecord,
} from "@/lib/diagnostics/page-context/match";
import { DIAGNOSTICS_PAGE_CONTEXT_BOUNDS } from "@/lib/diagnostics/page-context/types";

import { DiagnosticsProvenance } from "./diagnostics-provenance";
import {
  DIAGNOSTICS_STILL_WORKING_AFTER_MS,
  type UseDiagnosticsChat,
} from "./use-diagnostics-chat";

/**
 * THE DIAGNOSTICS SURFACE INSIDE THE HELP BUBBLE (AID-7, #2378; owner decisions D8-D10,
 * 12 Aug 2026).
 *
 * IT SHARES AN ENTRY POINT WITH PAGE HELP; IT IS NOT PAGE HELP. #2378 is explicit that
 * AI Diagnostics is "a separate read-only admin investigation product, not Page Help
 * with a different label", and the Q4 correction did not change that — it made the
 * bubble a shared doorway. So this is its own tab, with its own conversation, its own
 * consent controls, its own endpoint and its own provenance. Nothing here is wired to
 * `useHelpChat`, and the two transcripts never mix.
 *
 * WHY ASKING LIVES HERE AND NOT ON THE PAGE (owner decision D8). The page at
 * `/admin/ai-diagnostics` owns setup and status; all asking happens in the bubble, on
 * whichever admin screen the operator is looking at — so the consent tick, the evidence
 * display and the transcript hardening are built and reviewed in ONE place rather than
 * two that drift. It is also why this component shows NO readiness detail: a second
 * readiness surface here is precisely the drift D8 rules out, so a deployment that is
 * not ready says so through the server's own refusal copy, which points at the page.
 *
 * THE TICKS START UNTICKED AND HOLD FOR THE CONVERSATION (owner decision, 18 Dec
 * 2026, ALP-945, relaxing D9). A ticked box turns into a BADGE that says it is on
 * and carries its own Clear, so a permission that outlives the question it was given
 * for is never out of sight. "Start again" clears both. The server still grants per
 * request: the panel sends a held tick again with each question.
 *
 * THE SUBJECT IS SHOWN, AND IT IS THE CONSENT (same decision). Choosing a record —
 * its stethoscope button, or being on a member's own page — is what lets the
 * assistant read that record's state, so the panel says "Asking about: …" for as
 * long as it holds one. A chosen row can be cleared; a record the ADDRESS names
 * cannot, because the way to stop asking about it is to leave its page.
 */

/**
 * FALLBACK view state, read from the URL at ask time (#2816).
 *
 * The primary channel is the page's own PUBLISHED APPLIED state (owner decision
 * 13 Aug 2026) — post-parse values, defaults included — via
 * `usePublishDiagnosticsViewState`. This URL read covers only pages that publish
 * nothing: better than no context, but it is the operator's ADDRESS, not
 * necessarily what the page applied, which is exactly why publication wins.
 *
 * SENT RAW, FILTERED SERVER-SIDE (registry-row allowlists; enum casing
 * normalised there). Client-side rules mirror the server where silence would
 * misrepresent: an overlong value is DROPPED, never truncated — a truncated
 * filter value would tell the model the operator filtered by something they did
 * not — and on a repeated key the FIRST value wins, matching how every page
 * reads its own params (`.get()`), because pages given a repeated key either
 * take the first or reject the lot.
 */
function viewFromLocationSearch():
  | NonNullable<DiagnosticsAskRequest["view"]>
  | undefined {
  if (typeof window === "undefined") return undefined;
  const params = new URLSearchParams(window.location.search);
  const view: NonNullable<DiagnosticsAskRequest["view"]> = {};
  const filters: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  let kept = 0;
  let hasFilters = false;
  for (const [key, rawValue] of params.entries()) {
    if (kept >= DIAGNOSTICS_PAGE_CONTEXT_BOUNDS.maxFilters * 2) break;
    const value = rawValue.trim();
    if (
      !value ||
      value.length > DIAGNOSTICS_PAGE_CONTEXT_BOUNDS.filterValueMaxChars ||
      key.length > DIAGNOSTICS_PAGE_CONTEXT_BOUNDS.filterKeyMaxChars
    ) {
      continue;
    }
    if (key === "tab") {
      if (view.tab === undefined) view.tab = value;
    } else if (key === "step") {
      if (view.step === undefined) view.step = value;
    } else if (key === "status") {
      if (view.status === undefined) view.status = value;
    } else if (key === "errorCode") {
      if (view.errorCode === undefined) view.errorCode = value;
    } else if (!(key in filters)) {
      filters[key] = value;
      hasFilters = true;
      kept += 1;
    }
  }
  if (hasFilters) view.filters = { ...filters };
  return Object.keys(view).length > 0 ? view : undefined;
}

/**
 * The screen the conversation was MOST RECENTLY asked from, when it is not this one.
 *
 * The last operator turn, not the first: ask on bookings, move to payments, ask
 * again, move back to bookings — the first-turn version showed no notice there,
 * even though the immediately preceding answer was about payments. What the
 * sentence claims ("answers from here on are about this screen") is a statement
 * about the previous QUESTION's screen, so that is what it keys on.
 */
function movedScreenNotice(
  messages: UseDiagnosticsChat["messages"],
  pathname: string,
): string | null {
  const last = [...messages]
    .reverse()
    .find((message) => message.role === "operator");
  if (!last?.pathname || last.pathname === pathname) return null;
  return `Your last question was asked from ${last.pathname}. Answers from here on are about the screen you are on now.`;
}

/**
 * What the next question is about, for the "Asking about" chip.
 *
 * THE SERVER'S OWN RULE, NOT A COPY OF IT: `selectDiagnosticsQuestionRecord` is the
 * function the ask route calls to pick the record it seeds, so the chip cannot name a
 * subject the server would not use — a record the address names wins over a chosen
 * row, a chosen row counts only on a page whose route takes a record, and an
 * ill-formed id is no subject at all. Display only: nothing here is sent.
 */
function investigationSubject(
  pathname: string,
  recordId: string | undefined,
  recordSubject: string | undefined,
): { label: string; clearable: boolean } | null {
  const record = selectDiagnosticsQuestionRecord(
    matchDiagnosticsPageRoute(pathname),
    recordId,
  );
  if (!record) return null;
  if (record.from === "address") {
    return {
      label: DIAGNOSTICS_SUBJECT_COPY.pageRecord(record.kind),
      clearable: false,
    };
  }
  return recordSubject ? { label: recordSubject, clearable: true } : null;
}

type ConsentTick = "record" | "search";

/** A held tick, shown in place of its box: what is on, and the button that clears it. */
const BADGE_CLASS =
  "flex items-center justify-between gap-2 rounded-md bg-muted px-2 py-1.5 text-xs";

/** Sized to sit inside a one-line badge; the rest is the `Button` primitive's. */
const CLEAR_BUTTON_CLASS = "h-7 shrink-0 px-2";

/** Written out, not built from the tick's name, so a search for a test id finds it. */
const CONSENT_TICK_TEST_IDS = {
  record: {
    box: "diagnostics-consent-record",
    badge: "diagnostics-consent-record-badge",
    clear: "diagnostics-consent-record-clear",
  },
  search: {
    box: "diagnostics-consent-search",
    badge: "diagnostics-consent-search-badge",
    clear: "diagnostics-consent-search-clear",
  },
} as const satisfies Record<ConsentTick, { box: string; badge: string; clear: string }>;

/** The "Asking about" line: the record the next question is about, and its Clear. */
function DiagnosticsSubjectRow({
  subject,
  onClear,
}: {
  subject: { label: string };
  /** Absent for a record the address names: leaving the page is the way out. */
  onClear?: () => void;
}) {
  return (
    <div
      data-testid="diagnostics-subject"
      className="flex items-start justify-between gap-2 rounded-md border border-border p-2 text-xs"
    >
      <p className="min-w-0">
        <span className="font-medium text-foreground">
          {DIAGNOSTICS_SUBJECT_COPY.prefix}
        </span>{" "}
        <span className="break-words text-foreground">{subject.label}</span>
        <span className="mt-0.5 block text-muted-foreground">
          {DIAGNOSTICS_SUBJECT_COPY.hint}
        </span>
      </p>
      {onClear ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onClear}
          aria-label={DIAGNOSTICS_SUBJECT_COPY.clearLabel(subject.label)}
          data-testid="diagnostics-subject-clear"
          className={CLEAR_BUTTON_CLASS}
        >
          {DIAGNOSTICS_SUBJECT_COPY.clear}
        </Button>
      ) : null}
    </div>
  );
}

/** One conversation tick: its box while it is off, its badge and Clear while it is on. */
function DiagnosticsConsentTick({
  tick,
  held,
  onChange,
}: {
  tick: ConsentTick;
  held: boolean;
  /** The box turns it on; the badge's Clear turns it off. */
  onChange: (held: boolean) => void;
}) {
  const copy = DIAGNOSTICS_CONSENT_COPY[tick];
  const testIds = CONSENT_TICK_TEST_IDS[tick];
  const boxId = useId();
  const boxRef = useRef<HTMLInputElement | null>(null);
  const clearRef = useRef<HTMLButtonElement | null>(null);
  /** Set when the operator toggled this tick by hand, so focus has to follow it. */
  const toggledByHandRef = useRef(false);

  // A BOX AND ITS BADGE SWAP PLACES, SO FOCUS HAS TO SWAP WITH THEM (WCAG 2.4.3).
  // Ticking a box removes it from the page and Clear removes the badge; without
  // this a keyboard operator's focus falls to <body> on the very control they just
  // used. Only a toggle made BY HAND moves focus — "Start again" clears both ticks
  // from somewhere else and must not drag focus up to a checkbox.
  useEffect(() => {
    if (!toggledByHandRef.current) return;
    toggledByHandRef.current = false;
    (held ? clearRef.current : boxRef.current)?.focus();
  }, [held]);

  if (held) {
    return (
      <div data-testid={testIds.badge} className={BADGE_CLASS}>
        <span className="font-medium text-foreground">{copy.badge}</span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          ref={clearRef}
          onClick={() => {
            toggledByHandRef.current = true;
            onChange(false);
          }}
          aria-label={copy.clearLabel}
          data-testid={testIds.clear}
          className={CLEAR_BUTTON_CLASS}
        >
          {DIAGNOSTICS_CONSENT_COPY.clear}
        </Button>
      </div>
    );
  }
  return (
    <div className="flex items-start gap-2">
      <input
        id={boxId}
        ref={boxRef}
        type="checkbox"
        checked={false}
        onChange={(event) => {
          toggledByHandRef.current = true;
          onChange(event.target.checked);
        }}
        data-testid={testIds.box}
        className="mt-0.5 h-4 w-4 shrink-0 rounded border-border focus-visible:ring-2 focus-visible:ring-ring"
      />
      <label htmlFor={boxId} className="text-xs">
        <span className="font-medium text-foreground">{copy.label}</span>
        <span className="mt-0.5 block text-muted-foreground">
          {copy.description}
        </span>
      </label>
    </div>
  );
}

export function DiagnosticsView({
  chat,
  pathname,
  moduleEnabled,
  recordId,
  recordSubject,
  onClearRecord,
  publishedView,
}: {
  chat: UseDiagnosticsChat;
  pathname: string;
  moduleEnabled: boolean;
  /** The record the page registered as open, when the address does not name one. */
  recordId?: string;
  /** That row's own label, for the "Asking about" chip. Shown, never sent. */
  recordSubject?: string;
  /** Drops the chosen row, so the next question is about the page alone. */
  onClearRecord?: () => void;
  /** The page's PUBLISHED applied view state (#2816). Wins over the URL fallback. */
  publishedView?: DiagnosticsAskRequest["view"];
}) {
  const [draft, setDraft] = useState("");
  /** Ties the "your filters travel" notice to the question box for a screen reader. */
  const viewDisclosureId = useId();
  const threadEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const resetButtonRef = useRef<HTMLButtonElement | null>(null);
  const wasPendingRef = useRef(false);

  // Keep the newest turn in view as the conversation grows. `block: "nearest"` so it
  // scrolls the panel's own overflow container and never the page behind it.
  useEffect(() => {
    threadEndRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [chat.messages.length, chat.pending]);

  // KEYBOARD FOCUS IS NOT STRANDED WHEN AN ANSWER ARRIVES (WCAG 2.4.3 / 4.1.3).
  //
  // The Ask button self-disables the instant the draft clears on submit, so the
  // browser drops focus to <body> and a keyboard/screen-reader operator is left
  // nowhere — mid-conversation, with no way back to the thread except re-tabbing
  // from the top. So on the settle edge (a question just finished) we put focus on
  // a control, not on the answer: the question box when it is still usable, or the
  // "Start again" button when a `budget_exhausted` refusal has disabled the box.
  //
  // Deliberately NOT the answer bubble itself. The thread below is a polite live
  // region that has already announced the arriving answer or refusal; focusing the
  // bubble would make the screen reader read that same text a second time, which is
  // the double-announcement this file is careful to avoid.
  useEffect(() => {
    const settled = wasPendingRef.current && !chat.pending;
    wasPendingRef.current = chat.pending;
    if (!settled) return;
    (chat.budgetExhausted ? resetButtonRef : inputRef).current?.focus();
  }, [chat.pending, chat.budgetExhausted]);

  // CLEAR REMOVES THE CHIP IT SITS IN, SO FOCUS GOES WHERE THE NEXT QUESTION IS
  // TYPED (WCAG 2.4.3) — the same two controls the settle edge above uses. Without
  // this a keyboard operator's focus falls to <body> on the button they just used.
  const handleClearRecord = () => {
    onClearRecord?.();
    (chat.budgetExhausted ? resetButtonRef : inputRef).current?.focus();
  };

  const stillWorking =
    chat.pending && chat.elapsedMs >= DIAGNOSTICS_STILL_WORKING_AFTER_MS;
  const elapsedSeconds = Math.floor(chat.elapsedMs / 1000);
  const moved = movedScreenNotice(chat.messages, pathname);
  const subject = investigationSubject(pathname, recordId, recordSubject);
  const noPageContext = matchDiagnosticsPageRoute(pathname) === null;

  if (!moduleEnabled) {
    // The one state the bubble answers itself, because the operator would otherwise
    // type a question into a box that could only ever refuse it. Everything else is
    // the server's own refusal copy — see the docblock on the D8 split.
    return (
      <div className="flex flex-col gap-3 text-sm">
        <p className="font-medium">AI Diagnostics is switched off</p>
        <p className="text-muted-foreground">
          It cannot answer questions until someone who can manage the{" "}
          {adminPageLabelById("modules")} page turns it on.
        </p>
        {/* Modules, NOT /admin/ai-diagnostics: this same PR put that page
            behind the aiDiagnostics feature-route rule, so it 404s exactly when
            this panel is on screen. The contract review (13 Aug 2026) caught the
            first cut linking there — the panel's only call to action was a dead
            end. The budget card already links here for the same reason. */}
        <Link className="underline" href={adminHref("modules")}>
          Open {adminPageLabelById("modules")}
        </Link>
      </div>
    );
  }

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const question = draft.trim();
    if (!question) return;
    setDraft("");
    // THE PRECEDENCE, and there are only these two paths (owner decision,
    // 13 Aug 2026):
    //
    //   a published object  the page's APPLIED state, and it is the answer even
    //                       when it is EMPTY. A wired page that applied no
    //                       filters publishes `{}`, and that must SUPPRESS the
    //                       address read rather than invite it — the page has
    //                       already said the address is not the state, which is
    //                       exactly the case where the address is a lie (a
    //                       malformed parameter the page's parser rejected, so
    //                       the list is unfiltered while the URL still shows
    //                       every filter).
    //   nothing published   the URL fallback, for pages nobody has wired.
    //
    // An empty view is then dropped rather than sent: `view: {}` costs a wire
    // field and tells the model nothing.
    const view = publishedView ?? viewFromLocationSearch();
    const hasView = view !== undefined && Object.keys(view).length > 0;
    void chat.ask(question, {
      pathname,
      ...(recordId ? { recordId } : {}),
      ...(hasView ? { view } : {}),
    });
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start gap-2 rounded-md bg-muted p-2 text-xs text-muted-foreground">
        <Stethoscope aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <p>
          Ask why something is in the state it is in — this booking, this member,
          this payment. Diagnostics reads and explains; it never changes anything.
        </p>
      </div>

      {noPageContext ? (
        // The page is one the registry does not list, so the server will answer
        // from the question alone. Same matcher the ask route runs, so the note and
        // the evidence cannot disagree about which pages have context.
        <div
          role="note"
          data-testid="diagnostics-no-page-context"
          className="rounded-md bg-muted p-2 text-xs text-muted-foreground"
        >
          <p className="font-medium text-foreground">
            {DIAGNOSTICS_NO_PAGE_CONTEXT_COPY.heading}
          </p>
          <p>{DIAGNOSTICS_NO_PAGE_CONTEXT_COPY.body}</p>
        </div>
      ) : null}

      {moved ? (
        // NOT a security control, and it does not pretend to be one. The server
        // re-derives the page context from the CURRENT pathname on every request, so
        // the evidence is always about the screen the operator is on. This only tells
        // them that the conversation above began somewhere else, which is the honest
        // version of the issue's "stale page context" state for a bubble that follows
        // the operator around the admin panel.
        <p className="rounded-md bg-muted p-2 text-xs text-muted-foreground">
          {moved}
        </p>
      ) : null}

      <div className="flex flex-col gap-3">
        {/* THE ANSWERED THREAD IS A POLITE LIVE REGION (WCAG 4.1.3 Status Messages).
            Before this, only the pending status below was live: a screen-reader or
            keyboard operator submitted, heard "Looking into that…", then silence —
            the arriving answer, a refusal bubble (including the `budget_exhausted`
            refusal that then disables the box), and the input-disabled change were
            all unannounced. `role="log"` is the right shape for a transcript whose
            order matters and which only grows; its implicit `aria-live="polite"` is
            stated explicitly for older assistive tech.

            IT IS A SEPARATE REGION FROM THE PENDING STATUS BELOW, and that separation
            is the whole reason the pending node sits OUTSIDE this element rather than
            inside it. Two live regions must never read the same content: with the
            status nested here, "Looking into that…" would be announced by this log's
            additions AND by the status region. Kept apart, this log announces only
            messages and the status region announces only progress — never the same
            words twice. */}
        <div
          role="log"
          aria-live="polite"
          aria-label="Diagnostics answers"
          data-testid="diagnostics-thread"
          className="flex flex-col gap-3"
        >
          {chat.messages.map((message) => (
            <div
              key={message.id}
              data-testid={`diagnostics-message-${message.role}`}
              className={
                message.role === "operator"
                  ? "self-end rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground"
                  : "rounded-lg bg-muted px-3 py-2 text-sm text-foreground"
              }
            >
              <p className="whitespace-pre-wrap">{message.text}</p>
              {message.link ? (
                <p className="mt-1">
                  <Link
                    className="underline"
                    href={message.link.href}
                    data-testid="diagnostics-refusal-link"
                  >
                    {message.link.label}
                  </Link>
                </p>
              ) : null}
              {message.truncated ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  That answer was shortened. Ask a follow-up if you need the rest.
                </p>
              ) : null}
              {message.provenance ? (
                <DiagnosticsProvenance provenance={message.provenance} />
              ) : null}
            </div>
          ))}
        </div>

        {/* THE "STILL WORKING" STATE (#2804, owner decision 12 Aug 2026).
            A diagnostics read may wait ~15 s for a busy database, and the owner
            accepted that only on condition the wait never reaches a screen without a
            progress state. It appears well before that worst case.

            `role="status"` with `aria-live="polite"` announces it without interrupting,
            and the elapsed count is in `aria-hidden` text so a screen reader hears the
            sentence once rather than a new number every second — the issue names that
            exact failure ("live/status announcements that do not turn streaming/status
            noise into an accessibility problem").

            It never suggests reloading: a reload during contention adds another queued
            reader and makes the cause worse, which is the failure this state exists to
            prevent. */}
        {chat.pending ? (
          <div
            role="status"
            aria-live="polite"
            data-testid="diagnostics-pending"
            className="rounded-lg bg-muted px-3 py-2 text-sm text-muted-foreground"
          >
            {stillWorking ? (
              <>
                <span>
                  Still working — reading the system and waiting for a free database
                  connection. This can take a few seconds longer when the club is busy.
                </span>
                <span aria-hidden="true" className="ml-1 tabular-nums">
                  ({elapsedSeconds}s)
                </span>
              </>
            ) : (
              <span>Looking into that…</span>
            )}
          </div>
        ) : null}
        <div ref={threadEndRef} />
      </div>

      <form onSubmit={handleSubmit} className="flex flex-col gap-2">
        {/* WHAT THE NEXT QUESTION IS ABOUT (owner decision, 18 Dec 2026, ALP-945).
            Choosing a record is now what lets the assistant read its state, so the
            choice is on screen for as long as it is held, with the way to undo it
            beside it. The label is the row's own name and stays in the browser. */}
        {subject ? (
          <DiagnosticsSubjectRow
            subject={subject}
            onClear={subject.clearable ? handleClearRecord : undefined}
          />
        ) : null}

        {/* THE TWO CONVERSATION TICKS. The labels, descriptions and badges are the
            SERVER's own words (`DIAGNOSTICS_CONSENT_COPY`), imported rather than
            retyped, because that module says why in as many words: "a checkbox whose
            label disagrees with the server's behaviour is worse than no checkbox."
            The provenance line under an answer quotes the same labels. */}
        <fieldset className="flex flex-col gap-2 rounded-md border border-border p-2">
          <legend className="px-1 text-xs font-medium text-muted-foreground">
            {DIAGNOSTICS_CONSENT_COPY.legend}
          </legend>

          <DiagnosticsConsentTick
            tick="record"
            held={chat.allowRecordPersonalDetails}
            onChange={chat.setAllowRecordPersonalDetails}
          />
          <DiagnosticsConsentTick
            tick="search"
            held={chat.allowPeopleSearch}
            onChange={chat.setAllowPeopleSearch}
          />
        </fieldset>

        {/* THE DISCLOSURE (owner decision, 13 Aug 2026): the operator's current
            page filters — including a typed search — travel with every question,
            with NEITHER tick gating them. The decision was to always send and SAY
            SO, so the sentence sits beside the input where the sending happens,
            not in a doc nobody re-reads.

            It says "on this page" rather than "that this page applied" because
            both are true at once: a wired page publishes what it applied, and an
            unwired one falls back to the address. And it names the ticks, because
            a control that sits directly above something it does not govern is
            read as governing it. */}
        {/* IT IS WIRED TO THE BOX, not merely placed near it (review finding,
            13 Aug 2026). Without the `id`/`aria-describedby` pair a screen-reader
            user tabbing straight into the textarea never hears the notice at all,
            which is the one audience the owner decision's "always send and SAY SO"
            most obviously covers. */}
        <p
          id={viewDisclosureId}
          data-testid="diagnostics-view-disclosure"
          className="px-1 text-xs text-muted-foreground"
        >
          The filters and search on this page — including anything you have typed
          into a search box — travel with your question, so Diagnostics can see
          the list you are looking at. The boxes above do not affect that.
        </p>

        <label htmlFor="diagnostics-question" className="sr-only">
          Ask diagnostics a question
        </label>
        <textarea
          id="diagnostics-question"
          ref={inputRef}
          aria-describedby={viewDisclosureId}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          rows={2}
          maxLength={DIAGNOSTICS_WIRE_BOUNDS.questionMaxChars}
          disabled={chat.budgetExhausted}
          data-testid="diagnostics-input"
          placeholder="Why will this booking not confirm?"
          className="w-full resize-none rounded-md border border-border bg-background px-3 py-2 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
        />
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            ref={resetButtonRef}
            onClick={chat.reset}
            // It ends the conversation and clears both ticks, so it is live as
            // soon as there is either a turn or a held tick to clear.
            disabled={
              chat.pending ||
              (chat.messages.length === 0 &&
                !chat.allowRecordPersonalDetails &&
                !chat.allowPeopleSearch)
            }
            className="rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          >
            Start again
          </button>
          <button
            type="submit"
            disabled={chat.pending || chat.budgetExhausted || draft.trim().length === 0}
            data-testid="diagnostics-send"
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          >
            Ask
          </button>
        </div>
      </form>
    </div>
  );
}
