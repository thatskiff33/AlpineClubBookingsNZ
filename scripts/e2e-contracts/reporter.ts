import { readFileSync } from "node:fs";
import type { Reporter, TestCase, TestResult } from "@playwright/test/reporter";

const BEFORE_ALL_MARKER = "// a11y-contract: beforeAll page close";

// The line of the spec that took the action, found from its marker so that
// this check does not share the fixture's own way of finding it.
function markedLine(file: string, marker: string) {
  const index = readFileSync(file, "utf8").split("\n").findIndex((line) => line.includes(marker));
  return index < 0 ? null : `scripts/e2e-contracts/accessibility.pw.ts:${index + 1}`;
}

function namesOrigin(report: string | undefined, file: string, marker: string, trigger: string) {
  const at = markedLine(file, marker);
  return Boolean(at && report?.includes(`"at": "${at}"`) && report.includes(`"trigger": "${trigger}"`));
}

// Expected failures must come from axe, rather than an unrelated test error.
export default class AccessibilityReporter implements Reporter {
  private invalidEvidence = false;
  onTestEnd(test: TestCase, result: TestResult) {
    if (test.expectedStatus !== "failed") return;
    const report = result.attachments.find((attachment) => attachment.name === "axe-report")?.body?.toString();
    if (!report?.includes('"id": "image-alt"') ||
        !result.errors.some((error) => error.message?.includes("Serious/critical WCAG"))) {
      this.invalidEvidence = true;
    }
    // The beforeAll case: the report must name the line and the action that
    // raised it, not only the test it landed on.
    if (test.parent.title === "an audit raised in beforeAll" &&
        !namesOrigin(report, test.location.file, BEFORE_ALL_MARKER, "page close")) {
      this.invalidEvidence = true;
    }
    // The goto and locator-action cases: the test's title is the action.
    if (test.parent.title === "an audit names the action that raised it" &&
        !namesOrigin(report, test.location.file, `// a11y-contract: ${test.title}`, test.title)) {
      this.invalidEvidence = true;
    }
  }
  async onEnd() {
    if (this.invalidEvidence) {
      console.error("Accessibility negative control did not attach the expected axe violation");
      return { status: "failed" as const };
    }
  }
}
