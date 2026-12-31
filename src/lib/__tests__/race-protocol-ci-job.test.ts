import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { realdbFilesToRun } from "../../../scripts/ci/realdb-files.mjs";
import { parseWorkflowYaml } from "../../../scripts/lib/workflow-yaml.mjs";
import { driftProofs, protocolProofs } from "./helpers/race-proof-files";

describe("former named and imported race proofs (#5679)", () => {
  const files = new Set([...protocolProofs, ...driftProofs]);

  it("keeps every proof on the shard list, even if deleted or quarantined by mistake", () => {
    const listed = new Set(realdbFilesToRun());
    expect(protocolProofs).toHaveLength(194);
    expect(driftProofs).toHaveLength(18);
    expect(files.size).toBe(211);
    expect([...files].filter((file) => !listed.has(file))).toEqual([]);
  });

  it("does not run the proofs again in named steps", () => {
    const { jobs } = parseWorkflowYaml(readFileSync(".github/workflows/ci.yml", "utf8"));
    const runs = Object.values(jobs).flatMap((job) => (job.steps ?? []).map((step) => String(step.run ?? "")));
    expect(runs.filter((run) => [...files].some((file) => run.includes(file)))).toEqual([]);
  });
});
