import { readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";
import { stripComments } from "./support/strip-comments";

/**
 * The opt-in `/finance-legacy*` route keeps the app's cookies away from the
 * club's legacy dashboard (#5611).
 *
 * With `CADDY_LEGACY_ROUTES=on`, `deploy/caddy/legacy-routes-on.caddy` checks
 * each request with the app (`forward_auth`) and then forwards it to the
 * dashboard (`reverse_proxy`). The dashboard does not need the app's cookies:
 * its data export uses its own token. So the `reverse_proxy` removes every app
 * cookie from the forwarded `Cookie` header (two `header_up Cookie` rules) and
 * empties any `Set-Cookie` the dashboard sends for an app cookie name (one
 * `header_down Set-Cookie` rule).
 *
 * WHY JAVASCRIPT CAN STAND IN FOR CADDY HERE. There is no Caddy in the CI stack
 * (see `edge-frame-options-static.test.ts`), and Caddy's rules are Go RE2, not
 * JavaScript regular expressions. The rules are therefore written in, and this
 * file enforces, a subset both engines read identically: literals, `.`, `^`
 * at the start, `(?:…)`, `|`, `*`, character classes and negated classes, and
 * only the escapes `\.` and `\t`. No `\s` (RE2 and JavaScript disagree on which
 * characters it covers), no `{` (a counted repeat, and also a Caddy placeholder,
 * which would stop Caddy compiling the rule at start-up), no lookaround (RE2 has
 * none) and no flags. Caddy applies each rule with Go's `ReplaceAllString`
 * (`modules/caddyhttp/headers/headers.go`, Caddy v2.11.7, the pinned image), and
 * JavaScript's `replace` with the `g` flag finds the same leftmost-first,
 * non-overlapping matches for a pattern that never matches the empty string,
 * which this file also checks. Within that subset, running the rules here is
 * running them as Caddy does.
 *
 * Caddy applies the replacements for one header field in the order written
 * (`applyHeaderOp` appends to one list per field name), which is why the two
 * `header_up Cookie` lines must spell the field identically.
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
 * whitespace, so they are blanked first and only real block braces count. The
 * rules themselves contain no braces (checked below).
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

const onSource = configLines(ON_SNIPPET).join("\n");
const handleBody = blockBody(onSource, "handle /finance-legacy\\*");
const forwardAuthBody = blockBody(handleBody, "forward_auth");
const proxyBody = blockBody(handleBody, "reverse_proxy");
// Read from the raw text, not the blanked block: blanking would hide a `{…}`
// inside a rule from the brace check below. Where the rules sit is checked
// against the blanked block separately.
const rules = rulesIn(onSource);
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

describe("legacy-routes-on.caddy: the rules and where they sit (#5611)", () => {
  it("keeps forward_auth checking the officer with the app's cookies intact", () => {
    expect(forwardAuthBody).toMatch(/^\s*uri \/api\/finance\/legacy-dashboard\/auth\s*$/m);
    // A header rule inside forward_auth would change the request the app
    // checks, and the app recognises the officer by the session cookie.
    expect(forwardAuthBody).not.toMatch(/header_(?:up|down)/);
    // The cookie rules belong to the reverse_proxy, never the handle block itself.
    expect(handleBody.replace(proxyBody, "")).not.toMatch(/header_(?:up|down)|request_header/);
  });

  it("has exactly the two Cookie rules, in order, and the one Set-Cookie rule", () => {
    expect(rules.map((rule) => `${rule.directive} ${rule.field}`)).toEqual([
      "header_up Cookie",
      "header_up Cookie",
      "header_down Set-Cookie",
    ]);
    expect(rules.every((rule) => rule.replacement === "")).toBe(true);
    // Every header rule line was parsed (an unparsed one would escape the
    // table), and every one of them sits inside the reverse_proxy block.
    const headerLines = (text: string) =>
      text.split("\n").filter((line) => /header_(?:up|down)/.test(line));
    expect(headerLines(onSource)).toHaveLength(rules.length);
    expect(headerLines(proxyBody)).toHaveLength(rules.length);
  });

  it("repeats one name alternation, identically, in the three rules", () => {
    const strip = /^\(\?:\^\|;\)\[ \\t\]\*\(\?:(.+)\)=\[\^;\]\*$/.exec(cookieRules[0].pattern);
    const reset = /^\^\[ \\t\]\*\(\?:(.+)\)=\.\*$/.exec(setCookieRules[0].pattern);
    expect(strip, cookieRules[0].pattern).not.toBeNull();
    expect(reset, setCookieRules[0].pattern).not.toBeNull();
    expect(reset![1]).toBe(strip![1]);
    expect(cookieRules[1].pattern).toBe(String.raw`^[ \t]*;[ \t]*`);
  });

  it("uses only syntax Go RE2 and JavaScript read the same way", () => {
    for (const rule of rules) {
      const escapes = rule.pattern.match(/\\./g) ?? [];
      expect(escapes.filter((escape) => escape !== "\\." && escape !== "\\t"), rule.pattern).toEqual([]);
      expect(rule.pattern, "no counted repeats or Caddy placeholders").not.toMatch(/[{}]/);
      expect(rule.pattern.replace(/\(\?:/g, ""), "no lookaround, named groups or flags").not.toMatch(
        /\(\?/,
      );
      expect(rule.pattern, "no end anchor").not.toMatch(/\$/);
      // Go and JavaScript step past an empty match differently; these never make one.
      expect(new RegExp(rule.pattern).test(""), rule.pattern).toBe(false);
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
    "__Secure-authjs.session-token=eyJhbGciOi; Path=/; HttpOnly; Secure; SameSite=Lax",
    "authjs.session-token=; Max-Age=0; Path=/",
    " __Host-authjs.csrf-token=c; Path=/; Secure",
    "signed-in-hint=1; Path=/",
  ])("empties %s, which a browser ignores", (value) => {
    expect(returnedSetCookie(value)).toBe("");
  });

  it.each([
    "_streamlit_xsrf=2|8f2a|b3c1|1764460800; Path=/; SameSite=Lax",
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

/** Non-test source under `src/`, comments removed. */
function appSources() {
  const root = path.resolve(process.cwd(), "src");
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => SOURCE_EXTENSIONS.test(file))
    .filter((file) => !/(?:^|[\\/])__tests__[\\/]|\.test\.|\.spec\./.test(file))
    .map((file) => ({ file, source: stripComments(readFileSync(path.join(root, file), "utf8")) }));
}

