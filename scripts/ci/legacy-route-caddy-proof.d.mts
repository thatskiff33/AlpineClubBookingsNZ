// Types for legacy-route-caddy-proof.mjs (#5611).
export declare const SNIPPET_PATH: string;
export declare const COMPOSE_PATH: string;
export declare const PORTS: Readonly<{ auth: number; dashboard: number; edge: number }>;

export declare function caddyImageFromCompose(composeText: string): string;

export declare function proofConfig(
  snippet: string,
  ports?: Readonly<{ auth: number; dashboard: number; edge: number }>,
  snippetMount?: string,
): { snippet: string; caddyfile: string };

export type CookieCase = { label: string; cookie: string | null; dashboard: string };
export declare const COOKIE_CASES: readonly CookieCase[];
export declare const BLOCKED_SET_COOKIES: readonly string[];
export declare const OWN_SET_COOKIES: readonly string[];
export declare const BLOCKED_RESPONSE_HEADER: Readonly<{ name: string; value: string }>;

export declare function cookieCaseProblems(
  testCase: CookieCase,
  observed: { status: number | undefined; authCookie: string | null | undefined; dashboardCookie: string | null | undefined },
): string[];

export declare function responseProblems(response: {
  setCookies: string[];
  headers: Record<string, unknown>;
}): string[];
