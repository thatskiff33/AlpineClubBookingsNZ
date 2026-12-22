import Link from "next/link";

import { DiagnosticsProvenance } from "./diagnostics-provenance";
import type { DiagnosticsMessage } from "./use-diagnostics-chat";
import { DIAGNOSTICS_NO_PAGE_CONTEXT_COPY } from "@/lib/diagnostics/consent-copy";

/**
 * The pieces of the Diagnostics thread, kept beside `diagnostics-view.tsx` so the
 * view stays one readable function. Pure presentation: no state, no data.
 */

/** One turn of the conversation: the text, an optional refusal link, the footer lines. */
export function DiagnosticsMessageBubble({ message }: { message: DiagnosticsMessage }) {
  return (
    <div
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
  );
}

/**
 * The page is one the registry does not list, so the server will answer from the
 * question alone. Same matcher the ask route runs (the view calls it), so the note
 * and the evidence cannot disagree about which pages have context.
 */
export function DiagnosticsNoPageContextNote() {
  return (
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
  );
}

/**
 * THE "STILL WORKING" STATE (#2804, owner decision 12 Aug 2026).
 * A diagnostics read may wait ~15 s for a busy database, and the owner
 * accepted that only on condition the wait never reaches a screen without a
 * progress state. It appears well before that worst case.
 *
 * `role="status"` with `aria-live="polite"` announces it without interrupting,
 * and the elapsed count is in `aria-hidden` text so a screen reader hears the
 * sentence once rather than a new number every second — the issue names that
 * exact failure ("live/status announcements that do not turn streaming/status
 * noise into an accessibility problem").
 *
 * It never suggests reloading: a reload during contention adds another queued
 * reader and makes the cause worse, which is the failure this state exists to
 * prevent. */
 */
export function DiagnosticsPendingStatus({
  stillWorking,
  elapsedSeconds,
}: {
  stillWorking: boolean;
  elapsedSeconds: number;
}) {
  return (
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
  );
}
