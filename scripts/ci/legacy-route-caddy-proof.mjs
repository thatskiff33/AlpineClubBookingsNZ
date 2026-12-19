// Runtime proof of `deploy/caddy/legacy-routes-on.caddy` under the pinned
// Caddy image (#5611). Run by the `Image security gate (Trivy CRITICAL)` job
// in `.github/workflows/ci.yml` on every pull request and push.
//
// What it does:
//   1. Reads the Caddy image, tag AND digest, from the `caddy` service in
//      `docker-compose.yml`, the one place it is pinned, so the proof always
//      runs the image production runs. It pulls that digest from Google's mirror,
//      not Docker Hub, whose anonymous rate limit can fail a runner's pull
//      (Sekreton ALP-940, `ci-images.mjs`); the log line names the reference.
//   2. Copies the committed snippet into a temporary directory, changing only
//      the app's address (`forward_auth app:3000`, a Compose service name in
//      production) to the auth stub. Every cookie rule is used as committed.
//   3. Starts two stubs on 127.0.0.1: the app's auth check (answers 204 and
//      records the Cookie header it got) and an echo "dashboard" (records the
//      Cookie header it got and answers with a fixed set of `Set-Cookie`
//      values and a `Clear-Site-Data` header).
//   4. Runs `caddy validate`, then `caddy run`, in the pinned image, sends the
//      table of Cookie headers below through Caddy, and compares what each
//      stub received and what came back with what the rules must produce.
//
// Networking on the `ubuntu-26.04` runners: Caddy runs with
// `docker run --network host`. On Linux, Docker's host network mode puts the
// container in the runner's own network namespace, so Caddy reaches the stubs
// at 127.0.0.1 and this script reaches Caddy at 127.0.0.1, with no port
// publishing and no shared Docker network. Host networking is a Linux Docker
// Engine feature, which is what GitHub's Ubuntu runners have; this script is
// not meant for Docker Desktop.
//
// Output: one line per case (PASS or FAIL, with what was sent and what each
// side received), the response check, Caddy's version, and on any failure
// the last lines of Caddy's log, so a failure can be diagnosed from the CI log
// alone. Exit code 0 only when every case passed.
//
// The tables and checks are exported, and
// `src/lib/__tests__/legacy-route-cookies-static.test.ts` runs them locally:
// it checks each expected value against the rules themselves, and that the
// checks flag a leak.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { isMainModule } from "../lib/is-main-module.mjs";
import { gcrLibraryImage } from "./ci-images.mjs";

export const SNIPPET_PATH = "deploy/caddy/legacy-routes-on.caddy";
export const COMPOSE_PATH = "docker-compose.yml";
const APP_ADDRESS = "forward_auth app:3000";
export const PORTS = Object.freeze({ auth: 18300, dashboard: 18501, edge: 18080 });

/**
 * The pinned Caddy image: the first `image:` line inside the `caddy:` service
 * of `docker-compose.yml`. Refuses anything not pinned by digest.
 */
export function caddyImageFromCompose(composeText) {
  const lines = composeText.split(/\r?\n/);
  const start = lines.findIndex((line) => /^ {2}caddy:\s*$/.test(line));
  if (start === -1) throw new Error("docker-compose.yml has no top-level `caddy:` service");
  for (const line of lines.slice(start + 1)) {
    if (/^ {2}\S/.test(line)) break; // the next service
    const match = /^ {4}image:\s*(\S+)\s*$/.exec(line);
    if (match) {
      if (!/^caddy:[\w.-]+@sha256:[0-9a-f]{64}$/.test(match[1])) {
        throw new Error(`the caddy service's image is not pinned by tag and digest: ${match[1]}`);
      }
      return match[1];
    }
  }
  throw new Error("the caddy service in docker-compose.yml has no image line");
}

/**
 * The snippet with only the app's address changed, and a Caddyfile that
 * imports it inside a plain-HTTP site on 127.0.0.1.
 */
