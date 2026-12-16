/**
 * The one way a queue's count is drawn (ALP-897, `INV-SSOT`): the visible number
 * is hidden from assistive technology, and an `sr-only` span beside it says
 * "N waiting" or "N waiting, urgent" (`queueCountSpokenText`). A colour or an
 * `aria-label` on a bare `<span>` cannot say that: an element with no role may
 * not carry a label (ARIA 1.2), so a screen reader read only the digits.
 *
 * Urgency is shown by a warning icon as well as colour (ALP-910, WCAG 1.4.1):
 * the light theme's warning and danger fills are about 1.2:1 apart and the dark
 * theme's share one lightness, so colour alone did not carry "urgent". The icon
 * is `aria-hidden`; the spoken text already says "urgent".
 *
 * Used by the hub menu, a hub's landing list, the dashboard's attention cards
 * and the legacy sidebar. Server-renderable: no hooks, no client state.
 */
import { AlertTriangle } from "lucide-react";
import type { ReactNode } from "react";
import {
  queueCountPillText,
  queueCountSpokenText,
  type QueueCount,
} from "@/lib/admin-queue-count";
import { cn } from "@/lib/utils";

const PILL_CLASSES =
  "ml-auto inline-flex h-5 min-w-[20px] items-center justify-center rounded-full gap-0.5 px-1.5 text-xs font-semibold";

export function QueueCountBadge({
  queueCount,
  variant,
  className,
  "data-testid": testId,
}: {
  queueCount: QueueCount;
  /**
   * `pill`: a rounded badge coloured by tone, the number capped at "99+".
   * `plain`: the exact number in the caller's own classes (the dashboard card),
   * laid out inline-flex beside the icon when urgent.
   */
  variant: "pill" | "plain";
  className?: string;
  "data-testid"?: string;
}): ReactNode {
  const pill = variant === "pill";
  const urgent = queueCount.danger;
  return (
    <span
      className={cn(
        pill && PILL_CLASSES,
        !pill && urgent && "inline-flex items-center gap-1",
        pill &&
          (urgent
            ? "bg-danger text-danger-foreground"
            : "bg-warning text-warning-foreground"),
        className,
      )}
      data-testid={testId}
    >
      <span className="sr-only">{queueCountSpokenText(queueCount)}</span>
      {urgent && (
        <AlertTriangle
          aria-hidden="true"
          className="h-[1em] w-[1em] shrink-0"
        />
      )}
      <span aria-hidden="true">
        {pill ? queueCountPillText(queueCount.count) : queueCount.count}
      </span>
    </span>
  );
}
