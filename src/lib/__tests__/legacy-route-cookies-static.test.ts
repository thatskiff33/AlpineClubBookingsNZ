import { readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";
import {
  BLOCKED_SET_COOKIES,
  COMPOSE_PATH,
  COOKIE_CASES,
  OWN_SET_COOKIES,
  PORTS,
  SNIPPET_PATH,
  caddyImageFromCompose,
  cookieCaseProblems,
  proofConfig,
  responseProblems,
} from "../../../scripts/ci/legacy-route-caddy-proof.mjs";
import { stripComments } from "./support/strip-comments";

/**
 * The opt-in `/finance-legacy*` route keeps the app's cookies away from the
 * club's legacy dashboard (#5611).
 *
 * With `CADDY_LEGACY_ROUTES=on`, `deploy/caddy/legacy-routes-on.caddy` checks
 * each request with the app (`forward_auth`) and then forwards it to the
 * dashboard (`reverse_proxy`). The `reverse_proxy` removes every app cookie
 * from the forwarded `Cookie` header (two `header_up Cookie` rules), empties a
 * dashboard `Set-Cookie` for an app cookie name or with no cookie name (two
 * `header_down Set-Cookie` rules), and drops `Clear-Site-Data`. The owner chose
 * this over changing the export, which still needs a signed-in finance viewer
 * as well as its token (decision on #5611).
 *
 * WHY JAVASCRIPT CAN STAND IN FOR CADDY HERE. Caddy's rules are Go RE2, not
 * JavaScript regular expressions. The rules are therefore written in, and this
 * file enforces, a subset both engines read identically: literals, `.`, `^` at
 * the start, `$` only as the end of the value inside `(?:;|$)`, `(?:…)`, `|`,
 * `*`, character classes and negated classes, and only the escapes `\.` and
 * `\t`. No `\s` (RE2 and JavaScript disagree on which characters it covers), no
 * `{` (a counted repeat, and also a Caddy placeholder, which would stop Caddy
 * compiling the rule at start-up), no lookaround (RE2 has none) and no flags.
 * Without flags, `^` and `$` match only at the start and end of the whole value
 * in both engines. Caddy applies each rule with Go's `ReplaceAllString`
 * (`modules/caddyhttp/headers/headers.go`, Caddy v2.11.7, the pinned image), and
 * JavaScript's `replace` with the `g` flag finds the same leftmost-first,
 * non-overlapping matches, provided a rule cannot make an empty match in the
 * middle of a value, where the two engines step on differently. Every rule here
 * either never matches the empty string or is anchored at `^` and ends in `.*`,
 * so its only empty match is on an empty value; this file checks that too.
 * Within that subset, running the rules here is running them as Caddy does.
 * CI also runs them in the pinned Caddy itself
 * (`scripts/ci/legacy-route-caddy-proof.mjs`, in the image security job).
 *
 * Caddy applies the replacements for one header field in the order written
 * (`applyHeaderOp` appends to one list per field name), which is why the
 * lines for one field must spell it identically.
 */

const ON_SNIPPET = "deploy/caddy/legacy-routes-on.caddy";
const OFF_SNIPPET = "deploy/caddy/legacy-routes-off.caddy";

function readRepoFile(relativePath: string) {
  // Test helper: reads a fixed repo file under process.cwd(); relativePath is test-controlled, not user input.
  return readFileSync(path.resolve(process.cwd(), relativePath), "utf8");
}

/** Configuration lines only: the snippet's comments name the rules in prose. */
function configLines(relativePath: string) {
  return readRepoFile(relativePath)
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("#"));
}

/** Index of the `}` closing the block opened at `start`. */
function endOfBlock(source: string, start: number) {
  let depth = 0;
  for (let i = start; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}" && --depth === 0) return i;
  }
  throw new Error("unbalanced braces: could not find the end of the block");
}

/**
 * The body of the first block whose opening line starts with `opener`.
 * Caddy placeholders (`{$CADDY_FINANCE_LEGACY_UPSTREAM}`) use braces but never
 * whitespace, so they are blanked first and only real block braces count.
 */
