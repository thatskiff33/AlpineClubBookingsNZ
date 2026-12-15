import type AxeBuilder from "@axe-core/playwright";

// The failure message the accessibility fixture prints, kept free of
// Playwright's runtime so a unit test can pin its shape (ALP-920).

type AxeResult = Awaited<ReturnType<AxeBuilder["analyze"]>>;

// Where an audit was raised. Reports wait for the next test's teardown, so an
// audit raised as a `beforeAll` page closes fails the file's first test, which
// may open no page at all (ALP-903). `trigger` is the action the audit ran
// before; `at` is the spec or helper line that took it (null at teardown).
export type AuditOrigin = { trigger: string; at: string | null };

// `violations` is only what fails the test; `fullResult` is everything axe
// returned, kept for the separate `axe-full-result` attachment so the failing
// node is not buried among axe's "needs review" (`incomplete`) entries.
export type AxeFailureReport = {
  url: string;
  raisedBy: AuditOrigin;
  violations?: AxeResult["violations"];
  fullResult?: AxeResult;
  error?: string;
};

export function describeOrigin({ url, raisedBy }: Pick<AxeFailureReport, "url" | "raisedBy">) {
  return `${url} (audited before ${raisedBy.trigger}${raisedBy.at ? ` at ${raisedBy.at}` : ""})`;
}

// One line per failing node or audit error, so the failure message alone names
// the rule and the element without opening an attachment. An error keeps only
// its first line (a Playwright error spans many); `axe-report` has all of it.
export function describeFailure(report: AxeFailureReport) {
  const origin = describeOrigin(report);
  if (report.error !== undefined) return [`${origin} axe error: ${report.error.split("\n", 1)[0]}`];
  return (report.violations ?? []).flatMap(({ id, impact, nodes }) =>
    nodes.map((node) => `${origin} ${id} (${impact}): ${node.target.join(" ")}`));
}
