import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseWorkflowYaml } from "./check-workflow-suite-checkout-depth.mjs";
import { shellImagePinProblems } from "./check-image-pins.mjs";

// #5675: the image job carries ONE file between runners, the type checker's
// `.tsbuildinfo`, not the 3.5 GB `.next/cache`. These tests pin which file,
// that both directions copy only that file, and that the workflow reads and
// writes it under the new cache prefix and still ends at the upload on a pull
// request. Nothing here needs Docker: the script runs against a stand-in
// `docker` that records the build instructions it is given, and the shell
// those instructions run is executed in temporary directories.

// The fields of a workflow step these tests read. The workflow reader types a
// step as a bag of unknowns; one cast below narrows it, and the assertions
// that follow check the values themselves. `with` is read only on the cache
// steps, which have it. The reader keeps `continue-on-error`
// as the text "true".
type WorkflowStep = {
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  with: Record<string, string>;
  "continue-on-error"?: string;
};

const root = path.resolve(import.meta.dirname, "..", "..");
const scriptPath = path.join(root, "scripts", "ci", "next-build-cache.sh");
const scriptSource = readFileSync(scriptPath, "utf8");
const e2e = parseWorkflowYaml(readFileSync(path.join(root, ".github", "workflows", "e2e.yml"), "utf8"));
const imageJob = e2e.jobs["e2e-image"];
if (imageJob?.steps === undefined) throw new Error("e2e.yml has no e2e-image job with steps");
const steps = imageJob.steps as unknown as WorkflowStep[];
// A step the workflow must have; a missing one fails the test with its name.
const step = (name: string): WorkflowStep => {
  const found = steps.find((candidate) => candidate.name === name);
  if (found === undefined) throw new Error(`e2e.yml has no step named "${name}"`);
  return found;
};

const CARRIED = ".tsbuildinfo";
const DIR = ".artifacts/next-build-cache";
const PUSH_ONLY = "steps.scope.outputs.needed != 'false' && github.event_name == 'push'";
const KEY_PREFIX = "e2e-tsbuildinfo-";

// Runs the script with `docker` replaced by a recorder, in a temporary
// directory that is the <dir> argument. Returns what the script asked docker to
// build: its arguments and the build instructions it fed in on stdin.
function runScript(mode: "seed" | "export", workdir: string) {
  const bin = path.join(workdir, "bin");
  mkdirSync(bin, { recursive: true });
  const stub = path.join(bin, "docker");
  writeFileSync(stub, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${workdir}/docker-args.txt"\ncat > "${workdir}/docker-stdin.txt"\n`);
  chmodSync(stub, 0o755);
  const dir = path.join(workdir, "carried");
  const result = spawnSync("bash", [scriptPath, mode, dir], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  return {
    ...result,
    dir,
    args: existsSync(path.join(workdir, "docker-args.txt")) ? readFileSync(path.join(workdir, "docker-args.txt"), "utf8") : "",
    dockerfile: existsSync(path.join(workdir, "docker-stdin.txt")) ? readFileSync(path.join(workdir, "docker-stdin.txt"), "utf8") : "",
  };
}

// The shell of the build's single RUN instruction, with its mounts replaced by
// the given directories, so it can be executed on this machine.
function runInstructionShell(dockerfile: string, { cache, seed, out }: { cache: string; seed: string; out?: string }) {
  const run = dockerfile.match(/^RUN (?:[^\n]*\\\n)*[^\n]*/m)?.[0];
  if (run === undefined) throw new Error(`no RUN instruction in:\n${dockerfile}`);
  return run
    .replace(/^RUN /, "")
    .replace(/\\\n/g, " ")
    .replace(/--mount=\S+/g, "")
    .replace(/\/app\/\.next\/cache/g, "@CACHE@")
    .replace(/\/seed\b/g, "@SEED@")
    .replace(/\/out\b/g, "@OUT@")
    .replaceAll("@CACHE@", cache)
    .replaceAll("@SEED@", seed)
    .replaceAll("@OUT@", out ?? "/nonexistent-out");
}

function withTempDir<T>(fn: (workdir: string) => T): T {
  const workdir = mkdtempSync(path.join(tmpdir(), "next-build-cache-"));
  try {
    return fn(workdir);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
}

const populate = (dir: string, files: Record<string, string>) => {
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), content);
  }
};
const listing = (dir: string) => readdirSync(dir, { recursive: true }).map(String).sort();

