import { beforeEach, describe, expect, it, vi } from "vitest";

const createAuditLog = vi.hoisted(() => vi.fn());
const mockApplyRateLimit = vi.hoisted(() => vi.fn());

const mockPrisma = vi.hoisted(() => {
  const db = {
    webAuthnCredential: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      findFirst: vi.fn(),
      updateMany: vi.fn(),
      count: vi.fn(),
    },
    webAuthnChallenge: {
      deleteMany: vi.fn(),
      create: vi.fn(),
    },
    webAuthnSignInTicket: {
      findUnique: vi.fn(),
      deleteMany: vi.fn(),
      create: vi.fn(),
    },
    member: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
    },
    $executeRaw: vi.fn().mockResolvedValue(1),
    $transaction: vi.fn(),
  };
  db.$transaction.mockImplementation(async (arg: unknown) => {
    if (typeof arg === "function") {
      return (arg as (tx: typeof db) => Promise<unknown>)(db);
    }
    return Promise.all(arg as Promise<unknown>[]);
  });
  return db;
});

vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/audit", () => ({ createAuditLog }));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: mockApplyRateLimit,
  rateLimiters: {
    passkeySignInOptions: {
      id: "passkey-sign-in-options",
      limit: 30,
      windowSeconds: 15 * 60,
      authSensitive: true,
    },
    passkeySignInVerify: {
      id: "passkey-sign-in-verify",
      limit: 30,
      windowSeconds: 15 * 60,
      authSensitive: true,
    },
  },
}));
vi.mock("@simplewebauthn/server", async () => {
  const actual = (await vi.importActual(
    "@simplewebauthn/server",
  )) as typeof import("@simplewebauthn/server");
  return {
    ...actual,
    verifyAuthenticationResponse: vi.fn(),
  };
});

import { verifyAuthenticationResponse } from "@simplewebauthn/server";

import { hashActionToken, issueActionToken } from "@/lib/action-tokens";
import { POST as optionsPost } from "@/app/api/auth/passkey/options/route";
import { POST as verifyPost } from "@/app/api/auth/passkey/verify/route";
import {
  authorizePasskeyTicket,
  claimPasskeySignInTicket,
  createPasskeySignInOptions,
  PASSKEY_SIGN_IN_FAILED,
  verifyPasskeySignIn,
} from "@/lib/passkey-sign-in";
import { TWO_FACTOR_AUDIT_ACTIONS } from "@/lib/two-factor-audit";

const MEMBER = "member-1";
const GENERIC = { ok: false as const, status: 400 as const, body: { error: PASSKEY_SIGN_IN_FAILED } };

function clientData(challenge: string) {
  return Buffer.from(
    JSON.stringify({ type: "webauthn.get", challenge, origin: "http://localhost:3000" }),
  ).toString("base64url");
}

function assertion(challenge = "challenge-1", userHandle?: string) {
  return {
    id: "cred-1",
    rawId: "cred-1",
    type: "public-key",
    response: {
      clientDataJSON: clientData(challenge),
      authenticatorData: "AA",
      signature: "AA",
      ...(userHandle === undefined ? {} : { userHandle }),
    },
  };
}

function member(overrides: Record<string, unknown> = {}) {
  return {
    id: MEMBER,
    email: "member@example.com",
    firstName: "Ada",
    lastName: "Lovelace",
    role: "USER",
    active: true,
    canLogin: true,
    deletedAt: null,
    emailVerified: true,
    forcePasswordChange: false,
    twoFactorEnabled: false,
    twoFactorMethod: null,
    financeAccessLevel: "NONE",
    accessRoles: [{ role: "USER" }],
    ...overrides,
  };
}

const storedCredential = {
  id: "row-1",
  memberId: MEMBER,
  credentialId: "cred-1",
  publicKey: Buffer.from("key"),
  counter: 1,
  transports: ["internal"],
};