function blockBody(source: string, opener: string) {
  const blanked = source.replace(/\{[^{}\s]*\}/g, "PLACEHOLDER");
  const at = blanked.search(new RegExp(`^\\s*${opener}(?=[\\s{])`, "m"));
  if (at === -1) throw new Error(`no block opening with ${opener}`);
  const open = blanked.indexOf("{", at);
  return blanked.slice(open + 1, endOfBlock(blanked, open));
}

type Rule = {
  directive: "header_up" | "header_down";
  field: string;
  pattern: string;
  replacement: string;
};

/**
 * A Caddyfile double-quoted token. Caddy's lexer
 * (`caddyconfig/caddyfile/lexer.go`) treats a backslash as an escape only before
 * a double quote; every other backslash is kept, so `\.` and `\t` reach RE2
 * unchanged.
 */
const QUOTED = String.raw`"((?:[^"\\]|\\.)*)"`;
const RULE_LINE = new RegExp(
  String.raw`^\s*(header_up|header_down)\s+(\S+)\s+${QUOTED}\s+${QUOTED}\s*$`,
);
/** `header_down -Field`: Caddy's delete form, one argument with a `-` prefix. */
const DELETE_LINE = /^\s*(header_up|header_down)\s+-(\S+)\s*$/;

function unquote(token: string) {
  return token.replace(/\\"/g, '"');
}

function rulesIn(body: string): Rule[] {
  return body.split("\n").flatMap((line) => {
    const match = RULE_LINE.exec(line);
    if (!match) return [];
    return [
      {
        directive: match[1] as Rule["directive"],
        field: match[2],
        pattern: unquote(match[3]),
        replacement: unquote(match[4]),
      },
    ];
  });
}

function deletesIn(body: string) {
  return body.split("\n").flatMap((line) => {
    const match = DELETE_LINE.exec(line);
    return match ? [`${match[1]} ${match[2]}`] : [];
  });
}

const onSource = configLines(ON_SNIPPET).join("\n");
const handleBody = blockBody(onSource, "handle /finance-legacy\\*");
const forwardAuthBody = blockBody(handleBody, "forward_auth");
const proxyBody = blockBody(handleBody, "reverse_proxy");
// Read from the raw text, not the blanked block: blanking would hide a `{…}`
// inside a rule from the brace check below. Where the rules sit is checked
// against the blanked block separately.
const rules = rulesIn(onSource);
const deletes = deletesIn(onSource);
const cookieRules = rules.filter((rule) => rule.directive === "header_up" && rule.field === "Cookie");
const setCookieRules = rules.filter(
  (rule) => rule.directive === "header_down" && rule.field === "Set-Cookie",
);

/** Applies rules exactly as Caddy's `ReplaceAllString` loop does (see the file header). */
function apply(selected: readonly Rule[], value: string) {
  return selected.reduce(
    (current, rule) => current.replace(new RegExp(rule.pattern, "g"), rule.replacement),
    value,
  );
}

/** What the dashboard receives for a browser's `Cookie` header. */
const forwardedCookie = (header: string) => apply(cookieRules, header);
/** What the browser receives for one `Set-Cookie` value from the dashboard. */
const returnedSetCookie = (value: string) => apply(setCookieRules, value);

/** The name alternation the first Cookie rule and the first Set-Cookie rule share. */
const STRIP_SHAPE = /^\(\?:\^\|;\)\[ \\t\]\*\(\?:(.+)\)\[ \\t\]\*=\[\^;\]\*$/;
const RESET_SHAPE = /^\^\[ \\t\]\*\(\?:(.+)\)\[ \\t\]\*=\.\*$/;
const nameAlternation = STRIP_SHAPE.exec(cookieRules[0]?.pattern ?? "")?.[1] ?? "";

describe("legacy-routes-on.caddy: the rules and where they sit (#5611)", () => {
  it("keeps forward_auth checking the officer with the app's cookies intact", () => {
    expect(forwardAuthBody).toMatch(/^\s*uri \/api\/finance\/legacy-dashboard\/auth\s*$/m);
    // A header rule inside forward_auth would change the request the app
    // checks, and the app recognises the officer by the session cookie.
    expect(forwardAuthBody).not.toMatch(/header_(?:up|down)/);
    // The cookie rules belong to the reverse_proxy, never the handle block itself.
    expect(handleBody.replace(proxyBody, "")).not.toMatch(/header_(?:up|down)|request_header/);
  });

  it("has the two Cookie rules, the two Set-Cookie rules and the Clear-Site-Data delete, in order", () => {
    expect(rules.map((rule) => `${rule.directive} ${rule.field}`)).toEqual([
      "header_up Cookie",
      "header_up Cookie",
      "header_down Set-Cookie",
      "header_down Set-Cookie",
    ]);
    expect(deletes).toEqual(["header_down Clear-Site-Data"]);
    expect(rules.every((rule) => rule.replacement === "")).toBe(true);
    // Every header line was parsed (an unparsed one would escape the tables),
    // and every one of them sits inside the reverse_proxy block.
    const headerLines = (text: string) =>
      text.split("\n").filter((line) => /header_(?:up|down)/.test(line));
    expect(headerLines(onSource)).toHaveLength(rules.length + deletes.length);
    expect(headerLines(proxyBody)).toHaveLength(rules.length + deletes.length);
  });

  it("repeats one name alternation, identically, in the two name rules", () => {
    const reset = RESET_SHAPE.exec(setCookieRules[0]?.pattern ?? "");
    expect(nameAlternation, cookieRules[0]?.pattern).not.toBe("");
    expect(reset, setCookieRules[0]?.pattern).not.toBeNull();
    expect(reset![1]).toBe(nameAlternation);
    expect(cookieRules[1].pattern).toBe(String.raw`^[ \t]*;[ \t]*`);
    expect(setCookieRules[1].pattern).toBe(String.raw`^[ \t]*(?:=|[^=;]*(?:;|$)).*`);
  });

  it("uses only syntax Go RE2 and JavaScript read the same way", () => {
    for (const rule of rules) {
      const escapes = rule.pattern.match(/\\./g) ?? [];
      expect(escapes.filter((escape) => escape !== "\\." && escape !== "\\t"), rule.pattern).toEqual([]);
      expect(rule.pattern, "no counted repeats or Caddy placeholders").not.toMatch(/[{}]/);
      expect(rule.pattern.replace(/\(\?:/g, ""), "no lookaround, named groups or flags").not.toMatch(
        /\(\?/,
      );
      expect(rule.pattern.replace(/\|\$\)/g, ""), "`$` only as the end of the value in `(?:;|$)`").not.toMatch(
        /\$/,
      );
      // Go and JavaScript step past an empty match differently, so a rule may
      // match the empty string only if its one empty match is the whole value.
      if (new RegExp(rule.pattern).test("")) {
        expect(rule.pattern, "a rule that can match nothing must start at ^ and take the rest").toMatch(
          /^\^.*\.\*$/,
        );
      }
    }
  });
});

describe("what the dashboard receives in the Cookie header (#5611)", () => {
  const XSRF = "_streamlit_xsrf=2|8f2a|b3c1|1764460800";

  it.each([
    ["the session cookie alone", "authjs.session-token=eyJhbGciOi", ""],
    ["the session cookie first", `authjs.session-token=eyJhbGciOi; ${XSRF}`, XSRF],
    [
      "the secure session cookie in the middle",
      "a=1; __Secure-authjs.session-token=eyJhbGciOi; b=2",
      "a=1; b=2",
    ],
    ["the secure session cookie last", "a=1; __Secure-authjs.session-token=eyJhbGciOi", "a=1"],
    [
      "both chunks of a chunked session cookie",
      `__Secure-authjs.session-token.0=part0; __Secure-authjs.session-token.1=part1; ${XSRF}`,
      XSRF,
    ],
    ["no space after the separators", "a=1;authjs.session-token=t;b=2", "a=1;b=2"],
    ["a tab after the separators", "a=1;\t__Secure-authjs.session-token=t;\tb=2", "a=1;\tb=2"],
    ["several spaces after the separators", "a=1;   authjs.session-token=t;   b=2", "a=1;   b=2"],
    [
      "several app cookies at once",
      "__Host-authjs.csrf-token=c%7Ch; a=1; __Secure-authjs.callback-url=https%3A%2F%2Fexample.org; signed-in-hint=1; b=2",
      "a=1; b=2",
    ],
    [
      "only app cookies",
      "__Secure-authjs.session-token=t; tac_lodge_display_token=d; tac_hut_leader_pin_session=p",
      "",
    ],
    ["the older version's session cookie", "next-auth.session-token=old; b=1", "b=1"],
    ["an app cookie with a space before its =", "a=1; xero_oauth_state =s; b=2", "a=1; b=2"],
    ["an app cookie with a tab before its =", "xero_oauth_state\t=s; b=2", "b=2"],
  ])("removes %s", (_label, header, expected) => {
    expect(forwardedCookie(header)).toBe(expected);
  });

  it.each([
    ["the dashboard's own cookies", `${XSRF}; theme=dark`],
    ["a cookie whose name merely contains the session cookie's", "x-authjs.session-token-copy=1; a=2"],
    ["a cookie whose name extends an app cookie's", "signed-in-hint-other=1; tac_lodge_display_token_v2=2"],
    ["a cookie whose value contains the session cookie's name", "note=authjs.session-token=abc; a=1"],
    ["an empty header", ""],
  ])("keeps %s", (_label, header) => {
    expect(forwardedCookie(header)).toBe(header);
  });
});

describe("what the browser receives in the dashboard's Set-Cookie (#5611)", () => {
  it.each([
    ["the secure session cookie", "__Secure-authjs.session-token=eyJhbGciOi; Path=/; HttpOnly; Secure; SameSite=Lax"],
    ["a clearing session cookie", "authjs.session-token=; Max-Age=0; Path=/"],
    ["a CSRF cookie after a leading space", " __Host-authjs.csrf-token=c; Path=/; Secure"],
    ["an exact-name app cookie", "signed-in-hint=1; Path=/"],
    ["an app cookie with a space before its =", "xero_oauth_state =v; Path=/"],
    ["an app cookie with a tab before its =", "xero_oauth_state\t=v; Path=/"],
    ["a cookie with no = before its attributes", "xero_oauth_state; Path=/"],
    ["a bare name", "xero_oauth_state"],
    ["a nameless cookie whose value looks like a pair", "=xero_oauth_state=v; Path=/"],
    ["a nameless cookie", "=v"],
    ["a nameless cookie after a space", " =v; Path=/"],
  ])("empties %s, which a browser ignores", (_label, value) => {
    expect(returnedSetCookie(value)).toBe("");
  });

  it.each([
    "_streamlit_xsrf=2|8f2a|b3c1|1764460800; Path=/; SameSite=Lax",
    "dash=1; Path=/",
    "dash=; Max-Age=0",
    "x-authjs.session-token=1; Path=/",
    "theme=authjs.session-token; Path=/",
  ])("passes %s through", (value) => {
    expect(returnedSetCookie(value)).toBe(value);
  });
});

/**
 * The installed Auth.js's own cookie names, read from its source so a new
 * cookie in an Auth.js upgrade is caught (`defaultCookies` in
 * `@auth/core/lib/utils/cookie.js`). `@auth/core` is `next-auth`'s dependency,
 * not ours, so it is found beside `next-auth` in pnpm's store.
 */
function installedAuthJsCookieNames() {
  const nextAuthDir = path.dirname(
    realpathSync(path.resolve(process.cwd(), "node_modules/next-auth/package.json")),
  );
  const source = readFileSync(
    path.join(nextAuthDir, "..", "@auth", "core", "lib", "utils", "cookie.js"),
    "utf8",
  );
  return [...source.matchAll(/name:\s*`\$\{[^}]*\}(authjs\.[\w.-]+)`/g)].map((match) => match[1]);
}

const SOURCE_EXTENSIONS = /\.(?:ts|tsx|mts|cts|js|jsx|mjs)$/;

type Source = { file: string; source: string };

/** Non-test source under `src/`, comments removed, with `src/`-relative POSIX paths. */
function appSources(): Source[] {
  const root = path.resolve(process.cwd(), "src");
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => SOURCE_EXTENSIONS.test(file))
    .filter((file) => !/(?:^|[\\/])__tests__[\\/]|\.test\.|\.spec\./.test(file))
    .map((file) => ({
      file: `src/${file.split(path.sep).join("/")}`,
      source: stripComments(readFileSync(path.join(root, file), "utf8")),
    }));
}

/** Every `const X_COOKIE = "name"` string constant: the app's cookie names. */
function cookieConstants(sources: readonly Source[]) {
  return sources.flatMap(({ file, source }) =>
    [...source.matchAll(/\bconst\s+([A-Z][A-Z0-9_]*_COOKIE)\s*=\s*["'`]([^"'`$]+)["'`]/g)].map(
      (match) => ({ file, constant: match[1], name: match[2] }),
    ),
  );
}

/** The text between the `(` at `open` and its matching `)`. */
function callArguments(source: string, open: number) {
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === "(") depth += 1;
    else if (source[i] === ")" && --depth === 0) return source.slice(open + 1, i);
  }
  return source.slice(open + 1);
}

/**
 * Functions that build a whole `Set-Cookie` value from a `*_COOKIE` constant.
 * Each entry is checked: the function is defined in `file` and writes
 * `${constant}=` there.
 */
const SET_COOKIE_SERIALISERS = [
  { call: "serialiseSignedInHintCookie(", file: "src/lib/signed-in-hint.ts", constant: "SIGNED_IN_HINT_COOKIE" },
  {
    call: "serialiseFamilyInviteReturnCookie(",
    file: "src/lib/family-invite-return-address.ts",
    constant: "FAMILY_INVITE_RETURN_COOKIE",
  },
] as const;

/**
 * Cookie writes whose name is not visible at the call itself. Each says where
 * the name comes from, and `evidence` must appear in `evidenceFile`.
 */
const INDIRECT_COOKIE_WRITES = [
  {
    file: "src/lib/lodge-pin-session.ts",
    argument: "...lodgePinSessionCookieAttributes()",
    sites: 2,
    constant: "HUT_LEADER_PIN_SESSION_COOKIE",
    // The setter and the Lock control spread the same attributes, whose name is the constant.
    evidenceFile: "src/lib/lodge-pin-session.ts",
    evidence: "name: HUT_LEADER_PIN_SESSION_COOKIE",
  },
  {
    file: "src/proxy.ts",
    argument: "plan.setCookie",
    sites: 1,
    constant: "FAMILY_INVITE_RETURN_COOKIE",
    // The family-invite return-address plan's value is always the serialiser's.
    evidenceFile: "src/lib/family-invite-return-address.ts",
    evidence: "setCookie: serialiseFamilyInviteReturnCookie(",
  },
  {
    file: "src/lib/admin-preview.ts",
    argument: "serialized",
    sites: 1,
    constant: "ADMIN_PREVIEW_ROLE_COOKIE",
    // Sign-out's plain Response gets the header a probe NextResponse serialised
    // through applyAdminPreviewCookie, whose own write names the constant.
    evidenceFile: "src/lib/admin-preview.ts",
    evidence: "applyAdminPreviewCookie(probe, value, maxAge);",
  },
] as const;

/** `Set-Cookie` string literals that are not a write, each with its reason. */
const SET_COOKIE_LITERALS_NOT_WRITTEN = [
  // pino's redact list: hides the header in log lines; writes nothing.
  { file: "src/lib/logger.ts", sites: 1 },
] as const;

type CookieWrite = { file: string; kind: string; argument: string };

/**
 * Every cookie write under `src/`, found by what the code does:
 *  - `.set(` on a cookie object: `x.cookies.set(`, a `cookies` writer
 *    parameter, `cookies().set(`, the browser's `cookieStore.set(`, and
 *    `.set(` on any name bound to `cookies()` in the same file;
 *  - a `Set-Cookie` header write: `.append("Set-Cookie", …)`,
 *    `.set("Set-Cookie", …)` or a `"Set-Cookie":` object key;
 *  - a `document.cookie =` assignment.
 * Any other `Set-Cookie` string literal must be listed as not a write.
 */
function cookieWrites(sources: readonly Source[]) {
  const writes: CookieWrite[] = [];
  const unclassifiedLiterals: string[] = [];
  for (const { file, source } of sources) {
    const bound = [...source.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*(?:await\s+)?cookies\(\)/g)].map(
      (match) => match[1],
    );
    const receivers = ["\\bcookies", "cookies\\(\\)\\)?", "\\bcookieStore", ...bound.map((name) => `\\b${name}`)];
    for (const match of source.matchAll(new RegExp(`(?:${receivers.join("|")})\\.set\\(`, "g"))) {
      const open = match.index + match[0].length - 1;
      writes.push({ file, kind: "cookie .set(", argument: callArguments(source, open) });
    }
    for (const match of source.matchAll(/["'`]set-cookie["'`]/gi)) {
      const before = source.slice(Math.max(0, match.index - 40), match.index);
      const after = source.slice(match.index + match[0].length);
      const call = /\.(?:append|set)\(\s*$/.exec(before);
      if (call) {
        const open = match.index - (before.length - call.index) + call[0].indexOf("(");
        writes.push({ file, kind: "Set-Cookie header", argument: callArguments(source, open) });
      } else if (/^\s*:/.test(after)) {
        writes.push({ file, kind: "Set-Cookie header", argument: after.slice(0, 200) });
      } else {
        unclassifiedLiterals.push(file);
      }
    }
    for (const match of source.matchAll(/document\.cookie\s*=(?!=)/g)) {
      writes.push({ file, kind: "document.cookie =", argument: source.slice(match.index, match.index + 200) });
    }
  }
  return { writes, unclassifiedLiterals };
}

describe("every app cookie is on the list, and only those (#5611)", () => {
  it("covers every cookie the installed Auth.js sets, with each prefix and chunk", () => {
    const names = installedAuthJsCookieNames();
    expect(names).toContain("authjs.session-token");
    expect(names).toContain("authjs.csrf-token");

    for (const base of names) {
      for (const name of [base, `__Secure-${base}`, `__Host-${base}`, `${base}.0`, `${base}.1`]) {
        expect(forwardedCookie(`keep=1; ${name}=v; also=2`), name).toBe("keep=1; also=2");
        expect(returnedSetCookie(`${name}=v; Path=/`), name).toBe("");
      }
    }
  });

  it(
    "covers every cookie name constant the app defines, names no other, and every cookie write names one",
    () => {
      const sources = appSources();
      const constants = cookieConstants(sources);
      const names = constants.map(({ name }) => name);
      expect(names).toContain("signed-in-hint");
      expect(names).toContain("tac_hut_leader_pin_session");

      for (const { file, constant, name } of constants) {
        expect(forwardedCookie(`keep=1; ${name}=v`), `${constant} in ${file}`).toBe("keep=1");
        expect(returnedSetCookie(`${name}=v; Path=/`), `${constant} in ${file}`).toBe("");
      }

      // The reverse direction: every exact name on the Caddy list is a cookie
      // the app still defines, so a retired cookie does not linger there.
      const exactNames = nameAlternation
        .split("|")
        .filter((alternative) => !/[()[\]*?]/.test(alternative))
        .map((alternative) => alternative.replace(/\\\./g, "."));
      expect(exactNames.length).toBeGreaterThan(5);
      expect(exactNames.filter((name) => !names.includes(name))).toEqual([]);

      // Every cookie write must name a `*_COOKIE` constant, call a serialiser
      // built on one, or be an indirect write listed above with its evidence.
      const known = new Set(constants.map(({ constant }) => constant));
      const { writes, unclassifiedLiterals } = cookieWrites(sources);
      expect(writes.length, "the scan found the app's cookie writes").toBeGreaterThan(10);
      const indirectUses = new Map<string, number>();
      const unresolved = writes.filter(({ file, argument }) => {
        const direct = argument.match(/\b[A-Z][A-Z0-9_]*_COOKIE\b/g) ?? [];
        if (direct.some((constant) => known.has(constant))) return false;
        if (SET_COOKIE_SERIALISERS.some(({ call }) => argument.includes(call))) return false;
        const indirect = INDIRECT_COOKIE_WRITES.find(
          (entry) => entry.file === file && argument.includes(entry.argument),
        );
        if (!indirect) return true;
        indirectUses.set(indirect.argument, (indirectUses.get(indirect.argument) ?? 0) + 1);
        return false;
      });
      expect(unresolved.map(({ file, kind, argument }) => `${file}: ${kind} ${argument.slice(0, 80)}`)).toEqual([]);

      for (const entry of INDIRECT_COOKIE_WRITES) {
        expect(indirectUses.get(entry.argument) ?? 0, `${entry.file} ${entry.argument}`).toBe(entry.sites);
        expect(known.has(entry.constant), entry.constant).toBe(true);
        expect(stripComments(readRepoFile(entry.evidenceFile)), entry.evidence).toContain(entry.evidence);
      }
      for (const { call, file, constant } of SET_COOKIE_SERIALISERS) {
        const source = stripComments(readRepoFile(file));
        expect(source, call).toMatch(new RegExp(`function ${call.replace("(", "")}\\(`));
        expect(source, constant).toContain(`\${${constant}}=`);
        expect(known.has(constant), constant).toBe(true);
      }
      expect(unclassifiedLiterals.sort()).toEqual(
        SET_COOKIE_LITERALS_NOT_WRITTEN.flatMap(({ file, sites }) => Array<string>(sites).fill(file)).sort(),
      );
    },
    CENSUS_TIMEOUT_MS,
  );
});

describe("the CI runtime proof's tables and checks (#5611)", () => {
  it("expects, for every request, what the rules themselves produce", () => {
    for (const testCase of COOKIE_CASES) {
      expect(forwardedCookie(testCase.cookie ?? ""), testCase.label).toBe(testCase.dashboard);
    }
    for (const value of BLOCKED_SET_COOKIES) expect(returnedSetCookie(value), value).toBe("");
    for (const value of OWN_SET_COOKIES) expect(returnedSetCookie(value), value).toBe(value);
  });

  it("reads the pinned image from docker-compose.yml and refuses an unpinned one", () => {
    const compose = readRepoFile(COMPOSE_PATH);
    const image = caddyImageFromCompose(compose);
    expect(image).toMatch(/^caddy:[\w.-]+@sha256:[0-9a-f]{64}$/);
    expect(compose.split(/\r?\n/)).toContain(`    image: ${image}`);
    const unpinned = "services:\n  caddy:\n    image: caddy:2-alpine\n  migrate:\n    image: x@sha256:" + "a".repeat(64);
    expect(() => caddyImageFromCompose(unpinned)).toThrow(/not pinned/);
    expect(() => caddyImageFromCompose("services:\n  app:\n    image: y\n")).toThrow(/no top-level `caddy:`/);
  });

  it("changes nothing in the snippet but the app's address", () => {
    const original = readRepoFile(SNIPPET_PATH);
    const { snippet, caddyfile } = proofConfig(original);
    const changed = original.split("\n").filter((line, index) => line !== snippet.split("\n")[index]);
    expect(changed.map((line) => line.trim())).toEqual(["forward_auth app:3000 {"]);
    expect(snippet).toContain(`forward_auth 127.0.0.1:${PORTS.auth} {`);
    expect(caddyfile).toContain("import /proof/legacy-routes-on.caddy");
    expect(() => proofConfig(original.replace("forward_auth app:3000", "forward_auth app:3001"))).toThrow(/exactly one/);
  });

  it("fails a request that leaks, loses the check's cookies or never reaches the dashboard", () => {
    const [onlySession] = COOKIE_CASES;
    const clean = { status: 200, authCookie: onlySession.cookie, dashboardCookie: "" };
    expect(cookieCaseProblems(onlySession, clean)).toEqual([]);
    expect(cookieCaseProblems(onlySession, { ...clean, dashboardCookie: null })).toEqual([]);
    expect(cookieCaseProblems(onlySession, { ...clean, dashboardCookie: onlySession.cookie })).toHaveLength(1);
    expect(cookieCaseProblems(onlySession, { ...clean, authCookie: null })).toHaveLength(1);
    expect(cookieCaseProblems(onlySession, { ...clean, dashboardCookie: undefined })).toHaveLength(1);
    expect(cookieCaseProblems(onlySession, { ...clean, status: 302 })).toHaveLength(1);
  });

  it("fails a response that sets an app cookie, keeps Clear-Site-Data or loses the dashboard's own cookies", () => {
    const clean = { setCookies: ["", "", ...OWN_SET_COOKIES, ""], headers: {} };
    expect(responseProblems(clean)).toEqual([]);
    for (const value of BLOCKED_SET_COOKIES) {
      expect(responseProblems({ ...clean, setCookies: [...clean.setCookies, value] }), value).toHaveLength(1);
    }
    expect(responseProblems({ ...clean, headers: { "clear-site-data": '"cookies"' } })).toHaveLength(1);
    expect(responseProblems({ ...clean, setCookies: OWN_SET_COOKIES.slice(1) })).toHaveLength(1);
  });
});

describe("legacy-routes-off.caddy (#5611)", () => {
  it("still adds no route at all", () => {
    expect(configLines(OFF_SNIPPET).filter((line) => line.trim() !== "")).toEqual([]);
  });
});
