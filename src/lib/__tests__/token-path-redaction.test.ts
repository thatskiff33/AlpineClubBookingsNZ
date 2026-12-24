import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { redactSensitiveText } from "@/lib/redact-sensitive-json";
import { TOKEN_PATH_PREFIXES, TOKEN_QUERY_KEYS } from "@/lib/token-bearing-url";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * Whoever holds the address of a `[token]` page or API route can act on it, so
 * no log may record that address in full. This reads the routes from disk: a
 * new one fails here until `TOKEN_PATH_PREFIXES` and Caddy's filter know it, and
 * a new name for a dynamic segment fails until `SEGMENT_NAMES` judges it.
 */
const ROOT = path.resolve(__dirname, "../../..");
const APP = path.join(ROOT, "src/app");
const TOKEN = "a1B2-c3_D4".repeat(4);

/**
 * Every name a dynamic segment has under `src/app`. "secret" means that holding
 * the value is enough to act, so its routes must be redacted. Anything a session
 * or a signature still has to back up is "not secret".
 */
const SEGMENT_NAMES: Record<string, "secret" | "not secret"> = {
  token: "secret",
  // Deliberately not redacted: a group booking's join code is short, reusable and
  // made to be shared, and its public lookup returns only summary fields.
  code: "not secret",
  // Record ids.
  id: "not secret",
  correctionId: "not secret",
  creditNoteId: "not secret",
  dependentId: "not secret",
  guestId: "not secret",
  localId: "not secret",
  memberId: "not secret",
  participantId: "not secret",
  requestId: "not secret",
  // A message board image: random, but served only to a signed-in member.
  publicId: "not secret",
  // Dates, kinds and positions.
  date: "not secret",
  localModel: "not secret",
  service: "not secret",
  slot: "not secret",
  // Catch-alls: Auth.js, uploaded public images, website pages, unknown API paths.
  nextauth: "not secret",
  path: "not secret",
  slug: "not secret",
  unmatched: "not secret",
};

/** `token` for `[token]`, `slug` for `[...slug]` and `[[...slug]]`; otherwise undefined. */
const segmentName = (directory: string) => /\[(?:\.\.\.)?([^\[\]]+)\]/.exec(directory)?.[1];
const isSecret = (directory: string) => SEGMENT_NAMES[segmentName(directory) ?? ""] === "secret";

/** Every directory for a dynamic segment, as its path below `src/app`. */
const dynamicRoutes = readdirSync(APP, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isDirectory() && segmentName(entry.name))
  .map((entry) => path.relative(APP, path.join(entry.parentPath, entry.name)).split(path.sep));

/** `src/app/(public)/pay/[token]` is served at `/pay/<token>`. */
const tokenRoutes = dynamicRoutes
  .filter((segments) => isSecret(segments.at(-1)!))
  .map((segments) => ({
    directory: segments.join("/"),
    address: `/${segments
      .filter((segment) => !/^\(.*\)$/.test(segment))
      .map((segment) => (isSecret(segment) ? TOKEN : segmentName(segment) ? "1" : segment))
      .join("/")}`,
  }));

/**
 * The address inside a login redirect, and inside a page that a login redirect
 * returns to. The second encodes it twice.
 */
const redirectsTo = (address: string) => {
  const once = encodeURIComponent(address);
  const twice = encodeURIComponent(`/profile?returnTo=${once}`);
  return [`/login?callbackUrl=${once}`, `/login?callbackUrl=${twice}`];
};

/** The three regexp rules, as `[field, expression]`. */
const caddyRules = [
  ...readFileSync(path.join(ROOT, "deploy/caddy/log-redaction.caddy"), "utf8").matchAll(
    /^\t(\S+) regexp "([^"]+)" "\$\{1\}\$\{2\}\$\{3\}REDACTED"$/gm,
  ),
].map(([, field, expression]) => [field, expression] as const);