function proof() {
  vi.mocked(verifyAuthenticationResponse).mockResolvedValue({
    verified: true,
    authenticationInfo: {
      newCounter: 2,
      credentialID: "cred-1",
      userVerified: true,
      credentialDeviceType: "singleDevice",
      credentialBackedUp: false,
      origin: "http://localhost:3000",
      rpID: "localhost",
    },
  } as Awaited<ReturnType<typeof verifyAuthenticationResponse>>);
}

describe("discoverable passkey sign-in (#4614)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("NEXTAUTH_URL", "http://localhost:3000");
    mockApplyRateLimit.mockResolvedValue(null);
    mockPrisma.webAuthnChallenge.deleteMany.mockResolvedValue({ count: 1 });
    mockPrisma.webAuthnChallenge.create.mockResolvedValue({ id: "challenge-row" });
    mockPrisma.webAuthnCredential.findUnique.mockResolvedValue(storedCredential);
    mockPrisma.webAuthnCredential.findFirst.mockResolvedValue({ id: storedCredential.id });
    mockPrisma.webAuthnCredential.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.webAuthnCredential.count.mockResolvedValue(1);
    mockPrisma.member.findUnique.mockResolvedValue(member());
    mockPrisma.member.update.mockResolvedValue({ id: MEMBER });
    mockPrisma.webAuthnSignInTicket.create.mockResolvedValue({ id: "ticket-row" });
    mockPrisma.webAuthnSignInTicket.deleteMany.mockResolvedValue({ count: 1 });
    createAuditLog.mockResolvedValue(undefined);
    proof();
  });

  it("builds options without reading a member or listing credentials", async () => {
    const options = await createPasskeySignInOptions();
    expect(options.userVerification).toBe("required");
    expect(options.allowCredentials).toBeUndefined();
    expect(mockPrisma.member.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.member.findFirst).not.toHaveBeenCalled();
    expect(mockPrisma.member.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.webAuthnCredential.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.webAuthnCredential.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.webAuthnChallenge.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        memberId: null,
        purpose: "authentication",
        challenge: options.challenge,
      }),
    });
    expect(mockPrisma.webAuthnChallenge.deleteMany).toHaveBeenCalledWith({
      where: { memberId: null, expiresAt: { lte: expect.any(Date) } },
    });
  });

  it("returns those options from the public route and stores nothing about a member", async () => {
    const response = await optionsPost(new Request("http://localhost/api/auth/passkey/options", { method: "POST" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { allowCredentials?: unknown; userVerification?: string };
    expect(body.userVerification).toBe("required");
    expect(body.allowCredentials).toBeUndefined();
    expect(mockPrisma.member.findUnique).not.toHaveBeenCalled();
    expect(mockApplyRateLimit).toHaveBeenCalledWith(
      expect.objectContaining({ id: "passkey-sign-in-options" }),
      expect.any(Request),
    );
  });

  it("refuses a cross-site options request before it can spend the limiter", async () => {
    const crossSite = await optionsPost(
      new Request("http://localhost/api/auth/passkey/options", {
        method: "POST",
        headers: { "sec-fetch-site": "cross-site" },
      }),
    );
    expect(crossSite.status).toBe(400);
    expect(await crossSite.json()).toEqual({ error: PASSKEY_SIGN_IN_FAILED });
    expect(mockApplyRateLimit).not.toHaveBeenCalled();
    expect(mockPrisma.webAuthnChallenge.create).not.toHaveBeenCalled();

    const foreignOrigin = await optionsPost(
      new Request("http://localhost/api/auth/passkey/options", {
        method: "POST",
        headers: { origin: "https://evil.example" },
      }),
    );
    expect(foreignOrigin.status).toBe(400);
    expect(mockApplyRateLimit).not.toHaveBeenCalled();

    const sameOrigin = await optionsPost(
      new Request("http://localhost/api/auth/passkey/options", {
        method: "POST",
        headers: { origin: "http://localhost:3000", "sec-fetch-site": "same-origin" },
      }),
    );
    expect(sameOrigin.status).toBe(200);
    expect(mockApplyRateLimit).toHaveBeenCalledTimes(1);
  });

  it("refuses a cross-site check before it can spend the limiter", async () => {
    const crossSite = await verifyPost(
      new Request("http://localhost/api/auth/passkey/verify", {
        method: "POST",
        headers: { "sec-fetch-site": "cross-site", "content-type": "text/plain" },
        body: "x",
      }),
    );
    expect(crossSite.status).toBe(400);
    expect(await crossSite.json()).toEqual({ error: PASSKEY_SIGN_IN_FAILED });
    expect(mockApplyRateLimit).not.toHaveBeenCalled();
    expect(mockPrisma.webAuthnChallenge.deleteMany).not.toHaveBeenCalled();

    const foreignOrigin = await verifyPost(
      new Request("http://localhost/api/auth/passkey/verify", {
        method: "POST",
        headers: { origin: "https://evil.example", "content-type": "text/plain" },
        body: "x",
      }),
    );
    expect(foreignOrigin.status).toBe(400);
    expect(mockApplyRateLimit).not.toHaveBeenCalled();
  });

  it("answers every pre-proof refusal with one generic body", async () => {
    const cases: Array<[string, () => Promise<void>]> = [
      ["no challenge", async () => {}],
      ["replayed challenge", async () => {
        mockPrisma.webAuthnChallenge.deleteMany.mockResolvedValue({ count: 0 });
      }],
      ["unknown credential", async () => {
        mockPrisma.webAuthnCredential.findUnique.mockResolvedValue(null);
      }],
      ["rejected signature", async () => {
        vi.mocked(verifyAuthenticationResponse).mockRejectedValue(new Error("bad signature"));
      }],
      ["unverified assertion", async () => {
        vi.mocked(verifyAuthenticationResponse).mockResolvedValue({
          verified: false,
          authenticationInfo: {
            newCounter: 2,
            credentialID: "cred-1",
            userVerified: false,
            credentialDeviceType: "singleDevice",
            credentialBackedUp: false,
            origin: "http://localhost:3000",
            rpID: "localhost",
          },
        } as Awaited<ReturnType<typeof verifyAuthenticationResponse>>);
      }],
    ];

    for (const [label, arrange] of cases) {
      vi.clearAllMocks();
      mockPrisma.webAuthnChallenge.deleteMany.mockResolvedValue({ count: 1 });
      mockPrisma.webAuthnCredential.findUnique.mockResolvedValue(storedCredential);
      proof();
      await arrange();
      const body = label === "no challenge" ? { id: "cred-1" } : assertion();
      expect(await verifyPasskeySignIn(body), label).toEqual(GENERIC);
      expect(mockPrisma.member.findUnique, label).not.toHaveBeenCalled();
      expect(mockPrisma.webAuthnSignInTicket.create, label).not.toHaveBeenCalled();
    }
  });

  it("returns that same body from the verify route for an oversized or malformed request", async () => {
    const oversized = await verifyPost(
      new Request("http://localhost/api/auth/passkey/verify", {
        method: "POST",
        headers: { "content-length": String(16 * 1024 + 1) },
        body: "x".repeat(16 * 1024 + 1),
      }),
    );
    expect(oversized.status).toBe(400);
    expect(oversized.headers.get("cache-control")).toBe("no-store");
    expect(await oversized.json()).toEqual({ error: PASSKEY_SIGN_IN_FAILED });
    expect(mockPrisma.webAuthnChallenge.deleteMany).not.toHaveBeenCalled();

    const malformed = await verifyPost(
      new Request("http://localhost/api/auth/passkey/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
    );
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: PASSKEY_SIGN_IN_FAILED });

    const missing = await verifyPost(
      new Request("http://localhost/api/auth/passkey/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
    expect(await missing.json()).toEqual({ error: PASSKEY_SIGN_IN_FAILED });
  });

  it("names an unverified email or a forced password change only after a valid proof", async () => {
    vi.mocked(verifyAuthenticationResponse).mockRejectedValue(new Error("bad signature"));
    mockPrisma.member.findUnique.mockResolvedValue(member({ emailVerified: false }));
    expect(await verifyPasskeySignIn(assertion())).toEqual(GENERIC);
    expect(mockPrisma.member.findUnique).not.toHaveBeenCalled();

    proof();
    mockPrisma.member.findUnique.mockResolvedValue(member({ emailVerified: false }));
    expect(await verifyPasskeySignIn(assertion())).toEqual({
      ok: false,
      status: 400,
      body: { code: "EMAIL_NOT_VERIFIED" },
    });
    expect(mockPrisma.webAuthnSignInTicket.create).not.toHaveBeenCalled();

    mockPrisma.member.findUnique.mockResolvedValue(member({ forcePasswordChange: true }));
    expect(await verifyPasskeySignIn(assertion())).toEqual({
      ok: false,
      status: 400,
      body: { code: "PASSWORD_CHANGE_REQUIRED" },
    });
    expect(mockPrisma.webAuthnSignInTicket.create).not.toHaveBeenCalled();
  });

  it("refuses an inactive, deleted, login-disabled or kiosk account with the generic body", async () => {
    const refused = [
      member({ active: false }),
      member({ deletedAt: new Date("2026-01-01T00:00:00.000Z") }),
      member({ canLogin: false }),
      member({
        role: "USER",
        canLogin: true,
        financeAccessLevel: "NONE",
        accessRoles: [{ role: "LODGE" }],
      }),
      member({ twoFactorLockedUntil: new Date(Date.now() + 60_000) }),
    ];
    for (const row of refused) {
      mockPrisma.member.findUnique.mockResolvedValue(row);
      mockPrisma.webAuthnSignInTicket.create.mockClear();
      expect(await verifyPasskeySignIn(assertion())).toEqual(GENERIC);
      expect(mockPrisma.webAuthnSignInTicket.create).not.toHaveBeenCalled();
    }
  });

  it("accepts a matching or absent user handle and refuses a different one without moving the counter", async () => {
    const handle = Buffer.from(MEMBER, "utf8").toString("base64url");
    const matched = await verifyPasskeySignIn(assertion("challenge-1", handle));
    expect(matched.ok).toBe(true);

    mockPrisma.webAuthnCredential.updateMany.mockClear();
    const absent = await verifyPasskeySignIn(assertion());
    expect(absent.ok).toBe(true);
    expect(mockPrisma.webAuthnCredential.updateMany).toHaveBeenCalled();

    mockPrisma.webAuthnCredential.updateMany.mockClear();
    mockPrisma.webAuthnSignInTicket.create.mockClear();
    const other = Buffer.from("someone-else", "utf8").toString("base64url");
    expect(await verifyPasskeySignIn(assertion("challenge-1", other))).toEqual(GENERIC);
    expect(mockPrisma.webAuthnCredential.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.webAuthnSignInTicket.create).not.toHaveBeenCalled();
  });

  it("stores a higher counter, including from zero, and refuses a lost or backwards counter", async () => {
    mockPrisma.webAuthnCredential.findUnique.mockResolvedValue({ ...storedCredential, counter: 0 });
    vi.mocked(verifyAuthenticationResponse).mockResolvedValue({
      verified: true,
      authenticationInfo: {
        newCounter: 1,
        credentialID: "cred-1",
        userVerified: true,
        credentialDeviceType: "singleDevice",
        credentialBackedUp: false,
        origin: "http://localhost:3000",
        rpID: "localhost",
      },
    } as Awaited<ReturnType<typeof verifyAuthenticationResponse>>);
    expect((await verifyPasskeySignIn(assertion())).ok).toBe(true);
    expect(vi.mocked(verifyAuthenticationResponse)).toHaveBeenCalledWith(
      expect.objectContaining({
        requireUserVerification: true,
        credential: expect.objectContaining({ id: "cred-1", counter: 0 }),
      }),
    );
    expect(mockPrisma.webAuthnCredential.updateMany).toHaveBeenCalledWith({
      where: { id: "row-1", counter: 0 },
      data: { counter: 1, lastUsedAt: expect.any(Date) },
    });

    proof();
    mockPrisma.webAuthnCredential.findUnique.mockResolvedValue(storedCredential);
    mockPrisma.webAuthnCredential.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.webAuthnSignInTicket.create.mockClear();
    expect(await verifyPasskeySignIn(assertion())).toEqual(GENERIC);
    expect(mockPrisma.webAuthnSignInTicket.create).not.toHaveBeenCalled();
    expect(createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: TWO_FACTOR_AUDIT_ACTIONS.passkeyCounterRegressed }),
      expect.anything(),
    );

    createAuditLog.mockClear();
    mockPrisma.webAuthnCredential.updateMany.mockClear();
    mockPrisma.webAuthnSignInTicket.create.mockClear();
    mockPrisma.webAuthnCredential.findUnique.mockResolvedValue({ ...storedCredential, counter: 4 });
    vi.mocked(verifyAuthenticationResponse).mockResolvedValue({
      verified: true,
      authenticationInfo: {
        newCounter: 1,
        credentialID: "cred-1",
        userVerified: true,
        credentialDeviceType: "singleDevice",
        credentialBackedUp: false,
        origin: "http://localhost:3000",
        rpID: "localhost",
      },
    } as Awaited<ReturnType<typeof verifyAuthenticationResponse>>);
    expect(await verifyPasskeySignIn(assertion())).toEqual(GENERIC);
    expect(mockPrisma.webAuthnCredential.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.webAuthnSignInTicket.create).not.toHaveBeenCalled();
    expect(createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: TWO_FACTOR_AUDIT_ACTIONS.passkeyCounterRegressed,
        metadata: expect.objectContaining({ storedCounter: 4, reportedCounter: 1 }),
      }),
      expect.anything(),
    );

    createAuditLog.mockClear();
    vi.mocked(verifyAuthenticationResponse).mockRejectedValue(
      new Error("Response counter value 1 was lower than expected 4"),
    );
    expect(await verifyPasskeySignIn(assertion())).toEqual(GENERIC);
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  it("issues no ticket when that passkey has already been removed", async () => {
    mockPrisma.webAuthnCredential.findFirst.mockResolvedValueOnce(null);
    expect(await verifyPasskeySignIn(assertion())).toEqual(GENERIC);
    expect(mockPrisma.webAuthnSignInTicket.create).not.toHaveBeenCalled();
    expect(mockPrisma.webAuthnCredential.findFirst).toHaveBeenCalledWith({
      where: { id: "row-1", memberId: MEMBER },
      select: { id: true },
    });
  });

  it("issues a one-minute hashed ticket and lets the second present of it fail", async () => {
    const issued = await verifyPasskeySignIn(assertion());
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    const created = mockPrisma.webAuthnSignInTicket.create.mock.calls[0]?.[0] as {
      data: { tokenHash: string; memberId: string; credentialId: string; expiresAt: Date };
    };
    expect(created.data.memberId).toBe(MEMBER);
    expect(created.data.credentialId).toBe("row-1");
    expect(created.data.tokenHash).toBe(hashActionToken(issued.ticket));
    expect(created.data.tokenHash).not.toBe(issued.ticket);
    expect(created.data.expiresAt).toEqual(new Date(Date.now() + 60_000));
    expect(mockPrisma.webAuthnSignInTicket.deleteMany).toHaveBeenCalledWith({
      where: { expiresAt: { lte: expect.any(Date) } },
    });

    const verifyResponse = await verifyPost(
      new Request("http://localhost/api/auth/passkey/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ response: assertion() }),
      }),
    );
    expect(verifyResponse.headers.get("cache-control")).toBe("no-store");
    expect(await verifyResponse.json()).toEqual({ ticket: expect.stringMatching(/^[a-f0-9]{64}$/) });

    const token = issueActionToken();
    mockPrisma.webAuthnSignInTicket.findUnique.mockResolvedValue({
      id: "ticket-1",
      memberId: MEMBER,
      credentialId: "row-1",
      tokenHash: token.tokenHash,
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await claimPasskeySignInTicket(token.token)).toEqual({
      memberId: MEMBER,
      credentialId: "row-1",
    });
    mockPrisma.webAuthnSignInTicket.deleteMany.mockResolvedValue({ count: 0 });
    expect(await claimPasskeySignInTicket(token.token)).toBeNull();
    expect(await claimPasskeySignInTicket("not-a-ticket")).toBeNull();
    expect(mockPrisma.webAuthnSignInTicket.findUnique).toHaveBeenCalledTimes(2);
  });

  it("applies the account gates when the ticket is spent", async () => {
    const token = issueActionToken();
    mockPrisma.webAuthnSignInTicket.findUnique.mockResolvedValue({
      id: "ticket-1",
      memberId: MEMBER,
      credentialId: "row-1",
      tokenHash: token.tokenHash,
      expiresAt: new Date(Date.now() + 60_000),
    });
    mockPrisma.webAuthnSignInTicket.deleteMany.mockResolvedValue({ count: 1 });

    mockPrisma.webAuthnCredential.findFirst.mockResolvedValueOnce(null);
    expect(await authorizePasskeyTicket(token.token)).toEqual({ ok: false, reason: "rejected" });
    expect(mockPrisma.member.update).not.toHaveBeenCalled();

    const signedIn = await authorizePasskeyTicket(token.token);
    expect(signedIn).toEqual({
      ok: true,
      user: {
        id: MEMBER,
        email: "member@example.com",
        name: "Ada Lovelace",
        role: "USER",
        forcePasswordChange: false,
        isEmailVerified: true,
        twoFactorEnabled: false,
        twoFactorMethod: null,
        passkeyCredentialId: "row-1",
      },
    });

    mockPrisma.member.findUnique.mockResolvedValue(member({ emailVerified: false }));
    expect(await authorizePasskeyTicket(token.token)).toEqual({
      ok: false,
      reason: "EMAIL_NOT_VERIFIED",
    });
    mockPrisma.member.findUnique.mockResolvedValue(member({ forcePasswordChange: true }));
    expect(await authorizePasskeyTicket(token.token)).toEqual({
      ok: false,
      reason: "PASSWORD_CHANGE_REQUIRED",
    });
    for (const row of [
      member({ active: false }),
      member({ canLogin: false }),
      member({ deletedAt: new Date("2026-01-01T00:00:00.000Z") }),
      member({ accessRoles: [{ role: "LODGE" }] }),
      null,
    ]) {
      mockPrisma.member.findUnique.mockResolvedValue(row);
      expect(await authorizePasskeyTicket(token.token)).toEqual({ ok: false, reason: "rejected" });
    }

    mockPrisma.member.update.mockRejectedValueOnce({ code: "P2025" });
    mockPrisma.member.findUnique.mockResolvedValue(member());
    expect(await authorizePasskeyTicket(token.token)).toEqual({ ok: false, reason: "rejected" });

    mockPrisma.webAuthnSignInTicket.findUnique.mockResolvedValue({
      id: "ticket-1",
      memberId: MEMBER,
      tokenHash: token.tokenHash,
      expiresAt: new Date(Date.now() - 1000),
    });
    expect(await authorizePasskeyTicket(token.token)).toEqual({ ok: false, reason: "rejected" });
    expect(await authorizePasskeyTicket(42)).toEqual({ ok: false, reason: "rejected" });
  });

  it("keeps options and verify on separate 30-per-15-minute limiters, not the password throttle", async () => {
    const actual = (await vi.importActual(
      "@/lib/rate-limit",
    )) as typeof import("@/lib/rate-limit");
    expect(actual.rateLimiters.passkeySignInOptions).toEqual({
      id: "passkey-sign-in-options",
      limit: 30,
      windowSeconds: 15 * 60,
      authSensitive: true,
    });
    expect(actual.rateLimiters.passkeySignInVerify).toEqual({
      id: "passkey-sign-in-verify",
      limit: 30,
      windowSeconds: 15 * 60,
      authSensitive: true,
    });
    expect(actual.rateLimiters.passkeySignInOptions.id).not.toBe(actual.rateLimiters.login.id);
    expect(actual.rateLimiters.passkeySignInVerify.id).not.toBe(
      actual.rateLimiters.passkeySignInOptions.id,
    );
  });
});