describe("the carried file is the one Next.js writes (#5675)", () => {
  const nextRoot = path.dirname(createRequire(import.meta.url).resolve("next/package.json"));
  const read = (relative: string) => readFileSync(path.join(nextRoot, "dist", relative), "utf8");

  it("is the script's single carried name, and both of Next.js's type-check paths write it in the cache directory", () => {
    expect(scriptSource).toContain(`CARRIED_FILE="${CARRIED}"`);
    // MUTATION: renaming CARRIED_FILE, or a Next.js upgrade that moves its build file, fails here.
    for (const file of ["lib/typescript/runTypeCheck.js", "lib/typescript/runTypeCheckCli.js"]) {
      expect(read(file), file).toMatch(new RegExp(`\\.join\\(cacheDir, '${CARRIED.replace(".", "\\.")}'\\)`));
    }
    // That cache directory is `<distDir>/cache`, the Dockerfile's mount target in the build stage.
    expect(read("build/index.js")).toMatch(/_path\.default\.join\(distDir, 'cache'\)/);
    const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");
    expect(dockerfile).toMatch(/^WORKDIR \/app$/m);
    expect(dockerfile).toContain("--mount=type=cache,id=tacbookings-next-build,target=/app/.next/cache,sharing=locked");
  });

  it("builds its seed and export on the very mount the Dockerfile's image build declares", () => {
    const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");
    const mounts = [...dockerfile.matchAll(/^RUN --mount=(type=cache,[^ ]*target=\/app\/\.next\/cache[^ ]*) /gm)].map((m) => m[1]);
    expect(mounts).toHaveLength(1);
    // MUTATION: renaming the mount id in the Dockerfile only makes the script follow it; a script that
    // hard-codes its own copy fails here.
    for (const mode of ["seed", "export"] as const) {
      withTempDir((workdir) => {
        expect(runScript(mode, workdir).dockerfile, mode).toContain(`--mount=${mounts[0]}`);
      });
    }
  });

  it("is turned on by the project's own incremental setting, which `next build` honours", () => {
    const tsconfig = readFileSync(path.join(root, "tsconfig.json"), "utf8");
    expect(tsconfig).toMatch(/"incremental":\s*true/);
  });
});