// The one walk of `src/app` runs above, while Vitest collects this file, where no
// timeout applies. The budget is for the cases that go through what it found.
describe("no log records the address of a [token] route in full", { timeout: CENSUS_TIMEOUT_MS }, () => {
  it("knows whether each dynamic segment name under src/app is a secret", () => {
    const names = new Set(dynamicRoutes.map((segments) => segmentName(segments.at(-1)!)));
    expect([...names].sort()).toEqual(Object.keys(SEGMENT_NAMES).sort());
  });

  it("finds pages and API routes, and drops route groups from the address", () => {
    const addresses = tokenRoutes.map((route) => route.address);
    expect(addresses).toContain(`/family-invite/${TOKEN}`);
    expect(addresses).toContain(`/api/booking-requests/verify/${TOKEN}`);
  });

  it.each(tokenRoutes)("the application redacts $directory", ({ address }) => {
    expect(redactSensitiveText(`GET ${address} 200`)).toBe(
      `GET ${address.replace(TOKEN, "[REDACTED]")} 200`,
    );
    for (const redirect of redirectsTo(address)) {
      expect(redactSensitiveText(`GET ${redirect} 302`)).toBe(
        `GET ${redirect.replace(TOKEN, "[REDACTED]")} 302`,
      );
    }
  });

  it("Caddy has the three rules", () => {
    expect(caddyRules.map(([field]) => field)).toEqual([
      "request>uri",
      "request>headers>Referer",
      "resp_headers>Location",
    ]);
  });

  it.each(caddyRules)("Caddy's %s rule names the same prefixes, in both spellings", (_field, expression) => {
    const literal = /\(\/\(\?:([^)]*)\)\/\)/.exec(expression)?.[1];
    // `%(?:25)*2F` is a slash encoded any number of times.
    const encoded = /\(\(\?i\)%2F\(\?:([^)]*)\)%2F\)/.exec(expression.replaceAll("%(?:25)*2F", "%2F"))?.[1];
    expect(literal?.split("|")).toEqual([...TOKEN_PATH_PREFIXES]);
    expect(encoded?.split("|").map(decodeURIComponent)).toEqual([...TOKEN_PATH_PREFIXES]);
  });

  it.each(caddyRules)("Caddy's %s rule redacts every one of them", (_field, expression) => {
    // Go's inline `(?i)` is not JavaScript; the samples need no case folding.
    const pattern = new RegExp(expression.replaceAll("(?i)", ""), "g");
    for (const { address } of tokenRoutes) {
      for (const logged of [address, ...redirectsTo(address)]) {
        expect(logged.replace(pattern, "$1$2$3REDACTED")).toBe(logged.replace(TOKEN, "REDACTED"));
      }
    }
  });
});

/**
 * A credential in an address's query. Every key is listed by hand in
 * `TOKEN_QUERY_KEYS`: nothing on disk says which query parameter is a secret.
 */
describe("no log records a credential in an address's query", () => {
  // The shape `encodePreviewGrant` makes: two base64url parts.
  const GRANT = `${TOKEN}.${TOKEN}`;
  const DISPLAY = `/display?previewGrant=${GRANT}`;
  const addresses = [
    DISPLAY,
    `/api/display/state?previewGrant=${GRANT}`,
    `/display?lodge=1&previewGrant=${GRANT}`,
    ...redirectsTo(DISPLAY),
    ...redirectsTo(`/display?lodge=1&previewGrant=${GRANT}`),
  ];

  it.each(addresses)("the application redacts %s", (address) => {
    expect(redactSensitiveText(`GET ${address}&ref=1 200`)).toBe(
      `GET ${address.replace(GRANT, "[REDACTED]")}&ref=1 200`,
    );
  });

  it.each(caddyRules)("Caddy's %s rule redacts a preview grant", (_field, expression) => {
    const pattern = new RegExp(expression.replaceAll("(?i)", ""), "g");
    for (const address of addresses) {
      expect(`${address}&ref=1`.replace(pattern, "$1$2$3REDACTED")).toBe(
        `${address.replace(GRANT, "REDACTED")}&ref=1`,
      );
    }
  });

  it.each(caddyRules)("Caddy's %s rule names the same query keys", (_field, expression) => {
    // The spelling is compared too: `client_secret` alone would miss `client-secret`.
    const keys = TOKEN_QUERY_KEYS.map((key) => key.replaceAll("_", "[_-]?")).join("|");
    expect(expression).toContain(`((?i)(?:[?&]|%(?:25)*(?:3F|26))(?:${keys})(?:=|%(?:25)*3D))`);
  });

  it.each(TOKEN_QUERY_KEYS)("%s is redacted by both, plain and inside a login redirect", (key) => {
    const address = `/page?${key}=${TOKEN}`;
    for (const logged of [address, ...redirectsTo(address)]) {
      expect(redactSensitiveText(logged)).toBe(logged.replace(TOKEN, "[REDACTED]"));
      for (const [, expression] of caddyRules) {
        const pattern = new RegExp(expression.replaceAll("(?i)", ""), "g");
        expect(logged.replace(pattern, "$1$2$3REDACTED")).toBe(logged.replace(TOKEN, "REDACTED"));
      }
    }
  });
});
