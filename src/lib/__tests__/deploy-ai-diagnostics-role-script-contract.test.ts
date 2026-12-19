/**
 * ALP-944: every deploy creates or repairs AI Diagnostics' read-only database
 * role, unless `.env` switches that off (the owner decisions are quoted in the
 * ADR-007 addendum). By this work's own design, the step can never fail a deploy
 * or put a secret anywhere a person or a log reads.
 *
 * The deploy script's function is RUN, copied out of the script into a throwaway
 * bash harness (`shellFunctionSource`) the way the sibling suites do, against a
 * temporary `.env`, the Compose render step 3 would have taken, and a stub
 * `docker` first on `PATH`. The stub records the
 * arguments it was given, and (to a file of its own, which is not the deploy's
 * output) the environment it inherited, then exits however the case asks. What
 * the real script does with that environment against PostgreSQL is proven by
 * `ai-diagnostics-select-only-role.realdb.test.ts`.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { deriveDiagnosticsCredential } from "@/lib/diagnostics/tools/derived-credential";
import { DEFAULT_AI_DIAGNOSTICS_ROLE_NAME } from "@/lib/diagnostics/tools/provision-role";

import {
  DEPLOY_SCRIPT,
  deployShellSource,
  shellFunctionSource,
} from "./helpers/deploy-script";

const script = deployShellSource();
const FUNCTION = "provision_ai_diagnostics_role";

const HELPERS = [
  "trim_whitespace",
  "env_assignment_pattern",
  "compose_env_file_value",
  "strip_matching_quotes",
  "printable_deploy_value",
  "compose_service_environment_entries",
  "compose_service_environment_value",
  "compose_render_scalar",
  "resolved_service_env_value",
  "resolve_expected_release",
  "record_warmup_warning",
];

// Not secrets: placeholders long enough to search for, on a host that never exists.
const OPERATOR_PASSWORD = "operator-db-password-alp944-not-a-secret";
const APP_PASSWORD = "app-role-db-password-alp944-not-a-secret";
const EXPLICIT_PASSWORD = "explicit-ro-password-alp944-not-a-secret";
const EXPLICIT_URL = `postgresql://club_diagnostics_ro:${EXPLICIT_PASSWORD}@postgres:5432/tacbookings`;
const RELEASE = "0123456789abcdef0123456789abcdef01234567";

const STOCK_ENV = `DB_PASSWORD=${OPERATOR_PASSWORD}\n`;
const SPLIT_ROLES_ENV = [
  `DB_PASSWORD=${OPERATOR_PASSWORD}`,
  "APP_DB_USER=tac_app",
  `APP_DB_PASSWORD=${APP_PASSWORD}`,
  "MIGRATION_DB_USER=tac_migrator",
  "MIGRATION_DB_PASSWORD=migrator-db-password-alp944-not-a-secret",
  "",
].join("\n");

/** The variables the function hands the container, in the order it names them. */
const PASSED_VARIABLES = [
  "AI_DIAGNOSTICS_PROVISION_DATABASE_URL",
  "AI_DIAGNOSTICS_APP_DATABASE_URL",
  "AI_DIAGNOSTICS_DATABASE_URL",
  "AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES",
  "RELEASE_ID",
] as const;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * What `docker compose config` would have rendered for the web slots: the one
 * place the function reads the app's two connection strings from. Each value is
 * written as the render would spell it (YAML quotes and `$$` included).
 */
interface ComposeRender {
  /** The new colour's `DATABASE_URL`. */
  databaseUrl: string;
  /** The new colour's `AI_DIAGNOSTICS_DATABASE_URL`; `""` when nobody set one. */
  diagnosticsUrl?: string;
}

const TARGET_SERVICE = "app_green";

function composeRenderSource(render: ComposeRender): string {
  return [
    "name: tacbookings",
    "services:",
    // The OTHER colour, and a service that is not a web slot: neither is read.
    "  app_blue:",
    "    environment:",
    '      AI_DIAGNOSTICS_DATABASE_URL: postgresql://wrong_colour:wrong-colour-password-alp944@postgres:5432/tacbookings',
    "      DATABASE_URL: postgresql://wrong_colour:wrong-colour-password-alp944@postgres:5432/tacbookings",
    `  ${TARGET_SERVICE}:`,
    "    environment:",
    `      AI_DIAGNOSTICS_DATABASE_URL: ${render.diagnosticsUrl ?? '""'}`,
    `      DATABASE_URL: ${render.databaseUrl}`,
    "    image: tacbookings:test",
    "  migrate:",
    "    environment:",
    "      DATABASE_URL: postgresql://tac_migrator:migrator-db-password-alp944-not-a-secret@postgres:5432/tacbookings",
    "",
  ].join("\n");
}

