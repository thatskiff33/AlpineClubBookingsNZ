// Types for check-workflow-suite-checkout-depth.mjs, whose GIT_CALL
// `helpers/one-commit-checkout.ts` imports (ALP-1228). Keep this in step with its
// `export` statements; `typecheck-project-coverage.test.ts` compares the two.
export type ShellToken = { text: string; quoted: boolean };
export type SuiteInvocation = {
  command: string;
  selectors: string[];
  kind: "full-suite" | "targeted" | "realdb-shard";
};
export type WorkflowAudit = {
  problems: string[];
  jobsInspected: number;
  fullSuiteJobs: number;
};
export declare const WORKFLOW_DIR: string;
export declare const SUITE_HISTORY_EXPLANATION: string;
export declare const GIT_CALL: RegExp;
export declare function tokenizeShellCommands(script: string): ShellToken[][];
export declare function classifyRunScript(script: string): SuiteInvocation[];
export declare function readsRepositoryHistory(source: string): boolean;
export declare function auditWorkflows(options: {
  workflows: Array<{ path: string; source: string }>;
  readSourceFile: (relativePath: string) => string | undefined;
  listRealdbFiles: () => string[];
}): WorkflowAudit;
export declare function checkWorkingTree(
  repoRoot: string,
): WorkflowAudit & { workflowCount: number };