export function proofConfig(snippet, ports = PORTS, snippetMount = "/proof/legacy-routes-on.caddy") {
  const occurrences = snippet.split(APP_ADDRESS).length - 1;
  if (occurrences !== 1) {
    throw new Error(`expected exactly one \`${APP_ADDRESS}\` in the snippet, found ${occurrences}`);
  }
  return {
    snippet: snippet.replace(APP_ADDRESS, `forward_auth 127.0.0.1:${ports.auth}`),
    caddyfile: [
      "{",
      "\tadmin off",
      "\tauto_https off",
      "}",
      `http://127.0.0.1:${ports.edge} {`,
      `\timport ${snippetMount}`,
      '\trespond "not the legacy route" 404',
      "}",
      "",
    ].join("\n"),
  };
}

/**
 * Cookie headers a browser might send, and exactly what the dashboard must
 * receive for each. `""` means no app or dashboard cookie is left: an empty
 * header or none at all. The auth check must receive `cookie` unchanged.
 */
export const COOKIE_CASES = Object.freeze([
  { label: "only the session cookie", cookie: "authjs.session-token=SECRET", dashboard: "" },
  { label: "session first", cookie: "authjs.session-token=SECRET; _streamlit_xsrf=abc", dashboard: "_streamlit_xsrf=abc" },
  { label: "session in the middle", cookie: "a=1; authjs.session-token=SECRET; _streamlit_xsrf=abc", dashboard: "a=1; _streamlit_xsrf=abc" },
  { label: "session last", cookie: "_streamlit_xsrf=abc; authjs.session-token=SECRET", dashboard: "_streamlit_xsrf=abc" },
  {
    label: "__Secure- form with chunks",
    cookie: "__Secure-authjs.session-token.0=AA; __Secure-authjs.session-token.1=BB; keep=1",
    dashboard: "keep=1",
  },
  { label: "no spaces after separators", cookie: "a=1;authjs.session-token=SECRET;b=2", dashboard: "a=1;b=2" },
  {
    label: "several app cookies",
    cookie: "authjs.session-token=SECRET; __Host-authjs.csrf-token=T; admin-menu-role=x; tac_hut_leader_pin_session=p; dash=ok",
    dashboard: "dash=ok",
  },
  { label: "old next-auth cookie", cookie: "next-auth.session-token=OLD; dash=ok", dashboard: "dash=ok" },
  { label: "app cookie with a space before =", cookie: "a=1; xero_oauth_state =s; dash=ok", dashboard: "a=1; dash=ok" },
  {
    label: "name that only contains the session name",
    cookie: "x-authjs.session-token-copy=kept; dash=ok",
    dashboard: "x-authjs.session-token-copy=kept; dash=ok",
  },
  {
    label: "value that contains the session name",
    cookie: "note=authjs.session-token=inside; dash=ok",
    dashboard: "note=authjs.session-token=inside; dash=ok",
  },
  { label: "only dashboard cookies", cookie: "_streamlit_xsrf=abc; dash=ok", dashboard: "_streamlit_xsrf=abc; dash=ok" },
  { label: "no Cookie header at all", cookie: null, dashboard: "" },
]);

/** `Set-Cookie` values the dashboard sends that must never reach the browser. */
export const BLOCKED_SET_COOKIES = Object.freeze([
  "authjs.session-token=FORGED; Path=/; HttpOnly",
  "__Secure-authjs.session-token=; Max-Age=0; Path=/",
  "xero_oauth_state =v; Path=/",
  "xero_oauth_state; Path=/",
  "xero_oauth_state",
  "=xero_oauth_state=v; Path=/",
  "=v",
]);

/** The dashboard's own `Set-Cookie` values, which must reach the browser unchanged. */
export const OWN_SET_COOKIES = Object.freeze([
  "_streamlit_xsrf=abc123; Path=/",
  "x-authjs.session-token-copy=kept; Path=/",
  "dash=; Max-Age=0",
]);

/** The header the dashboard sends that must never reach the browser. */
export const BLOCKED_RESPONSE_HEADER = Object.freeze({ name: "Clear-Site-Data", value: '"cookies"' });