interface StubDocker {
  /** What the container "exits" with. Docker's own failures are 125 and up. */
  exit?: number;
  /** What the container "prints": the provisioning script's one line. */
  prints?: string;
}

interface DeployStepRun {
  /** The function's own return status, read back inside the harness. */
  returned: string | null;
  /** Each warning the function recorded for the completion banner. */
  warnings: string[];
  /** Whether the deploy's `trap … ERR` fired, which would abort a real deploy. */
  errTrapFired: boolean;
  /** Which of the passed variables are still set in the deploy's own shell. */
  leftExported: string[];
  /** Everything a person or a log could read: stdout, stderr and docker's argv. */
  visible: string;
  /** One recorded line per `docker` call, arguments separated by a single space. */
  dockerCalls: string[];
  /** What the container would have received, from the stub's private record. */
  containerEnv: Record<string, string>;
}

function runDeployStep(
  envFile: string,
  render: ComposeRender | null,
  stub: StubDocker = {},
): DeployStepRun {
  const dir = mkdtempSync(path.join(tmpdir(), "deploy-ai-diagnostics-role-"));
  dirs.push(dir);
  writeFileSync(path.join(dir, ".env"), envFile);
  const renderFile = path.join(dir, "compose-render.yml");
  writeFileSync(renderFile, render ? composeRenderSource(render) : "");

  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const argvLog = path.join(dir, "docker-argv.log");
  const envLog = path.join(dir, "docker-env.log");
  writeFileSync(
    path.join(bin, "docker"),
    [
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$*" >> "${argvLog}"`,
      `: > "${envLog}"`,
      ...PASSED_VARIABLES.map(
        (name) => `printf '%s=%s\\n' "${name}" "\${${name}-<unset>}" >> "${envLog}"`,
      ),
      stub.prints ? `printf '%s\\n' ${JSON.stringify(stub.prints)}` : ":",
      `exit ${stub.exit ?? 0}`,
      "",
    ].join("\n"),
  );
  chmodSync(path.join(bin, "docker"), 0o755);

  const harness = [
    "set -Eeuo pipefail",
    // The deploy runs under `trap fail ERR`: a command this step lets fail
    // outside a condition would abort the whole deploy, whatever it returns.
    "trap 'echo ERR-TRAP-FIRED; exit 97' ERR",
    'MIGRATE_SERVICE="migrate"',
    `TARGET_SERVICE="${TARGET_SERVICE}"`,
    `RESOLVED_COMPOSE_CONFIG="$(cat "${renderFile}")"`,
    'APP_IMAGE=""',
    'WARMUP_WARNINGS=""',
    ...[...HELPERS, FUNCTION].map((name) => shellFunctionSource(script, name)),
    // Called BARE, as the deploy calls it. On the left of `||` bash would switch
    // `set -e` and the ERR trap off for everything inside the function, and a
    // command failing in there would pass unseen.
    FUNCTION,
    'printf \'RETURNED=%s\\n\' "$?"',
    'printf \'%s\\n\' "$WARMUP_WARNINGS" | while IFS= read -r line; do [ -z "$line" ] || printf \'WARNING=%s\\n\' "$line"; done',
    ...PASSED_VARIABLES.map(
      (name) => `[ -z "\${${name}+x}" ] || printf 'LEFT-EXPORTED=%s\\n' "${name}"`,
    ),
  ].join("\n");

  const result = spawnSync("bash", ["-c", harness], {
    cwd: dir,
    encoding: "utf8",
    env: {
      NODE_ENV: "test",
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      DEPLOY_COMMIT_SHA: RELEASE,
    },
  });

  const stdout = result.stdout ?? "";
  const lines = stdout.split("\n");
  const tagged = (tag: string): string[] =>
    lines.filter((line) => line.startsWith(`${tag}=`)).map((line) => line.slice(tag.length + 1));
  const argv = existsSync(argvLog) ? readFileSync(argvLog, "utf8") : "";
  const containerEnv: Record<string, string> = {};
  if (existsSync(envLog)) {
    for (const line of readFileSync(envLog, "utf8").split("\n")) {
      const at = line.indexOf("=");
      if (at > 0) containerEnv[line.slice(0, at)] = line.slice(at + 1);
    }
  }

  return {
    returned: tagged("RETURNED")[0] ?? null,
    warnings: tagged("WARNING"),
    errTrapFired: stdout.includes("ERR-TRAP-FIRED"),
    leftExported: tagged("LEFT-EXPORTED"),
    visible: `${stdout}\n${result.stderr ?? ""}\n${argv}`,
    dockerCalls: argv.split("\n").filter((line) => line.length > 0),
    containerEnv,
  };
}

