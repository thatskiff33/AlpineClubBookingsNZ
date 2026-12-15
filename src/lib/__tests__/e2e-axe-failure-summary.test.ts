/**
 * The accessibility fixture's failure message (e2e/helpers/axe-failure-summary.ts)
 * gives one line per failing node or audit error (ALP-920). An audit error is
 * `String(error)` of whatever axe or Playwright threw, which can span many
 * lines; the summary keeps its first, and `axe-report` keeps all of it.
 */
import { describe, expect, it } from "vitest";
import { describeFailure } from "../../../e2e/helpers/axe-failure-summary";

const raisedBy = { trigger: "click", at: "e2e/example.spec.ts:12" };

describe("describeFailure", () => {
  it("gives a multi-line audit error exactly one line, its first", () => {
    const lines = describeFailure({
      url: "https://club.test/book",
      raisedBy,
      error: "page.evaluate: Execution context was destroyed\n    at scanPage (accessibility.ts:1:1)\n    at async scan",
    });
    expect(lines).toEqual([
      "https://club.test/book (audited before click at e2e/example.spec.ts:12) axe error: page.evaluate: Execution context was destroyed",
    ]);
  });

  it("gives each failing node its own line, prefixed with where the audit was raised", () => {
    const lines = describeFailure({
      url: "https://club.test/book",
      raisedBy: { trigger: "teardown", at: null },
      violations: [{
        id: "color-contrast",
        impact: "serious",
        nodes: [{ target: ["li", "span"] }, { target: ["#toast"] }],
      }] as never,
    });
    expect(lines).toEqual([
      "https://club.test/book (audited before teardown) color-contrast (serious): li span",
      "https://club.test/book (audited before teardown) color-contrast (serious): #toast",
    ]);
  });
});
