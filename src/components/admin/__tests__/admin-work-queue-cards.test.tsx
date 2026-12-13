// @vitest-environment jsdom
/**
 * The dashboard's attention cards say what a screen reader needs (ALP-897): how
 * many are waiting, and, for a queue the registry marks `tone: "danger"`, that
 * it is urgent. Before this the number carried an `aria-label` on a role-less
 * `<span>`, which many screen readers ignore, and urgency was only a colour.
 */
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MODULE_KEYS } from "@/config/modules";
import type { FeatureFlags } from "@/config/schema";
import { AdminWorkQueueCards } from "@/components/admin/admin-work-queue-cards";
import {
  emptyAdminPermissionMatrix,
  type AdminPermissionMatrix,
} from "@/lib/admin-permissions";
import {
  ADMIN_WORK_QUEUES,
  ZERO_ADMIN_PENDING_COUNTS,
} from "@/lib/admin-work-queues";
import { requireCalendarDate } from "@/lib/club-time";

const allOn = Object.fromEntries(
  MODULE_KEYS.map((key) => [key, true]),
) as FeatureFlags;
const matrix: AdminPermissionMatrix = {
  ...emptyAdminPermissionMatrix(),
  support: "view",
  finance: "view",
};

function renderCards(counts: Partial<typeof ZERO_ADMIN_PENDING_COUNTS>) {
  return render(
    <AdminWorkQueueCards
      counts={{ ...ZERO_ADMIN_PENDING_COUNTS, ...counts }}
      clubToday={requireCalendarDate("2026-07-01")}
      features={allOn}
      permissionMatrix={matrix}
    />,
  );
}

function card(container: HTMLElement, key: string): HTMLElement {
  const found = container.querySelector<HTMLElement>(`[data-queue="${key}"]`);
  if (!found) throw new Error(`no card for ${key}`);
  return found;
}

describe("AdminWorkQueueCards count badge", () => {
  it("picks one warning queue and one danger queue to check", () => {
    // The fixtures below name these queues; fail here if the registry moves them.
    const tones = Object.fromEntries(
      ADMIN_WORK_QUEUES.map((queue) => [queue.key, queue.tone]),
    );
    expect(tones["issue-reports"]).toBe("warning");
    expect(tones["refund-requests"]).toBe("danger");
  });

  it("says how many are waiting on a warning queue", () => {
    const { container } = renderCards({ issueReports: 2 });
    const count = within(card(container, "issue-reports")).getByTestId(
      "admin-work-queue-count",
    );
    expect(within(count).getByText("2 waiting")).toBeTruthy();
    expect(within(count).getByText("2").getAttribute("aria-hidden")).toBe("true");
    expect(count.hasAttribute("aria-label")).toBe(false);
  });

  it("says a danger queue is urgent, not only shows it in red", () => {
    const { container } = renderCards({ refundAppeals: 3 });
    const count = within(card(container, "refund-requests")).getByTestId(
      "admin-work-queue-count",
    );
    expect(within(count).getByText("3 waiting, urgent")).toBeTruthy();
  });

  it("names a card's link with the spoken count, and keeps the exact number", () => {
    renderCards({ issueReports: 2, refundAppeals: 120 });
    expect(
      screen.getByRole("link", { name: /Issue Reports.*\s2 waiting$/ }),
    ).toBeTruthy();
    expect(
      screen.getByRole("link", { name: /pending review.* 120 waiting, urgent$/ }),
    ).toBeTruthy();
    // The card shows the real number, not the pill's "99+".
    expect(screen.getByText("120").getAttribute("aria-hidden")).toBe("true");
  });
});
