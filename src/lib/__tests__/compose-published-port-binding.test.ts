import { describe, expect, it } from "vitest";

import { composeFiles, composeServices, readRepoFile } from "@/lib/__tests__/helpers/compose";

/**
 * EVERY PORT A TRACKED COMPOSE FILE PUBLISHES LISTENS ON LOOPBACK BY DEFAULT
 * (#5497).
 *
 * Compose publishes `"3001:3000"` on every network address of the host. The
 * staging app did exactly that while its database and mail catcher beside it
 * were on `127.0.0.1`, so a staging copy was reachable by anyone on the same
 * network. Nothing that drives these stacks needs more than loopback: the E2E
 * and load harnesses run on the same machine and Caddy reaches the app over the
 * Compose network. An operator who does browse to a staging machine by its
 * network address opts in with `STAGING_HTTP_BIND`.
 *
 * Only Caddy's 80/443, the public front door, may listen everywhere. Each entry
 * below is judged with every `${VAR:-default}` resolved to its default, which is
 * what a deployment gets when nobody sets the variable.
 *
 * Reads repository files from disk, so `test:related` cannot select it; run it
 * by name (`docs/TESTING.md`).
 */

/** `<file>#<service>` allowed to publish on every interface, with the reason. */
const PUBLIC_BY_DESIGN = new Map<string, string>([
  ["docker-compose.yml#caddy", "the public HTTPS front door"],
]);

const STAGING_COMPOSE = "docker-compose.staging.yml";
const STAGING_ENV_EXAMPLE = ".env.staging.example";

/**
 * Short-syntax port entries under a service's `ports:` key. A list item that is
 * not short syntax (the long `- target:` form) is returned in `unparsed`, so a
 * shape this reader does not understand fails the census instead of passing it.
 */
function publishedPorts(serviceBody: string): { entries: string[]; unparsed: string[] } {
  const entries: string[] = [];
  const unparsed: string[] = [];
  let portsIndent: number | null = null;
  for (const line of serviceBody.split(/\r?\n/)) {
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    const indent = line.length - line.trimStart().length;
    if (portsIndent !== null && indent <= portsIndent) portsIndent = null;
    const key = line.match(/^(\s*)ports:\s*(?:!\w+)?\s*(?:#.*)?$/);
    if (key) {
      portsIndent = key[1].length;
      continue;
    }
    if (portsIndent === null) continue;
    const item = line.match(/^\s*-\s*(["']?)([^"'#\s]+)\1\s*(?:#.*)?$/);
    if (item && !item[2].endsWith(":")) entries.push(item[2]);
    else if (/^\s*-/.test(line)) unparsed.push(line.trim());
  }
  return { entries, unparsed };
}

/** The host address an entry listens on when no variable is set; "" is every interface. */
function defaultHostAddress(entry: string): string {
  const resolved = entry.replace(/\$\{[A-Za-z0-9_]+(?::?-([^}]*))?\}/g, (_, fallback?: string) => fallback ?? "");
  // `host:hostPort:containerPort`, where host may be a bracketed IPv6 address.
  return resolved.match(/^(\[[^\]]*\]|[^:]*):[^:]*:[^:]*$/)?.[1] ?? "";
}

const LOOPBACK = new Set(["127.0.0.1", "[::1]"]);

describe("published Compose ports (#5497)", () => {
  const published = composeFiles.flatMap((file) =>
    [...composeServices(file)].map(([service, body]) => ({
      id: `${file}#${service}`,
      ...publishedPorts(body),
    })),
  );

  it("reads the ports it judges", () => {
    // Anti-vacuity: the staging stack publishes three ports and Caddy two.
    expect(published.find((s) => s.id === `${STAGING_COMPOSE}#app`)?.entries).toHaveLength(1);
    expect(published.find((s) => s.id === "docker-compose.yml#caddy")?.entries.length).toBeGreaterThan(0);
    expect(published.flatMap((s) => s.unparsed)).toEqual([]);
  });

  it("listens on loopback unless a variable says otherwise", () => {
    const everyInterface = published
      .filter((s) => !PUBLIC_BY_DESIGN.has(s.id))
      .flatMap((s) => s.entries.filter((e) => !LOOPBACK.has(defaultHostAddress(e))).map((e) => `${s.id}: ${e}`));
    expect(everyInterface).toEqual([]);
  });

  it("keeps no stale public-by-design entry", () => {
    for (const id of PUBLIC_BY_DESIGN.keys()) {
      expect(published.some((s) => s.id === id && s.entries.length > 0), id).toBe(true);
    }
  });

  it("lets an operator open the staging app with STAGING_HTTP_BIND", () => {
    const [entry] = published.find((s) => s.id === `${STAGING_COMPOSE}#app`)?.entries ?? [];
    expect(entry).toMatch(/^\$\{STAGING_HTTP_BIND:-127\.0\.0\.1\}:/);
    expect(defaultHostAddress(entry)).toBe("127.0.0.1");
    // The example an operator copies states the same default it documents.
    expect(readRepoFile(STAGING_ENV_EXAMPLE)).toMatch(/^STAGING_HTTP_BIND=127\.0\.0\.1$/m);
  });
});
