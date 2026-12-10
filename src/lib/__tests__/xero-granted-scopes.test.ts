/**
 * #4997: reading which scopes the club's Xero connection was granted, from
 * the access token's `scope` claim. A connection made before the app asked
 * for a scope keeps its old grant until it is reconnected, and the setup
 * screen and the Stripe poster's switch read this to say so.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const loadXeroTokens = vi.hoisted(() => vi.fn());
vi.mock("@/lib/xero-token-store", () => ({ loadXeroTokens }));

import { missingXeroAccountingScopes, readXeroScopeGrant, xeroAccessTokenScopes } from "@/lib/xero-granted-scopes";
import { XERO_REQUIRED_ACCOUNTING_OAUTH_SCOPES } from "@/lib/xero-config";

// Built here, not pasted: a JWT-shaped string with the claim under test, unsigned.
const token = (claims: Record<string, unknown>) =>
  ["header", Buffer.from(JSON.stringify(claims)).toString("base64url"), "signature"].join(".");
const stored = (accessToken: string) => ({ accessToken, refreshToken: "r", expiresAt: new Date("2026-07-01T00:30:00.000Z"), refreshInProgressUntil: null });
const REQUIRED = ["accounting.invoices", "accounting.banktransactions"];

beforeEach(() => loadXeroTokens.mockReset());

describe("xeroAccessTokenScopes", () => {
  it("reads Xero's list, and the space-separated OAuth form", () => {
    expect([...xeroAccessTokenScopes(token({ scope: ["openid", "accounting.invoices"] }))!]).toEqual(["openid", "accounting.invoices"]);
    expect([...xeroAccessTokenScopes(token({ scope: "openid accounting.invoices" }))!]).toEqual(["openid", "accounting.invoices"]);
  });

  it.each([
    ["an opaque token", "opaque-token"],
    ["a payload that is not JSON", "a.bm90LWpzb24.c"],
    ["no scope claim", token({ sub: "x" })],
    ["a scope claim that is not text", token({ scope: [1, 2] })],
  ])("claims nothing for %s", (_label, value) => {
    expect(xeroAccessTokenScopes(value)).toBeNull();
  });
});

describe("readXeroScopeGrant", () => {
  it("is granted when every required scope is in the grant", async () => {
    loadXeroTokens.mockResolvedValue(stored(token({ scope: ["openid", ...REQUIRED] })));
    expect(await readXeroScopeGrant(REQUIRED)).toEqual({ state: "granted" });
  });

  it("names the scopes a connection made before them lacks", async () => {
    loadXeroTokens.mockResolvedValue(stored(token({ scope: ["openid", "accounting.invoices"] })));
    expect(await readXeroScopeGrant(REQUIRED)).toEqual({ state: "missing", missing: ["accounting.banktransactions"] });
  });

  it("is never granted on a grant it cannot read, or with no connection", async () => {
    loadXeroTokens.mockResolvedValue(stored("opaque-token"));
    expect(await readXeroScopeGrant(REQUIRED)).toEqual({ state: "unknown" });
    loadXeroTokens.mockRejectedValue(new Error("tokens no longer decrypt"));
    expect(await readXeroScopeGrant(REQUIRED)).toEqual({ state: "unknown" });
    loadXeroTokens.mockResolvedValue(null);
    expect(await readXeroScopeGrant(REQUIRED)).toEqual({ state: "not-connected" });
  });
});

describe("missingXeroAccountingScopes", () => {
  it("names the bank-transactions scope for a connection granted everything else the app asks for", async () => {
    const before = XERO_REQUIRED_ACCOUNTING_OAUTH_SCOPES.filter((scope) => scope !== "accounting.banktransactions");
    loadXeroTokens.mockResolvedValue(stored(token({ scope: ["openid", "offline_access", ...before] })));
    expect(await missingXeroAccountingScopes()).toEqual(["accounting.banktransactions"]);
  });

  it("names nothing when the grant cannot be read", async () => {
    loadXeroTokens.mockResolvedValue(stored("opaque-token"));
    expect(await missingXeroAccountingScopes()).toEqual([]);
  });
});
