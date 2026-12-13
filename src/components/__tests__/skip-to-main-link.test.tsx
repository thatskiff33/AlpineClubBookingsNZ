// @vitest-environment jsdom
/**
 * The shared skip link (ALP-897). Its text, target and classes are what the
 * admin, member, public and website layouts drew before it was one component,
 * so a keyboard user sees no change on those; /finance now draws it too.
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SkipToMainLink } from "@/components/skip-to-main-link";

describe("SkipToMainLink", () => {
  it("links to the layout's main landmark, hidden until it has focus", () => {
    render(<SkipToMainLink />);
    const link = screen.getByRole("link", { name: "Skip to main content" });

    expect(link.getAttribute("href")).toBe("#main-content");
    expect(link.className).toContain("sr-only");
    expect(link.className).toContain("focus:not-sr-only");
    expect(link.className).toContain("focus:ring-2");
  });
});
