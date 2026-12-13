/**
 * The one way a queue's count is drawn (ALP-897, `INV-SSOT`): the visible number
 * is hidden from assistive technology, and an `sr-only` span beside it says
 * "N waiting" or "N waiting, urgent" (`queueCountSpokenText`). A colour or an
 * `aria-label` on a bare `<span>` cannot say that: an element with no role may
 * not carry a label (ARIA 1.2), so a screen reader read only the digits.
 *
 * Used by the hub menu, a hub's landing list, the dashboard's attention cards
 * and the legacy sidebar. Server-renderable: no hooks, no client state.
 */
import type { ReactNode } from "react";
import {
  queueCountPillText,
  queueCountSpokenText,
  type QueueCount,
} from "@/lib/admin-queue-count";
import { cn } from "@/lib/utils";

const PILL_CLASSES =
  "ml-auto inline-flex h-5 min-w-[20px] items-center justify-center rounded-full px-1.5 text-xs font-semibold";

export function QueueCountBadge({
  queueCount,
  variant,
  className,
  "data-testid": testId,
}: {
  queueCount: QueueCount;
  /**
   * `pill`: a rounded badge coloured by tone, the number capped at "99+".
   * `plain`: the exact number in the caller's own classes (the dashboard card).
   */
  variant: "pill" | "plain";
  className?: string;
  "data-testid"?: string;
}): ReactNode {
  const pill = variant === "pill";
  return (
    <span
      className={cn(
        pill && PILL_CLASSES,
        pill &&
          (queueCount.danger
            ? "bg-danger text-danger-foreground"
            : "bg-warning text-warning-foreground"),
        className,
      )}
      data-testid={testId}
    >
      <span className="sr-only">{queueCountSpokenText(queueCount)}</span>
      <span aria-hidden="true">
        {pill ? queueCountPillText(queueCount.count) : queueCount.count}
      </span>
    </span>
  );
}
