import { readFileSync } from "node:fs";
import type { Reporter, TestCase, TestResult } from "@playwright/test/reporter";
import { A11Y_CONTRACT_SPEC, A11Y_ORIGIN_SUITES, a11yContractMarker } from "./accessibility-contract";

// The line of the spec that took the action, found from its marker so that
// this check does not share the fixture's own way of finding it.
function markedLine(file: string, marker: string) {
  const index = readFileSync(file, "utf8").split("\n").findIndex((line) => line.includes(marker));
  return index < 0 ? null : `${A11Y_CONTRACT_SPEC}:${index + 1}`;
}

function namesOrigin(report: string | undefined, file: string, trigger: string) {
  const at = markedLine(file, a11yContractMarker(trigger));
  return Boolean(at && report?.includes(`"at": "${at}"`) && report.includes(`"trigger": "${trigger}"`));
}

const FULL_RESULT_KEYS = ["result", "incomplete", "passes", "inapplicable"];

// Expected failures must come from axe, rather than an unrelated test error.
export default class AccessibilityReporter implements Reporter {
  private invalidEvidence = false;
  onTestEnd(test: TestCase, result: TestResult) {
    if (test.expectedStatus !== "failed") return;
    const report = result.attachments.find((attachment) => attachment.name === "axe-report")?.body?.toString();
    const rule = test.annotations.find((entry) => entry.type === "expected-axe-rule")?.description ?? "image-alt";
    const scans: Array<Record<string, unknown> & { violations?: Array<{ id: string }> }> = JSON.parse(report ?? "[]");
    const messages = result.errors.map((error) => error.message ?? "");
    if (!scans.some((scan) => scan.violations?.some(({ id }) => id === rule)) ||
        !messages.some((message) => message.includes("Serious/critical WCAG"))) {
      this.invalidEvidence = true;
    }
    // Where a case pins the address the audit must be filed under, every
    // report must name it (#5683: a page that moved during the audit).
    const url = test.annotations.find((entry) => entry.type === "expected-axe-url")?.description;
    if (url !== undefined && !scans.every((scan) => scan.url === url)) this.invalidEvidence = true;
    // `axe-report` holds only what failed, so a reader goes straight to the
    // failing node: axe's full result (its "needs review" entries included)
    // belongs in `axe-full-result`. The failure message names the rule on its
    // own line ("<url> (audited before <trigger>[ at <line>]) <rule> (<impact>):
    // <target>"), not only inside the printed diff.
    if (scans.some((scan) => FULL_RESULT_KEYS.some((key) => key in scan)) ||
        !messages.some((message) => message.includes(` ${rule} (`))) {
      this.invalidEvidence = true;
    }
    // `axe-full-result` must carry axe's whole result: the expected rule among
    // its violations, and the "needs review" list the trimmed report leaves out.
    const full = result.attachments.find((attachment) => attachment.name === "axe-full-result")?.body?.toString();
    const fullResults: Array<{ result?: { violations?: Array<{ id: string }>; incomplete?: unknown } }> =
      JSON.parse(full ?? "[]");
    if (!fullResults.some(({ result: axe }) =>
      axe?.violations?.some(({ id }) => id === rule) && Array.isArray(axe.incomplete))) {
      this.invalidEvidence = true;
    }
    // The beforeAll case: the report must name the line and the action that
    // raised it, not only the test it landed on.
    if (test.parent.title === A11Y_ORIGIN_SUITES.beforeAll &&
        !namesOrigin(report, test.location.file, "page close")) {
      this.invalidEvidence = true;
    }
    // The wrapped-action cases: the test's title is the action.
    if (test.parent.title === A11Y_ORIGIN_SUITES.action &&
        !namesOrigin(report, test.location.file, test.title)) {
      this.invalidEvidence = true;
    }
    // The teardown case: named as teardown, with no line to borrow.
    if (test.parent.title === A11Y_ORIGIN_SUITES.teardown &&
        !(report?.includes('"trigger": "teardown"') && report.includes('"at": null'))) {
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
