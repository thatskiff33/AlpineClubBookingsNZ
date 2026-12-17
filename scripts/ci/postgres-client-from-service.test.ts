import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const script = path.join(import.meta.dirname, "postgres-client-from-service.sh");
const TAG = "public.ecr.aws/docker/library/postgres:16-alpine";
const PINNED = `${TAG}@sha256:${"a".repeat(64)}`;

// Runs the script against a stand-in `docker` that reports `image` for the
// service container and a version for anything the shims run.
function run(image: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "pg-client-shim-"));
  try {
    const fakeBin = path.join(dir, "fake-bin");
    const docker = path.join(dir, "docker");
    writeFileSync(docker, `#!/usr/bin/env bash\nif [ "$1" = inspect ]; then printf '%s\\n' "$FAKE_IMAGE"; else echo "$*"; fi\n`);
    chmodSync(docker, 0o755);
    const githubPath = path.join(dir, "github-path");
    writeFileSync(githubPath, "");
    const result = spawnSync("bash", [script, "service-container-id"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_IMAGE: image, RUNNER_TEMP: fakeBin, GITHUB_PATH: githubPath },
    });
    return { ...result, githubPath: readFileSync(githubPath, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the PostgreSQL client shims run only a digest-pinned service image (#5362)", () => {
  it("installs shims that run the service's pinned image", () => {
    const result = run(PINNED);
    expect(result.status, result.stderr).toBe(0);
    expect(result.githubPath.trim()).toMatch(/postgres-client-bin$/);
    expect(result.stdout).toContain(`--entrypoint pg_dump ${PINNED} --version`);
    expect(result.stdout).toContain(`--entrypoint psql ${PINNED} --version`);
  });

  it("refuses an image named by a tag alone, and one it cannot read", () => {
    for (const image of [TAG, "postgres", "", `${TAG}@sha256:`, `${TAG}@sha256:0cef`]) {
      const result = run(image);
      expect(result.status, image).toBe(1);
      expect(result.githubPath, image).toBe("");
    }
    expect(run(TAG).stderr).toMatch(/not pinned by digest/);
  });
});