/** What went wrong with one request, as plain sentences; empty when it passed. */
export function cookieCaseProblems(testCase, observed) {
  const problems = [];
  if (observed.status !== 200) problems.push(`Caddy answered ${observed.status}, not 200`);
  if ((observed.authCookie ?? null) !== testCase.cookie) {
    problems.push(`the auth check received ${JSON.stringify(observed.authCookie ?? null)}, not the request's cookies`);
  }
  if (observed.dashboardCookie === undefined) {
    problems.push("the request never reached the dashboard");
  } else if ((observed.dashboardCookie ?? "") !== testCase.dashboard) {
    problems.push(
      `the dashboard received ${JSON.stringify(observed.dashboardCookie)}, expected ${JSON.stringify(testCase.dashboard)}`,
    );
  }
  return problems;
}

/**
 * What went wrong with the response the browser received; empty when it
 * passed. Empty `Set-Cookie` values are what the rules leave behind, and a
 * browser ignores them, so they are not counted.
 */
export function responseProblems({ setCookies, headers }) {
  const problems = [];
  const received = setCookies.filter((value) => value.trim() !== "");
  for (const value of received) {
    if (!OWN_SET_COOKIES.includes(value)) problems.push(`the browser received Set-Cookie ${JSON.stringify(value)}`);
  }
  for (const value of OWN_SET_COOKIES) {
    if (!received.includes(value)) problems.push(`the dashboard's own Set-Cookie ${JSON.stringify(value)} did not reach the browser`);
  }
  if (BLOCKED_RESPONSE_HEADER.name.toLowerCase() in headers) {
    problems.push(`the browser received ${BLOCKED_RESPONSE_HEADER.name}`);
  }
  return problems;
}

function docker(args, options = {}) {
  return spawnSync("docker", args, { encoding: "utf8", ...options });
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
}

function send(cookie, ports) {
  return new Promise((resolve, reject) => {
    const headers = cookie === null ? {} : { Cookie: cookie };
    const request = http.request(
      { host: "127.0.0.1", port: ports.edge, path: "/finance-legacy/", headers, timeout: 5000 },
      (response) => {
        response.resume();
        response.on("end", () =>
          resolve({ status: response.statusCode, setCookies: response.headers["set-cookie"] ?? [], headers: response.headers }),
        );
      },
    );
    request.on("timeout", () => request.destroy(new Error("request timed out")));
    request.on("error", reject);
    request.end();
  });
}