describe("every app cookie is on the list (#5611)", () => {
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
    "covers every cookie name constant the app defines, and the app names its cookies only through them",
    () => {
      const sources = appSources();
      const constants = sources.flatMap(({ file, source }) =>
        [...source.matchAll(/\bconst\s+([A-Z][A-Z0-9_]*_COOKIE)\s*=\s*["'`]([^"'`$]+)["'`]/g)].map(
          (match) => ({ file, constant: match[1], name: match[2] }),
        ),
      );
      expect(constants.map(({ name }) => name)).toContain("signed-in-hint");
      expect(constants.map(({ name }) => name)).toContain("tac_hut_leader_pin_session");

      for (const { file, constant, name } of constants) {
        expect(forwardedCookie(`keep=1; ${name}=v`), `${constant} in src/${file}`).toBe("keep=1");
        expect(returnedSetCookie(`${name}=v; Path=/`), `${constant} in src/${file}`).toBe("");
      }

      // A cookie written under a literal name would escape the census above,
      // which reads names from `*_COOKIE` constants. Writes found by what they
      // do: the Next cookie APIs called with a string or an object naming one.
      const literalWrites = sources.flatMap(({ file, source }) =>
        [
          ...source.matchAll(
            /(?:\.cookies|cookieStore|cookies\(\)\))\.set\(\s*(?:["'`]|\{\s*name:\s*["'`])/g,
          ),
        ].map(() => `src/${file}`),
      );
      expect(literalWrites).toEqual([]);
    },
    CENSUS_TIMEOUT_MS,
  );
});

describe("legacy-routes-off.caddy (#5611)", () => {
  it("still adds no route at all", () => {
    expect(configLines(OFF_SNIPPET).filter((line) => line.trim() !== "")).toEqual([]);
  });
});
