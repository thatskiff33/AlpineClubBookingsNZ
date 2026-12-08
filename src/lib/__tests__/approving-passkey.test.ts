/**
 * #4614: an AI app approval stores the approving sign-in's passkey, read from
 * the real JWT cookie. Round-trips a token through `next-auth/jwt`'s `encode`
 * under the cookie name and salt Auth.js uses, so a wrong name, salt or
 * secret fails here instead of silently storing no passkey.
 */
import { encode } from "next-auth/jwt";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { cookieHeader } = vi.hoisted(() => ({ cookieHeader: { value: null as string | null } }));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(cookieHeader.value ? { cookie: cookieHeader.value } : {}),
}));

import { readApprovingPasskey } from "@/lib/mcp/approving-passkey";

// Built at run time so the fixture never reads as a stored key.
const SECRET = ["test", "secret", "for", "4614", "approving", "passkey"].join("-");
// An https site, as production runs: Auth.js prefixes the cookie.
const COOKIE = "__Secure-authjs.session-token";

async function mint(claims: Record<string, unknown>, salt = COOKIE, secret = SECRET) {
  return encode({ token: { id: "member-1", ...claims }, secret, salt, maxAge: 60 });
}

beforeEach(() => {
  vi.stubEnv("AUTH_SECRET", SECRET);
  vi.stubEnv("AUTH_URL", "https://club.example.test");
  vi.stubEnv("NEXTAUTH_URL", "https://club.example.test");
});

afterEach(() => {
  vi.unstubAllEnvs();
  cookieHeader.value = null;
});

describe("readApprovingPasskey", () => {
  it("reads the passkey credential row a passkey sign-in put on the JWT", async () => {
    cookieHeader.value = `other=1; ${COOKIE}=${await mint({ passkeyCredentialId: "cred-row" })}`;
    await expect(readApprovingPasskey()).resolves.toEqual({
      kind: "read",
      credentialId: "cred-row",
    });
  });

  it("reads no passkey from a password sign-in", async () => {
    cookieHeader.value = `${COOKIE}=${await mint({})}`;
    await expect(readApprovingPasskey()).resolves.toEqual({ kind: "read", credentialId: null });
  });

  it("is unreadable, not 'no passkey', when the cookie does not decode", async () => {
    cookieHeader.value = `${COOKIE}=${await mint({ passkeyCredentialId: "cred-row" }, "wrong-salt")}`;
    await expect(readApprovingPasskey()).resolves.toEqual({ kind: "unreadable" });

    cookieHeader.value = `${COOKIE}=${await mint({ passkeyCredentialId: "cred-row" }, COOKIE, "another-secret")}`;
    await expect(readApprovingPasskey()).resolves.toEqual({ kind: "unreadable" });
  });

  it("is unreadable when the session cookie is missing or under another name", async () => {
    await expect(readApprovingPasskey()).resolves.toEqual({ kind: "unreadable" });
    cookieHeader.value = `authjs.session-token=${await mint({ passkeyCredentialId: "cred-row" })}`;
    await expect(readApprovingPasskey()).resolves.toEqual({ kind: "unreadable" });
  });
});
