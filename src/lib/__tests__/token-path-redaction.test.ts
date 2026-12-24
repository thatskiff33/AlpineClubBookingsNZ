import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { redactSensitiveText } from "@/lib/redact-sensitive-json";
import { TOKEN_PATH_PREFIXES } from "@/lib/token-bearing-url";

/**
 * Whoever holds the address of a `[token]` page or API route can act on it, so
 * no log may record that address in full. This reads the routes from disk: a
 * new one fails here until `TOKEN_PATH_PREFIXES` and Caddy's filter know it.
 */
const ROOT = path.resolve(__dirname, "../../..");
const APP = path.join(ROOT, "src/app");
const TOKEN = "a1B2-c3_D4".repeat(4);

/** `src/app/(public)/pay/[token]` is served at `/pay/<token>`. */
const tokenRoutes = readdirSync(APP, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isDirectory() && /^\[+[^\]]*token\]+$/i.test(entry.name))
  .map((entry) => path.relative(APP, path.join(entry.parentPath, entry.name)).split(path.sep))
  .map((segments) => ({
    directory: segments.join("/"),
    address: `/${segments
      .filter((segment) => !/^\(.*\)$/.test(segment))
      .map((segment) => (segment.startsWith("[") ? TOKEN : segment))
      .join("/")}`,
  }));

/** The three regexp rules, as `[field, expression]`. */
const caddyRules = [
  ...readFileSync(path.join(ROOT, "deploy/caddy/log-redaction.caddy"), "utf8").matchAll(
    /^\t(\S+) regexp "([^"]+)" "\$\{1\}\$\{2\}\$\{3\}REDACTED"$/gm,
  ),
].map(([, field, expression]) => [field, expression] as const);

describe("no log records the address of a [token] route in full", () => {
  it("finds pages and API routes, and drops route groups from the address", () => {
    const addresses = tokenRoutes.map((route) => route.address);
    expect(addresses).toContain(`/family-invite/${TOKEN}`);
    expect(addresses).toContain(`/api/booking-requests/verify/${TOKEN}`);
  });

  it.each(tokenRoutes)("the application redacts $directory", ({ address }) => {
    expect(redactSensitiveText(`GET ${address} 200`)).toBe(
      `GET ${address.replace(TOKEN, "[REDACTED]")} 200`,
    );
    const encoded = encodeURIComponent(address);
    expect(redactSensitiveText(`GET /login?callbackUrl=${encoded} 302`)).toBe(
      `GET /login?callbackUrl=${encoded.replace(TOKEN, "[REDACTED]")} 302`,
    );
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
    const encoded = /\(\(\?i\)%2F\(\?:([^)]*)\)%2F\)/.exec(expression)?.[1];
    expect(literal?.split("|")).toEqual([...TOKEN_PATH_PREFIXES]);
    expect(encoded?.split("|").map(decodeURIComponent)).toEqual([...TOKEN_PATH_PREFIXES]);
  });

  it.each(caddyRules)("Caddy's %s rule redacts every one of them", (_field, expression) => {
    // Go's inline `(?i)` is not JavaScript; the samples need no case folding.
    const pattern = new RegExp(expression.replaceAll("(?i)", ""), "g");
    for (const { address } of tokenRoutes) {
      const encoded = `/login?callbackUrl=${encodeURIComponent(address)}`;
      expect(address.replace(pattern, "$1$2$3REDACTED")).toBe(address.replace(TOKEN, "REDACTED"));
      expect(encoded.replace(pattern, "$1$2$3REDACTED")).toBe(encoded.replace(TOKEN, "REDACTED"));
    }
  });
});