/** Every 8-character run of each secret, so a truncated or wrapped echo is caught. */
function expectNoSecret(visible: string, secrets: readonly string[]): void {
  for (const secret of secrets) {
    expect(secret.length).toBeGreaterThanOrEqual(8);
    for (let start = 0; start + 8 <= secret.length; start += 1) {
      expect(visible).not.toContain(secret.slice(start, start + 8));
    }
  }
}

/** The password the app, and so the container, derives for this `.env`. */
function derivedPasswordFor(appUrl: string): string {
  const derived = deriveDiagnosticsCredential(appUrl, DEFAULT_AI_DIAGNOSTICS_ROLE_NAME);
  expect(derived).not.toBeNull();
  return derived!.password;
}

// As docker-compose.yml builds them for a web slot, pool settings included.
const STOCK_APP_URL = `postgresql://tac:${OPERATOR_PASSWORD}@postgres:5432/tacbookings?connection_limit=10&pool_timeout=10`;
const SPLIT_APP_URL = `postgresql://tac_app:${APP_PASSWORD}@postgres:5432/tacbookings?connection_limit=10&pool_timeout=10`;
const STOCK_RENDER: ComposeRender = { databaseUrl: STOCK_APP_URL };
const SPLIT_RENDER: ComposeRender = { databaseUrl: SPLIT_APP_URL };
const OPERATOR_URL = `postgresql://tac:${OPERATOR_PASSWORD}@postgres:5432/tacbookings`;

const EXPECTED_DOCKER_CALL = [
  "compose --profile migrate run --rm",
  ...PASSED_VARIABLES.map((name) => `-e ${name}`),
  "migrate ./node_modules/.bin/tsx scripts/diagnostics/provision-ai-diagnostics-role.ts --deploy",
].join(" ");