async function main() {
  const root = process.cwd();
  const image = gcrLibraryImage("caddy", caddyImageFromCompose(readFileSync(path.join(root, COMPOSE_PATH), "utf8")));
  const config = proofConfig(readFileSync(path.join(root, SNIPPET_PATH), "utf8"));
  const work = mkdtempSync(path.join(tmpdir(), "legacy-route-proof-"));
  writeFileSync(path.join(work, "legacy-routes-on.caddy"), config.snippet);
  writeFileSync(path.join(work, "Caddyfile"), config.caddyfile);
  const name = `legacy-route-proof-${process.pid}`;
  const runArgs = [
    "--network", "host",
    "-v", `${work}:/proof:ro`,
    "-e", `CADDY_FINANCE_LEGACY_UPSTREAM=127.0.0.1:${PORTS.dashboard}`,
  ];
  let authSaw;
  let dashboardSaw;
  const auth = http.createServer((request, response) => {
    authSaw = request.headers.cookie ?? null;
    response.statusCode = 204;
    response.end();
  });
  const dashboard = http.createServer((request, response) => {
    dashboardSaw = request.headers.cookie ?? null;
    response.setHeader("Set-Cookie", [...BLOCKED_SET_COOKIES, ...OWN_SET_COOKIES]);
    response.setHeader(BLOCKED_RESPONSE_HEADER.name, BLOCKED_RESPONSE_HEADER.value);
    response.setHeader("Content-Type", "text/plain");
    response.end("dashboard");
  });
  let failures = 0;
  let started = false;
  try {
    console.log(`Caddy image (the ${COMPOSE_PATH} pin, pulled from Google's mirror): ${image}`);
    const version = docker(["run", "--rm", image, "caddy", "version"]);
    if (version.status !== 0) throw new Error(`could not run the Caddy image:\n${version.stderr}`);
    console.log(`Caddy version: ${version.stdout.trim()}`);

    const validate = docker(["run", "--rm", ...runArgs, image, "caddy", "validate", "--config", "/proof/Caddyfile", "--adapter", "caddyfile"]);
    if (validate.status !== 0) {
      throw new Error(`Caddy rejected ${SNIPPET_PATH} (caddy validate exit ${validate.status}):\n${validate.stderr}`);
    }
    console.log("caddy validate: the snippet is a valid configuration");

    await listen(auth, PORTS.auth);
    await listen(dashboard, PORTS.dashboard);
    const run = docker(["run", "-d", "--name", name, ...runArgs, image, "caddy", "run", "--config", "/proof/Caddyfile", "--adapter", "caddyfile"]);
    if (run.status !== 0) throw new Error(`could not start Caddy:\n${run.stderr}`);
    started = true;

    let up = false;
    for (let attempt = 0; attempt < 60 && !up; attempt += 1) {
      try {
        await send(null, PORTS);
        up = true;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    if (!up) throw new Error("Caddy did not start answering on 127.0.0.1 within 15 seconds");

    let lastResponse;
    for (const testCase of COOKIE_CASES) {
      authSaw = undefined;
      dashboardSaw = undefined;
      const response = await send(testCase.cookie, PORTS);
      lastResponse = response;
      const problems = cookieCaseProblems(testCase, { status: response.status, authCookie: authSaw, dashboardCookie: dashboardSaw });
      failures += problems.length > 0 ? 1 : 0;
      console.log(
        `${problems.length === 0 ? "PASS" : "FAIL"}  ${testCase.label}: sent ${JSON.stringify(testCase.cookie)}; ` +
          `the check received ${JSON.stringify(authSaw ?? null)}; the dashboard received ${JSON.stringify(dashboardSaw ?? null)}` +
          (problems.length ? `\n      ${problems.join("\n      ")}` : ""),
      );
    }

    const problems = responseProblems(lastResponse);
    failures += problems.length > 0 ? 1 : 0;
    console.log(
      `${problems.length === 0 ? "PASS" : "FAIL"}  the dashboard's response: Set-Cookie values reaching the browser ` +
        `${JSON.stringify(lastResponse.setCookies)}; Clear-Site-Data ${BLOCKED_RESPONSE_HEADER.name.toLowerCase() in lastResponse.headers ? "present" : "absent"}` +
        (problems.length ? `\n      ${problems.join("\n      ")}` : ""),
    );
  } catch (error) {
    failures += 1;
    console.log(`FAIL  ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (started) {
      if (failures > 0) {
        const logs = docker(["logs", "--tail", "60", name]);
        console.log(`Last lines of Caddy's log:\n${logs.stdout}${logs.stderr}`);
      }
      docker(["rm", "-f", name]);
    }
    auth.close();
    dashboard.close();
    rmSync(work, { recursive: true, force: true });
  }
  console.log(
    failures === 0
      ? `RESULT: every case behaved as ${SNIPPET_PATH} intends`
      : `RESULT: ${failures} check(s) FAILED; see the FAIL lines above`,
  );
  return failures === 0 ? 0 : 1;
}

if (isMainModule(import.meta.url)) {
  // A hard ceiling, so a hung container or stub can never hold the CI job.
  const ceiling = setTimeout(() => {
    console.log("FAIL  the proof did not finish within 120 seconds");
    spawn("docker", ["rm", "-f", `legacy-route-proof-${process.pid}`], { stdio: "ignore" });
    process.exit(1);
  }, 120_000);
  main().then((code) => {
    clearTimeout(ceiling);
    process.exit(code);
  });
}
