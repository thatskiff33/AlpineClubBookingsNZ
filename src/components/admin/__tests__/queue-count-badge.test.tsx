// @vitest-environment jsdom
/**
 * The shared count badge (ALP-897): the visible number is hidden from assistive
 * technology and the spoken text sits beside it, in a role-less `<span>` that
 * carries no `aria-label` (ARIA 1.2 forbids one there).
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { QueueCountBadge } from "@/components/admin/queue-count-badge";

describe("QueueCountBadge", () => {
  it("draws a pill coloured by tone, with the spoken text beside the number", () => {
    const { container } = render(
      <QueueCountBadge
        queueCount={{ count: 4, danger: false }}
        variant="pill"
      />,
    );
    const pill = container.firstElementChild as HTMLElement;
    expect(pill.className).toContain("bg-warning");
    expect(pill.className).toContain("rounded-full");
    expect(pill.hasAttribute("aria-label")).toBe(false);
    expect(screen.getByText("4 waiting").className).toBe("sr-only");
    expect(screen.getByText("4").getAttribute("aria-hidden")).toBe("true");
  });

  it("uses the danger colours and says urgent for a danger count", () => {
    const { container } = render(
      <QueueCountBadge queueCount={{ count: 2, danger: true }} variant="pill" />,
    );
    expect((container.firstElementChild as HTMLElement).className).toContain(
      "bg-danger",
    );
    expect(screen.getByText("2 waiting, urgent")).toBeTruthy();
  });

  it("caps a pill's number at 99+ but speaks the real one", () => {
    render(
      <QueueCountBadge queueCount={{ count: 120, danger: false }} variant="pill" />,
    );
    expect(screen.getByText("99+")).toBeTruthy();
    expect(screen.getByText("120 waiting")).toBeTruthy();
  });

  it("draws the plain variant in the caller's classes only, with the exact number", () => {
    const { container } = render(
      <QueueCountBadge
        queueCount={{ count: 120, danger: false }}
        variant="plain"
        className="text-lg font-semibold"
        data-testid="count"
      />,
    );
    const plain = screen.getByTestId("count");
    expect(plain).toBe(container.firstElementChild);
    expect(plain.className).toBe("text-lg font-semibold");
    expect(screen.getByText("120").getAttribute("aria-hidden")).toBe("true");
  });

  // WCAG 1.4.1 (ALP-910): the warning and danger fills are too close in
  // lightness to tell apart without hue, so urgency needs a cue beyond colour.
  describe("shows urgency by an icon as well as colour", () => {
    const urgentIcons = (root: Element) =>
      root.querySelectorAll('svg[aria-hidden="true"]');

    it.each(["pill", "plain"] as const)(
      "puts one hidden warning icon before an urgent %s count",
      (variant) => {
        const { container } = render(
          <QueueCountBadge
            queueCount={{ count: 2, danger: true }}
            variant={variant}
            className="text-lg"
          />,
        );
        const badge = container.firstElementChild as HTMLElement;
        const icons = urgentIcons(badge);
        expect(icons).toHaveLength(1);
        // Before the digits, so it reads as a prefix to the number.
        const digits = screen.getByText("2");
        expect(
          icons[0].compareDocumentPosition(digits) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        // The icon adds nothing to what a screen reader says.
        expect(badge.textContent).toBe("2 waiting, urgent2");
        expect(screen.getByText("2 waiting, urgent").className).toBe("sr-only");
      },
    );

    it.each(["pill", "plain"] as const)(
      "draws no icon on a waiting %s count",
      (variant) => {
        const { container } = render(
          <QueueCountBadge
            queueCount={{ count: 4, danger: false }}
            variant={variant}
          />,
        );
        const badge = container.firstElementChild as HTMLElement;
        expect(urgentIcons(badge)).toHaveLength(0);
        expect(badge.querySelector("svg")).toBeNull();
        expect(screen.getByText("4 waiting").className).toBe("sr-only");
      },
    );
  });

  it("lets a caller's text size replace the pill's", () => {
    const { container } = render(
      <QueueCountBadge
        queueCount={{ count: 1, danger: false }}
        variant="pill"
        className="text-sm"
      />,
    );
    const classes = (container.firstElementChild as HTMLElement).className;
    expect(classes).toContain("text-sm");
    expect(classes).not.toContain("text-xs");
  });
});
