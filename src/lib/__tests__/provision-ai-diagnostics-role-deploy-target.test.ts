/**
 * ALP-944 review fix: the deploy step only sets the role up when the deploy's
 * own database connection and the app's `DATABASE_URL` name the same server and
 * database. Otherwise the role would land where the app never looks while the
 * step printed success. The check runs before any connection is opened, so
 * these runs need no database: every host here is unreachable on purpose.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

const OPERATOR_URL = "postgresql://tac:operator-password-0123456789@postgres:5432/tacbookings";
const APP_PASSWORD = "app-password-abcdefghijklmnop";

function runDeploy(
  appUrl: string,
  operatorUrl: string = OPERATOR_URL,
): { status: number | null; lines: string[]; output: string } {
  const result = spawnSync(
    path.join(process.cwd(), "node_modules/.bin/tsx"),
    ["scripts/diagnostics/provision-ai-diagnostics-role.ts", "--deploy"],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 60_000,
      // A clean environment, as the migrate container's is.
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        AI_DIAGNOSTICS_PROVISION_DATABASE_URL: operatorUrl,
        AI_DIAGNOSTICS_APP_DATABASE_URL: appUrl,
        AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES: "tac",
        RELEASE_ID: "release-target-check",
      } as unknown as NodeJS.ProcessEnv,
    },
  );
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  return {
    status: result.status,
    lines: output
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
    output,
  };
}

describe("provision-ai-diagnostics-role --deploy: the app and the deploy must name the same database", () => {
  it.each([
    ["another server", `postgresql://tac_app:${APP_PASSWORD}@db.example.invalid:5432/tacbookings`],
    ["another port", `postgresql://tac_app:${APP_PASSWORD}@postgres:6543/tacbookings`],
    ["another database", `postgresql://tac_app:${APP_PASSWORD}@postgres:5432/otherclub`],
  ])("skips with one line and exit 1 when DATABASE_URL names %s", (_label, appUrl) => {
    const run = runDeploy(appUrl);

    expect(run.status).toBe(1);
    expect(run.lines).toHaveLength(1);
    expect(run.lines[0]).toMatch(
      /^AI Diagnostics read-only role: not set up\. The application's DATABASE_URL names another database server or database/,
    );
    expect(run.output).not.toContain("operator-password");
    expect(run.output).not.toContain(APP_PASSWORD.slice(0, 12));
  }, 60_000);

  // The other direction. Production's pairing differs only in what must not
  // count: the app's URL carries pool parameters, and may spell the host in
  // another case or leave the default port out. A comparison that read the
  // query string, the case or the port's spelling would refuse every real
  // deploy. The host cannot resolve, so the run still ends without a database;
  // what matters is that it got past this check and tried to connect.
  it("goes on to connect when the two differ only in query string, host case and the default port", () => {
    const run = runDeploy(
      `postgresql://tac_app:${APP_PASSWORD}@DB.EXAMPLE.INVALID/tacbookings?connection_limit=10&pool_timeout=10`,
      "postgresql://tac:operator-password-0123456789@db.example.invalid:5432/tacbookings",
    );

    expect(run.status).toBe(1);
    expect(run.lines).toHaveLength(1);
    expect(run.lines[0]).toMatch(/not set up\. The deploy could not connect to the database\.$/);
    expect(run.lines[0]).not.toMatch(/names another database server or database/);
    expect(run.output).not.toContain("operator-password");
    expect(run.output).not.toContain(APP_PASSWORD.slice(0, 12));
  }, 60_000);
});
