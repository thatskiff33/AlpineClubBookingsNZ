// What accessibility.pw.ts and reporter.ts must agree on: the spec's path and
// the titles of the suites whose reports must name where they were raised.
// One definition, so a renamed suite cannot silently skip the reporter's check.
export const A11Y_CONTRACT_SPEC = "scripts/e2e-contracts/accessibility.pw.ts";

export const A11Y_ORIGIN_SUITES = {
  /** The audit raised as a `beforeAll` page closes, reported on a test that opens no page. */
  beforeAll: "an audit raised in beforeAll",
  /** One test per wrapped action; each test's title is the action's trigger. */
  action: "an audit names the action that raised it",
  /** An audit raised by the fixture's teardown, which has no caller line. */
  teardown: "an audit raised at teardown",
} as const;

/** The comment that marks the line a case takes its action on. */
export const a11yContractMarker = (trigger: string) => `// a11y-contract: ${trigger}`;