describe("next-build-cache.sh seed copies in only the type checker's file (#5675)", () => {
  it("reads the base image from the Dockerfile and runs one throwaway cache-only build", () => {
    withTempDir((workdir) => {
      const result = runScript("seed", workdir);
      expect(result.status, result.stderr).toBe(0);
      expect(result.args).toContain("type=cacheonly");
      expect(result.dockerfile).toMatch(/^FROM node:[^\s]+@sha256:[0-9a-f]{64}$/m);
      expect(result.dockerfile).toContain("target=/app/.next/cache");
    });
  });

  it("leaves the mount holding exactly `.tsbuildinfo`, whatever else the restored directory or the mount held", () => {
    withTempDir((workdir) => {
      const { dockerfile, dir, args } = runScript("seed", workdir);
      const cache = path.join(workdir, "cache");
      const seed = path.join(workdir, "seed");
      // A restored directory from the old layout (Turbopack's cache beside the file) must not be carried in.
      populate(seed, { [CARRIED]: "type-checker-state", "turbopack/data.sst": "compile-cache", "images/a.png": "x", "fetch-cache/b": "y" });
      // A stale mount (a kept self-hosted builder) is emptied first.
      populate(cache, { "turbopack/stale.sst": "stale", [CARRIED]: "older-state", "other/c": "z" });
      const shell = runInstructionShell(dockerfile, { cache, seed });
      const run = spawnSync("sh", ["-c", shell], { encoding: "utf8" });
      expect(run.status, run.stderr).toBe(0);
      // MUTATION: `cp -a /seed/. /app/.next/cache/` (the old whole-directory copy) leaves turbopack/ and images/ here.
      expect(listing(cache)).toEqual([CARRIED]);
      expect(readFileSync(path.join(cache, CARRIED), "utf8")).toBe("type-checker-state");
      // The seed's build context (the last argument) is the restored directory, not the repository.
      // MUTATION: changing "$dir" to "." in the script's seed build fails here.
      expect(args.trim().split("\n").at(-1)).toBe(dir);
    });
  });

  it("seeds nothing, and does not fail, when the restored directory has no such file", () => {
    withTempDir((workdir) => {
      const { dockerfile } = runScript("seed", workdir);
      const cache = path.join(workdir, "cache");
      const seed = path.join(workdir, "seed");
      populate(seed, { "turbopack/data.sst": "compile-cache" });
      populate(cache, { "turbopack/stale.sst": "stale" });
      const run = spawnSync("sh", ["-c", runInstructionShell(dockerfile, { cache, seed })], { encoding: "utf8" });
      // MUTATION: dropping the `if [ -f ... ]` guard makes the `cp` of a missing file fail, and the
      // `cp` is its own command so `set -e` stops the shell there (status is not 0).
      expect(run.status, run.stderr).toBe(0);
      expect(listing(cache)).toEqual([]);
      expect(run.stdout).toContain(`no ${CARRIED} to seed`);
    });
  });

  it("seeds nothing, and does not fail, when the restored directory is empty", () => {
    withTempDir((workdir) => {
      const { dockerfile } = runScript("seed", workdir);
      const cache = path.join(workdir, "cache");
      const seed = path.join(workdir, "seed");
      populate(seed, {});
      populate(cache, {});
      const run = spawnSync("sh", ["-c", runInstructionShell(dockerfile, { cache, seed })], { encoding: "utf8" });
      expect(run.status, run.stderr).toBe(0);
      expect(listing(cache)).toEqual([]);
    });
  });
});

describe("next-build-cache.sh export copies out only the type checker's file (#5675)", () => {
  it("writes the build's output to <dir> through a scratch image holding only what the run copied", () => {
    withTempDir((workdir) => {
      const result = runScript("export", workdir);
      expect(result.status, result.stderr).toBe(0);
      expect(result.args).toContain(`type=local,dest=${result.dir}`);
      expect(result.dockerfile).toMatch(/^FROM scratch$/m);
      expect(result.dockerfile).toMatch(/^COPY --from=copy \/out \/$/m);
    });
  });

  it("copies `.tsbuildinfo` and nothing else out of a mount that also holds Turbopack's cache", () => {
    withTempDir((workdir) => {
      const { dockerfile } = runScript("export", workdir);
      const cache = path.join(workdir, "cache");
      const out = path.join(workdir, "out");
      populate(cache, { [CARRIED]: "type-checker-state", "turbopack/data.sst": "compile-cache", "images/a.png": "x" });
      const run = spawnSync("sh", ["-c", runInstructionShell(dockerfile, { cache, seed: "/unused", out })], { encoding: "utf8" });
      expect(run.status, run.stderr).toBe(0);
      // MUTATION: `cp -a /app/.next/cache/. /out/` (the old whole-directory copy) leaves turbopack/ and images/ here.
      expect(listing(out)).toEqual([CARRIED]);
      expect(readFileSync(path.join(out, CARRIED), "utf8")).toBe("type-checker-state");
    });
  });

  it("exports an empty directory, and does not fail, when the mount has no such file", () => {
    withTempDir((workdir) => {
      const { dockerfile } = runScript("export", workdir);
      const cache = path.join(workdir, "cache");
      const out = path.join(workdir, "out");
      populate(cache, { "turbopack/data.sst": "compile-cache" });
      const run = spawnSync("sh", ["-c", runInstructionShell(dockerfile, { cache, seed: "/unused", out })], { encoding: "utf8" });
      expect(run.status, run.stderr).toBe(0);
      expect(listing(out)).toEqual([]);
      expect(run.stdout).toContain(`no ${CARRIED} in the cache mount to export`);
    });
  });
});