describe("provision_ai_diagnostics_role (ALP-944)", () => {
  it("runs the provisioning script in the migrate container, naming each variable and giving none a value", () => {
    const run = runDeployStep(SPLIT_ROLES_ENV, SPLIT_RENDER, {
      prints: `AI Diagnostics read-only role ${DEFAULT_AI_DIAGNOSTICS_ROLE_NAME}: created.`,
    });

    expect(run.returned).toBe("0");
    expect(run.errTrapFired).toBe(false);
    expect(run.warnings).toEqual([]);
    // Bare `-e NAME`: Docker reads each from the environment, so no password is
    // on a command line or in a process listing.
    expect(run.dockerCalls).toEqual([EXPECTED_DOCKER_CALL]);
    // The script's one line reaches the operator.
    expect(run.visible).toContain(
      `AI Diagnostics read-only role ${DEFAULT_AI_DIAGNOSTICS_ROLE_NAME}: created.`,
    );
  });

  it("hands the container the operator's connection, the new colour's own, and every role that must keep TEMPORARY", () => {
    const run = runDeployStep(SPLIT_ROLES_ENV, SPLIT_RENDER);

    expect(run.containerEnv).toEqual({
      AI_DIAGNOSTICS_PROVISION_DATABASE_URL: OPERATOR_URL,
      AI_DIAGNOSTICS_APP_DATABASE_URL: SPLIT_APP_URL,
      AI_DIAGNOSTICS_DATABASE_URL: "",
      // The operator, the application role and the migration role: the three
      // `src/lib/database-roles.ts` gives TEMPORARY to, which this step's
      // `REVOKE TEMPORARY … FROM PUBLIC` must never take away from them.
      AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES: "tac,tac_app,tac_migrator",
      RELEASE_ID: RELEASE,
    });
    // Nothing is left exported in the deploy's own shell for later steps.
    expect(run.leftExported).toEqual([]);
  });

  it("names only the operator to keep TEMPORARY when no separate roles are set", () => {
    const run = runDeployStep(STOCK_ENV, STOCK_RENDER);

    expect(run.containerEnv).toMatchObject({
      AI_DIAGNOSTICS_PROVISION_DATABASE_URL: OPERATOR_URL,
      AI_DIAGNOSTICS_APP_DATABASE_URL: STOCK_APP_URL,
      AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES: "tac",
    });
  });

  it("takes the app's connection from what Compose rendered for the new colour, not from .env", () => {
    // The app derives its diagnostics password from ITS `DATABASE_URL`. Compose
    // builds that from `.env`, a value exported in the deploy's shell and any
    // overlay, so the render is the only place that says what the app will hold.
    // Here it disagrees with `.env`, and carries a password Compose had to quote.
    const run = runDeployStep(SPLIT_ROLES_ENV, {
      databaseUrl:
        '"postgresql://tac_app:shell-pa$$word-\\"alp944\\"-not-in-env@postgres:5432/tacbookings?connection_limit=10&pool_timeout=10"',
    });

    expect(run.returned).toBe("0");
    expect(run.errTrapFired).toBe(false);
    expect(run.warnings).toEqual([]);
    expect(run.containerEnv.AI_DIAGNOSTICS_APP_DATABASE_URL).toBe(
      'postgresql://tac_app:shell-pa$word-"alp944"-not-in-env@postgres:5432/tacbookings?connection_limit=10&pool_timeout=10',
    );
  });

  it("passes the diagnostics connection the new colour will be given, whatever .env says", () => {
    const run = runDeployStep(
      // Compose prefers a value exported in the deploy's shell over this line.
      `${SPLIT_ROLES_ENV}AI_DIAGNOSTICS_DATABASE_URL="postgresql://env_role:env-file-password-alp944@postgres:5432/tacbookings"\n`,
      { ...SPLIT_RENDER, diagnosticsUrl: EXPLICIT_URL },
    );

    expect(run.returned).toBe("0");
    expect(run.containerEnv.AI_DIAGNOSTICS_DATABASE_URL).toBe(EXPLICIT_URL);
  });

  it("still returns 0, and leaves the saying-so to the script, when the render gave it nothing", () => {
    // Step 3 refuses a deploy it cannot render, so this is a harness-only state;
    // the function must not be the thing that turns it into a failed deploy.
    const run = runDeployStep(SPLIT_ROLES_ENV, null, { exit: 1 });

    expect(run.returned).toBe("0");
    expect(run.errTrapFired).toBe(false);
    expect(run.containerEnv.AI_DIAGNOSTICS_APP_DATABASE_URL).toBe("");
    expect(run.warnings).toHaveLength(1);
  });

  it("keeps TEMPORARY for the roles an operator lists in .env too, once each", () => {
    // Every deploy now revokes TEMPORARY from PUBLIC; a reporting login that
    // relied on it must be nameable, or the deploy silently takes it away.
    const run = runDeployStep(
      `${SPLIT_ROLES_ENV}AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES="club_reports, tac_app,,restore_check"\n`,
      SPLIT_RENDER,
    );

    expect(run.returned).toBe("0");
    expect(run.containerEnv.AI_DIAGNOSTICS_DB_PRESERVE_TEMP_ROLES).toBe(
      "tac,tac_app,tac_migrator,club_reports,restore_check",
    );
  });

  it.each(["off", "OFF", " off ", '"off"', "false", "FALSE", "0", "no", "No"])(
    "does nothing at all when .env says AI_DIAGNOSTICS_DB_PROVISION=%s",
    (value) => {
      const run = runDeployStep(
        `${SPLIT_ROLES_ENV}AI_DIAGNOSTICS_DB_PROVISION=${value}\n`,
        SPLIT_RENDER,
        { exit: 1 },
      );

      expect(run.returned).toBe("0");
      expect(run.errTrapFired).toBe(false);
      expect(run.dockerCalls).toEqual([]);
      // A choice the operator made is a notice, not a warning to chase.
      expect(run.warnings).toEqual([]);
      expect(run.visible).toMatch(/AI_DIAGNOSTICS_DB_PROVISION=off/);
    },
  );

  it.each([
    ["on", "a value that is not an off value still runs the step"],
    ["yes", "a value that is not an off value still runs the step"],
    ["of", "a misspelt off still runs the step"],
  ])("runs, with one notice, when .env says AI_DIAGNOSTICS_DB_PROVISION=%s (%s)", (value) => {
    const run = runDeployStep(
      `${SPLIT_ROLES_ENV}AI_DIAGNOSTICS_DB_PROVISION=${value}\n`,
      SPLIT_RENDER,
    );
    expect(run.returned).toBe("0");
    expect(run.dockerCalls).toEqual([EXPECTED_DOCKER_CALL]);
    expect(run.warnings).toEqual([]);
    const notices = run.visible
      .split("\n")
      .filter((line) => line.includes("AI_DIAGNOSTICS_DB_PROVISION in .env is not off"));
    expect(notices).toHaveLength(1);
  });

  it("runs with no notice when AI_DIAGNOSTICS_DB_PROVISION is empty", () => {
    const run = runDeployStep(`${SPLIT_ROLES_ENV}AI_DIAGNOSTICS_DB_PROVISION=\n`, SPLIT_RENDER);
    expect(run.returned).toBe("0");
    expect(run.dockerCalls).toEqual([EXPECTED_DOCKER_CALL]);
    expect(run.visible).not.toMatch(/AI_DIAGNOSTICS_DB_PROVISION in \.env is not off/);
  });

  it.each([
    [3, /may not create roles/],
    [4, /AI_DIAGNOSTICS_DATABASE_URL/],
    [1, /could not be set up/],
    // Docker itself failing (no image, no daemon) is the same to a deploy.
    [125, /could not be set up/],
    [137, /could not be set up/],
  ] as const)(
    "never fails the deploy when the container exits %i: it returns 0 and records one warning",
    (exit, wording) => {
      const run = runDeployStep(SPLIT_ROLES_ENV, SPLIT_RENDER, { exit });

      expect(run.returned).toBe("0");
      expect(run.errTrapFired).toBe(false);
      expect(run.dockerCalls).toEqual([EXPECTED_DOCKER_CALL]);
      expect(run.warnings).toHaveLength(1);
      expect(run.warnings[0]).toMatch(/^AI Diagnostics: /);
      expect(run.warnings[0]).toMatch(wording);
      // Every warning says what still works and how to make the line go away.
      expect(run.warnings[0]).toMatch(/AI_DIAGNOSTICS_DB_PROVISION=off/);
    },
  );

  it.each([
    ["the stock single-role stack", STOCK_ENV, STOCK_RENDER, {}],
    ["separate roles", SPLIT_ROLES_ENV, SPLIT_RENDER, {}],
    [
      "separate roles and a connection of the operator's own",
      `${SPLIT_ROLES_ENV}AI_DIAGNOSTICS_DATABASE_URL=${EXPLICIT_URL}\n`,
      { ...SPLIT_RENDER, diagnosticsUrl: EXPLICIT_URL },
      {},
    ],
    ["a container that fails", SPLIT_ROLES_ENV, SPLIT_RENDER, { exit: 1 }],
    ["an operator who may not create roles", SPLIT_ROLES_ENV, SPLIT_RENDER, { exit: 3 }],
    [
      "the step switched off",
      `${SPLIT_ROLES_ENV}AI_DIAGNOSTICS_DB_PROVISION=off\nAI_DIAGNOSTICS_DATABASE_URL=${EXPLICIT_URL}\n`,
      { ...SPLIT_RENDER, diagnosticsUrl: EXPLICIT_URL },
      {},
    ],
  ] as const)(
    "shows no password or connection string anywhere a person or a log reads, with %s",
    (_label, envFile, render, stub) => {
      const run = runDeployStep(envFile, render, stub);

      expect(run.returned).toBe("0");
      expectNoSecret(run.visible, [
        OPERATOR_PASSWORD,
        APP_PASSWORD,
        EXPLICIT_PASSWORD,
        derivedPasswordFor(render.databaseUrl),
      ]);
      expect(run.visible).not.toMatch(/postgres(ql)?:\/\//);
    },
  );

  it("runs after the migrate's own checks and before the new colour starts", () => {
    const deploy = readFileSync(path.resolve(process.cwd(), DEPLOY_SCRIPT), "utf8");
    const migrateStep = deploy.indexOf('step "13/20" "Running Prisma migrations"');
    const grantsCheck = deploy.indexOf("\nverify_least_privilege_role_grants\n", migrateStep);
    const call = deploy.indexOf(`\n${FUNCTION}\n`, migrateStep);
    const nextStep = deploy.indexOf('step "14/20"', migrateStep);

    expect(migrateStep).toBeGreaterThan(0);
    expect(grantsCheck).toBeGreaterThan(migrateStep);
    expect(call).toBeGreaterThan(grantsCheck);
    expect(nextStep).toBeGreaterThan(call);
    // Called once, bare: never inside a condition that could swallow the step.
    expect(deploy.split(`\n${FUNCTION}\n`)).toHaveLength(2);
  });
});
