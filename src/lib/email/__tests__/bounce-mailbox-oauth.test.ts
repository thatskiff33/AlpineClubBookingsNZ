import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * #5518 (INV-INT-052): the OAuth calls for a Google or Microsoft bounce
 * mailbox, with the provider stubbed. What the sign-in address asks for, what
 * a code exchange keeps, and how a refresh that fails is read.
 */

vi.mock("server-only", () => ({}));

const {
  bounceMailboxAuthorizationUrl,
  BounceMailboxRefreshFailure,
  BounceMailboxSignInFailure,
  exchangeBounceMailboxCode,
  refreshBounceMailboxAccessToken,
  revokeGoogleGrant,
} = await import("../bounce-mailbox-oauth");
const { createPkcePair, signedInAddress } = await import("../mailbox-oauth");
const shared = await import("../bounce-mailbox-oauth-shared");
const { BOUNCE_MAILBOX_GOOGLE_ACCESS, BOUNCE_MAILBOX_SIGN_IN_ERRORS, UNSAVED_GOOGLE_ACCESS, leavesGoogleAccess } = shared;

const GOOGLE_APP = { provider: "GOOGLE", clientId: "123.apps.googleusercontent.com", tenant: null, clientSecret: "secret" } as const;
const MICROSOFT_APP = { provider: "MICROSOFT", clientId: "0000-app", tenant: "club.onmicrosoft.com", clientSecret: "secret" } as const;
const REDIRECT = "https://bookings.example.org/api/admin/email-bounce-mailbox/sign-in/callback";