describe("next-build-cache.sh keeps its usage and its pins (#5675)", () => {
  it("still takes exactly the two modes and a directory, and refuses anything else", () => {
    withTempDir((workdir) => {
      for (const args of [[], ["seed"], ["export"], ["restore", "x"], ["seed", ""]]) {
        const result = spawnSync("bash", [scriptPath, ...args], { encoding: "utf8", env: { ...process.env, PATH: `${path.join(workdir, "nowhere")}:${process.env.PATH}` } });
        expect(result.status, args.join(" ")).toBe(1);
        expect(result.stderr, args.join(" ")).toContain("Usage:");
      }
    });
  });

  it("names no image the image-pin check would reject", () => {
    expect(shellImagePinProblems(scriptSource)).toEqual([]);
  });
});

describe("e2e.yml carries only the type checker's file, under the new cache prefix (#5675)", () => {
  const restore = step("Restore the type checker's build file");
  const seed = step("Seed the type checker's build file into the builder");
  const exportStep = step("Export the type checker's build file");
  const save = step("Save the type checker's build file");
  const build = step("Build app image");
  const upload = steps.find((candidate) => candidate.uses?.startsWith("actions/upload-artifact@"));
  if (upload === undefined) throw new Error("e2e.yml's e2e-image job has no upload-artifact step");

  it("restores and saves exactly `<dir>/.tsbuildinfo`, never the directory", () => {
    expect(restore.uses).toMatch(/^actions\/cache\/restore@/);
    expect(save.uses).toMatch(/^actions\/cache\/save@/);
    // MUTATION: `path: .artifacts/next-build-cache` (the whole directory) fails here.
    expect(restore.with.path).toBe(`${DIR}/${CARRIED}`);
    expect(save.with.path).toBe(`${DIR}/${CARRIED}`);
    // No other step in the job caches anything: the layer cache is the build's own `cache-from`.
    const cacheSteps = steps.filter((candidate) => candidate.uses?.startsWith("actions/cache"));
    expect(cacheSteps.map((candidate) => candidate.name)).toEqual([restore.name, save.name]);
  });

  it("uses the new key prefix everywhere, so an old `e2e-next-build-` entry is never restored", () => {
    // MUTATION: restoring from, or saving under, the old prefix fails here.
    const lines = (restore.with["restore-keys"] ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    for (const key of [restore.with.key, save.with.key, ...lines]) expect(key).toMatch(new RegExp(`^${KEY_PREFIX}`));
    expect(save.with.key).toBe(restore.with.key);
    expect(readFileSync(path.join(root, ".github", "workflows", "e2e.yml"), "utf8").replace(/^\s*#.*$/gm, "")).not.toContain("e2e-next-build-");
  });

  it("seeds and exports through the script, on the directory the cache steps use", () => {
    expect(seed.run).toBe(`bash scripts/ci/next-build-cache.sh seed ${DIR}`);
    expect(exportStep.run).toBe(`bash scripts/ci/next-build-cache.sh export ${DIR}`);
    expect(seed["continue-on-error"]).toBe("true");
    expect(exportStep["continue-on-error"]).toBe("true");
    expect(save["continue-on-error"]).toBe("true");
    expect(steps.indexOf(restore)).toBeLessThan(steps.indexOf(seed));
    expect(steps.indexOf(seed)).toBeLessThan(steps.indexOf(build));
    expect(restore.if).toBe("steps.scope.outputs.needed != 'false'");
    expect(seed.if).toBe("steps.scope.outputs.needed != 'false'");
  });

  it("still saves only on a push, after the upload, so a pull request's job ends at the upload", () => {
    for (const candidate of [exportStep, save]) {
      expect(candidate.if, candidate.name).toBe(PUSH_ONLY);
      expect(steps.indexOf(candidate), candidate.name).toBeGreaterThan(steps.indexOf(upload));
    }
    expect(steps.indexOf(save)).toBeGreaterThan(steps.indexOf(exportStep));
    // Every step after the upload carries the same condition (also pinned in require-test-shards.test.mjs).
    // MUTATION: a step after the upload with `if: always()` fails here.
    for (const candidate of steps.slice(steps.indexOf(upload) + 1)) expect(candidate.if, candidate.name).toBe(PUSH_ONLY);
  });
});
