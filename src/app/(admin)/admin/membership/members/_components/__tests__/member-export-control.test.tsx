// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { MemberExportControl } from "@/app/(admin)/admin/membership/members/_components/member-export-control";

// The one-line rollback (#4620): the switch set back to false.
vi.mock("@/lib/officer-sign-in-switch", () => ({ OFFICER_SIGN_IN_ENFORCED: false }));

describe("member export while officer sign-in is rolled back (#4619, #4620)", () => {
  it("stays a link", () => {
    render(<MemberExportControl href="/api/admin/members/export?q=ada" />);
    const link = screen.getByRole("link", { name: "Export CSV" });
    expect(link).toHaveAttribute("href", "/api/admin/members/export?q=ada");
  });
});
