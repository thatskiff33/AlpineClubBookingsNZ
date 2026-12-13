// @vitest-environment jsdom
/**
 * The hub landing list (C13 #4810): the finance note, queue badges, and the
 * 99+ cap. The server page decides whether the list is shown.
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { HubLandingView } from "@/components/admin/hub-landing-view";

describe("HubLandingView", () => {
  it("names the finance workspace and a waiting count", () => {
    render(
      <HubLandingView
        label="Finance"
        financeNote="The Finance link in the top bar opens the separate finance workspace (/finance)."
        links={[
          { id: "payments", href: "/admin/payments", label: "Payments", badge: { count: 3, danger: false } },
        ]}
      />,
    );
    expect(screen.getByRole("heading", { name: "Finance" })).toBeTruthy();
    expect(screen.getByText(/opens the separate finance workspace/)).toBeTruthy();
    expect(screen.getByText("3 waiting")).toBeTruthy();
    expect(screen.getByText("Only pages you can already open. Anything else is left off this list.")).toBeTruthy();
  });

  it("caps a badge at 99+", () => {
    render(
      <HubLandingView
        label="Bookings"
        financeNote={null}
        links={[
          { id: "bookings", href: "/admin/bookings", label: "Bookings", badge: { count: 120, danger: true } },
        ]}
      />,
    );
    // The danger colour is said too, not only shown (WCAG 1.4.1).
    expect(screen.getByText("120 waiting, urgent")).toBeTruthy();
    expect(screen.getByText("99+")).toBeTruthy();
    expect(screen.queryByText(/finance workspace/)).toBeNull();
  });
});
