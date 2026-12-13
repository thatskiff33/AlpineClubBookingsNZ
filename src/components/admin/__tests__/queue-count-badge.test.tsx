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
        queueCount={{ count: 120, danger: true }}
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
