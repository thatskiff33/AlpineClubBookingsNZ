import { describe, expect, it, vi } from "vitest";

/**
 * #5694: what the shared mailbox sign-in adds to the bounce mailbox's own
 * suites, which pin everything else it does (`bounce-mailbox-oauth.test.ts`,
 * `bounce-mailbox-sign-in.test.ts`): the caller's scopes are what is asked
 * for, and how long an access token lasts is reported truthfully.
 */

vi.mock("server-only", () => ({}));

const { mailboxAuthorizationUrl, refreshMailboxAccessToken } = await import("../mailbox-oauth");

const APP = { provider: "MICROSOFT", clientId: "0000-app", tenant: null } as const;
const STORED = { ...APP, clientSecret: "secret", refreshToken: "refresh-1" };
const SCOPES = ["https://mail.example.org/some.permission", "offline_access"];

function provider(body: unknown) {
  return vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => new Response(JSON.stringify(body), { status: 200 }));
}

describe("the scopes", () => {
  it("are the caller's, both on the sign-in page and on Microsoft's refresh", async () => {
    const url = new URL(mailboxAuthorizationUrl(APP, { scopes: SCOPES, redirectUri: "https://club.example.org/cb", state: "s", codeChallenge: "c" }));
    expect(url.searchParams.get("scope")).toBe(SCOPES.join(" "));

    const fetchImpl = provider({ access_token: "access-1" });
    await refreshMailboxAccessToken(STORED, SCOPES, fetchImpl);
    expect(new URLSearchParams(String(fetchImpl.mock.calls[0]![1].body)).get("scope")).toBe(SCOPES.join(" "));
  });

  it("are not sent on Google's refresh", async () => {
    const fetchImpl = provider({ access_token: "access-1" });
    await refreshMailboxAccessToken({ ...STORED, provider: "GOOGLE" }, SCOPES, fetchImpl);
    expect(new URLSearchParams(String(fetchImpl.mock.calls[0]![1].body)).has("scope")).toBe(false);
  });
});

describe("how long an access token lasts", () => {
  it("is the provider's expires_in", async () => {
    await expect(refreshMailboxAccessToken(STORED, SCOPES, provider({ access_token: "access-1", expires_in: 3599 }))).resolves.toMatchObject({
      ok: true,
      expiresInSeconds: 3599,
    });
  });

  it.each([["missing", undefined], ["text", "3599"], ["zero", 0], ["negative", -1]])(
    "is unknown, not endless, when expires_in is %s",
    async (_label, expiresIn) => {
      await expect(
        refreshMailboxAccessToken(STORED, SCOPES, provider({ access_token: "access-1", expires_in: expiresIn })),
      ).resolves.toMatchObject({ ok: true, accessToken: "access-1", expiresInSeconds: null });
    },
  );
});