/** An unsigned JWT carrying `claims`, as the token endpoint's id token is read. */
function idToken(claims: Record<string, unknown>): string {
  return `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
}

function provider(status: number, body: unknown) {
  return vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => new Response(JSON.stringify(body), { status }));
}

describe("bounceMailboxAuthorizationUrl", () => {
  it("asks Google for IMAP access, lasting access and the account's address, with PKCE", () => {
    const url = new URL(bounceMailboxAuthorizationUrl(GOOGLE_APP, { redirectUri: REDIRECT, state: "s1", codeChallenge: "c1" }));
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: GOOGLE_APP.clientId,
      response_type: "code",
      redirect_uri: REDIRECT,
      scope: "https://mail.google.com/ openid email",
      state: "s1",
      code_challenge: "c1",
      code_challenge_method: "S256",
      access_type: "offline",
      prompt: "consent",
    });
  });

  it("signs in to Microsoft through the club's directory, asking for IMAP and offline access", () => {
    const url = new URL(bounceMailboxAuthorizationUrl(MICROSOFT_APP, { redirectUri: REDIRECT, state: "s1", codeChallenge: "c1" }));
    expect(url.origin + url.pathname).toBe("https://login.microsoftonline.com/club.onmicrosoft.com/oauth2/v2.0/authorize");
    expect(url.searchParams.get("scope")).toBe("https://outlook.office.com/IMAP.AccessAsUser.All offline_access openid email profile");
    expect(url.searchParams.get("access_type")).toBeNull();
  });

  it("uses the common directory when the club names none", () => {
    const url = bounceMailboxAuthorizationUrl({ ...MICROSOFT_APP, tenant: null }, { redirectUri: REDIRECT, state: "s", codeChallenge: "c" });
    expect(url.startsWith("https://login.microsoftonline.com/common/oauth2/v2.0/authorize?")).toBe(true);
  });
});

describe("createPkcePair", () => {
  it("makes an S256 challenge of a fresh verifier", () => {
    const { verifier, challenge } = createPkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expect(createPkcePair().verifier).not.toBe(verifier);
  });
});

describe("signedInAddress", () => {
  it("takes Google's address only when Google says it is verified", () => {
    expect(signedInAddress("GOOGLE", idToken({ email: "Bounces@Club.Example.org", email_verified: true }))).toBe("bounces@club.example.org");
    expect(signedInAddress("GOOGLE", idToken({ email: "bounces@club.example.org", email_verified: false }))).toBeNull();
  });

  it("falls back to a Microsoft work account's sign-in name when it carries no email claim", () => {
    expect(signedInAddress("MICROSOFT", idToken({ preferred_username: "bounces@club.example.org" }))).toBe("bounces@club.example.org");
    expect(signedInAddress("MICROSOFT", idToken({ preferred_username: "not an address" }))).toBeNull();
  });

  it("is null for anything that is not a token", () => {
    expect(signedInAddress("GOOGLE", "garbage")).toBeNull();
    expect(signedInAddress("GOOGLE", undefined)).toBeNull();
  });
});

describe("exchangeBounceMailboxCode", () => {
  const params = { code: "code-1", codeVerifier: "verifier-1", redirectUri: REDIRECT };

  it("sends the code, the PKCE verifier and the app's secret, and keeps the refresh token and account", async () => {
    const fetchImpl = provider(200, {
      access_token: "access",
      refresh_token: "refresh-1",
      id_token: idToken({ email: "bounces@club.example.org", email_verified: true }),
    });
    await expect(exchangeBounceMailboxCode(GOOGLE_APP, params, fetchImpl)).resolves.toEqual({
      refreshToken: "refresh-1",
      address: "bounces@club.example.org",
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://oauth2.googleapis.com/token");
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
      grant_type: "authorization_code",
      code: "code-1",
      code_verifier: "verifier-1",
      redirect_uri: REDIRECT,
      client_id: GOOGLE_APP.clientId,
      client_secret: "secret",
    });
  });

  it.each([
    ["a refused code", provider(400, { error: "invalid_grant" }), "token-refused"],
    ["no refresh token", provider(200, { access_token: "a", id_token: idToken({ email: "a@example.org", email_verified: true }) }), "no-refresh-token"],
    ["no address", provider(200, { access_token: "a", refresh_token: "r" }), "no-address-google"],
    ["a provider that cannot be reached", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))), "unreachable"],
  ])("fails with a fixed reason for %s", async (_label, fetchImpl, reason) => {
    await expect(exchangeBounceMailboxCode(GOOGLE_APP, params, fetchImpl)).rejects.toEqual(new BounceMailboxSignInFailure(reason as never));
  });
});

describe("what a sign-in that was not saved tells the administrator (ALP-1172)", () => {
  it("fails a Microsoft sign-in with no address without a word of Google", async () => {
    const fetchImpl = provider(200, { access_token: "a", refresh_token: "r" });
    await expect(
      exchangeBounceMailboxCode(MICROSOFT_APP, { code: "code-1", codeVerifier: "verifier-1", redirectUri: REDIRECT }, fetchImpl),
    ).rejects.toEqual(new BounceMailboxSignInFailure("no-address"));
  });

  it("says how to remove the access Google gave, and when not to, for the two endings that leave it", () => {
    const codes = Object.keys(BOUNCE_MAILBOX_SIGN_IN_ERRORS) as (keyof typeof BOUNCE_MAILBOX_SIGN_IN_ERRORS)[];
    expect(codes.filter(leavesGoogleAccess)).toEqual(["no-address-google", "changed-google"]);
    expect(UNSAVED_GOOGLE_ACCESS).toBe(
      "Google still allows the access you just gave. If you will not sign in with that Google account again, no other site uses that access and this card does not show that mailbox, remove your club's app from the account at myaccount.google.com/permissions.",
    );
  });

  it("does not say to reload the page beside that instruction, which a reload takes away", () => {
    expect(BOUNCE_MAILBOX_SIGN_IN_ERRORS["changed-google"]).toBe("Someone else changed the bounce mailbox at the same time. Try again.");
    expect(BOUNCE_MAILBOX_SIGN_IN_ERRORS["no-address-google"]).not.toMatch(/reload/i);
    expect(BOUNCE_MAILBOX_SIGN_IN_ERRORS.changed).toBe("Someone else changed the bounce mailbox at the same time. Reload the page and try again.");
  });

  it("asks for the app to be removed only if it is still listed, when Google did not confirm", () => {
    expect(BOUNCE_MAILBOX_GOOGLE_ACCESS["not-confirmed"]).toContain("myaccount.google.com/permissions and remove your club's app if it is listed.");
    // Removing it ends every site's and sign-in's access under that account and project, a working one included.
    expect(BOUNCE_MAILBOX_GOOGLE_ACCESS["not-confirmed"]).toContain(
      "Leave it if another site uses that access, or if this card shows a Google sign-in with that account.",
    );
  });

  it("asks for removal after Google was not asked only if the card does not show that account signed in, and says where it is named", () => {
    expect(BOUNCE_MAILBOX_GOOGLE_ACCESS["not-live-site"]).toMatch(
      /If no other site uses that access and this card does not show a Google sign-in with that account, remove .*The audit log names the account\.$/,
    );
  });
});

/**
 * On a copy of the site, the access to remove may be the live site's own, so
 * following such a sentence there would stop live bounce reading. Read from
 * every export, so a new message is held to it without being listed here.
 */
describe("every message that says to remove an app's access (ALP-1172)", () => {
  const strings = (value: unknown): string[] =>
    typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
  const messages = [...new Set(Object.values(shared).flatMap(strings))].filter((text) => /google\.com\/permissions|\bremove\b/i.test(text));

  it("finds them all", () => {
    expect(messages).toEqual(
      expect.arrayContaining([
        UNSAVED_GOOGLE_ACCESS,
        BOUNCE_MAILBOX_SIGN_IN_ERRORS["no-refresh-token"],
        BOUNCE_MAILBOX_GOOGLE_ACCESS["not-confirmed"],
        BOUNCE_MAILBOX_GOOGLE_ACCESS["not-live-site"],
        BOUNCE_MAILBOX_GOOGLE_ACCESS["kept-same-account"],
      ]),
    );
  });

  it.each(messages)("makes an exception for access another site uses: %s", (text) => {
    expect(text).toMatch(/\b(?:no other|another) site uses that access\b/);
  });

  it("has no such message outside that module, where the check above would miss it", () => {
    const card = "src/app/(admin)/admin/system/email-deliverability/_components";
    const files = readdirSync(card).filter((name) => name.startsWith("bounce-mailbox-") && name.endsWith(".tsx"));
    expect(files).toContain("bounce-mailbox-sign-in-fields.tsx");
    for (const name of files) expect(readFileSync(join(card, name), "utf8"), name).not.toMatch(/myaccount\.google\.com|\bremove (?:your club's|this|the old) app\b/i);
  });
});

describe("refreshBounceMailboxAccessToken", () => {
  const stored = { ...MICROSOFT_APP, refreshToken: "refresh-1" };

  it("returns the access token and the refresh token Microsoft replaced", async () => {
    const fetchImpl = provider(200, { access_token: "access-1", refresh_token: "refresh-2" });
    await expect(refreshBounceMailboxAccessToken(stored, fetchImpl)).resolves.toEqual({ accessToken: "access-1", rotatedRefreshToken: "refresh-2" });
    expect(fetchImpl.mock.calls[0]![0]).toBe("https://login.microsoftonline.com/club.onmicrosoft.com/oauth2/v2.0/token");
  });

  it("reports no replacement when Google keeps the refresh token it gave", async () => {
    const fetchImpl = provider(200, { access_token: "access-1" });
    await expect(refreshBounceMailboxAccessToken({ ...GOOGLE_APP, refreshToken: "refresh-1" }, fetchImpl)).resolves.toEqual({
      accessToken: "access-1",
      rotatedRefreshToken: null,
    });
  });

  it.each([
    ["expired or revoked access", provider(400, { error: "invalid_grant" }), "revoked"],
    ["a client secret that no longer works", provider(401, { error: "invalid_client" }), "revoked"],
    ["a provider error", provider(503, "down"), "unreachable"],
    ["no connection", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))), "unreachable"],
    ["an answer with no access token", provider(200, {}), "unreachable"],
  ])("reads %s as %s", async (_label, fetchImpl, kind) => {
    await expect(refreshBounceMailboxAccessToken(stored, fetchImpl)).rejects.toEqual(new BounceMailboxRefreshFailure(kind as never));
  });
});

describe("revokeGoogleGrant (ALP-1172)", () => {
  // A refresh token's shape, built from parts so no scanner takes it for one.
  const TOKEN = ["1", "/", "/0fake", "+refresh&token"].join("");

  it("posts the token in the body to Google's revocation endpoint, and never in the address", async () => {
    const fetchImpl = provider(200, {});
    await expect(revokeGoogleGrant(TOKEN, fetchImpl)).resolves.toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://oauth2.googleapis.com/revoke");
    expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({ token: TOKEN });
  });

  it.each([
    ["a refusal", provider(400, { error: "invalid_token" })],
    ["a provider error", provider(503, "down")],
    ["a success that is not the documented 200", provider(202, {})],
    ["no connection", vi.fn(async () => Promise.reject(new TypeError("fetch failed")))],
  ])("does not call %s confirmed, and does not throw", async (_label, fetchImpl) => {
    await expect(revokeGoogleGrant(TOKEN, fetchImpl)).resolves.toBe(false);
  });

  it("gives up on a slow answer within a few seconds", async () => {
    const limits: number[] = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      limits.push(ms);
      return AbortSignal.abort(new DOMException("timed out", "TimeoutError"));
    });
    // A provider that never answers: only the signal ends the wait.
    const silent = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          if (init.signal?.aborted) reject(init.signal.reason);
        }),
    );
    try {
      await expect(revokeGoogleGrant(TOKEN, silent)).resolves.toBe(false);
    } finally {
      timeout.mockRestore();
    }
    expect(limits).toEqual([5_000]);
  });
});
