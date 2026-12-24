// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PolicyScopeSelect, type PolicyScopeOptions } from "../policy-scope-select";

// #5347: the list sections hold the lodge choice while a write is running. Their
// own tests use a stand-in select, so the real one is checked here.
const options = (lodges: number): PolicyScopeOptions => ({
  state: { kind: "club-wide" },
  lodges: [{ id: "a", name: "Lodge A" }, { id: "b", name: "Lodge B" }].slice(0, lodges) as PolicyScopeOptions["lodges"],
  reload: vi.fn(),
});

afterEach(cleanup);

describe("PolicyScopeSelect", () => {
  it("can be held while a write is running", () => {
    const { rerender } = render(<PolicyScopeSelect options={options(2)} value={null} onChange={vi.fn()} disabled />);
    expect(screen.getByLabelText("Rules for")).toBeDisabled();
    rerender(<PolicyScopeSelect options={options(2)} value={null} onChange={vi.fn()} />);
    expect(screen.getByLabelText("Rules for")).toBeEnabled();
  });

  it("shows nothing to a club with one lodge", () => {
    render(<PolicyScopeSelect options={options(1)} value={null} onChange={vi.fn()} />);
    expect(screen.queryByLabelText("Rules for")).not.toBeInTheDocument();
  });
});
