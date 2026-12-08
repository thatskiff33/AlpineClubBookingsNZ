import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockFindUnique,
  mockUpdate,
  mockTicketFindUnique,
  mockTicketDeleteMany,
  mockCredentialFindUnique,
  mockCredentialFindFirst,
  mockLoadEffectiveModuleFlags,
  mockNextAuth,
} = vi.hoisted(() => ({
  mockFindUnique: vi.fn(),
  mockUpdate: vi.fn(),
  mockTicketFindUnique: vi.fn(),
  mockTicketDeleteMany: vi.fn(),
  mockCredentialFindUnique: vi.fn(),
  mockCredentialFindFirst: vi.fn(),
  mockLoadEffectiveModuleFlags: vi.fn(),
  mockNextAuth: vi.fn(() => ({
    handlers: {},
    signIn: vi.fn(),
    signOut: vi.fn(),
    auth: vi.fn(),
    unstable_update: vi.fn(),
  })),
}));

const officerClaimsOverride = vi.hoisted(() => ({
  claims: null as null | Record<string, unknown>,
}));

vi.mock("@/lib/prisma", async () => {
  const { honourSelect } = await import("@/lib/__tests__/helpers/prisma-mocks");
  return {
    prisma: {
      $executeRaw: vi.fn().mockResolvedValue(1),
      member: {
        findUnique: honourSelect(mockFindUnique, "Member"),
        findFirst: vi.fn(),
        update: mockUpdate,
      },
      loginSecuritySetting: { findUnique: vi.fn().mockResolvedValue(null) },
      webAuthnSignInTicket: {
        findUnique: mockTicketFindUnique,
        deleteMany: mockTicketDeleteMany,
      },
      webAuthnChallenge: { deleteMany: vi.fn(), create: vi.fn() },
      webAuthnCredential: {
        findUnique: mockCredentialFindUnique,
        findFirst: mockCredentialFindFirst,
        updateMany: vi.fn(),
        count: vi.fn().mockResolvedValue(1),
      },
    },
  };
});

vi.mock("@/lib/runtime-config", () => ({
  getAuthSecret: vi.fn(() => "test-secret"),
  getAuthTrustHost: vi.fn(() => true),
}));

vi.mock("@/lib/login-throttle", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/login-throttle")),
  claimPasswordAttempt: vi.fn().mockResolvedValue({ allowed: true }),
  clearPasswordAttempts: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("next-auth/providers/credentials", () => ({
  default: vi.fn((config) => config),
}));

vi.mock("@/lib/password-hashing", async (importOriginal) => {
  const { passwordHashingModuleMock } = await import("@/lib/__tests__/helpers/password-hashing-mock");
  return passwordHashingModuleMock(await importOriginal(), {
    verifyPassword: vi.fn().mockResolvedValue(true),
  });
});

vi.mock("next-auth", () => {
  class CredentialsSignin extends Error {
    code = "CREDENTIALS_SIGNIN";
  }
  return { default: mockNextAuth, CredentialsSignin };
});

vi.mock("@/lib/logger", () => ({
  default: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/officer-two-factor", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/officer-two-factor");
  return {
    ...actual,
    resolveOfficerTwoFactorClaims: async (
      input: Parameters<typeof actual.resolveOfficerTwoFactorClaims>[0],
    ) => officerClaimsOverride.claims ?? actual.resolveOfficerTwoFactorClaims(input),
  };
});

vi.mock("@/lib/module-settings", () => ({
  loadEffectiveModuleFlags: mockLoadEffectiveModuleFlags,
}));

vi.mock("@/lib/google-config", () => ({
  getGoogleOAuthConfig: vi.fn().mockResolvedValue(null),
  recordGoogleVerified: vi.fn(),
}));

vi.mock("@/lib/google-oauth", () => ({
  resolveGoogleProfile: vi.fn(),
  readGoogleLinkIntent: vi.fn().mockResolvedValue(null),
  readGoogleVerifyIntent: vi.fn().mockResolvedValue(null),
  linkGoogleAccount: vi.fn(),
}));

import { issueActionToken } from "@/lib/action-tokens";
import { authConfig } from "@/lib/auth";

type Authorizer = {
  id: string;
  authorize: (credentials: Record<string, unknown>) => Promise<unknown>;
};

function passkeyProvider(): Authorizer {
  const provider = authConfig.providers.find(
    (item) => (item as { id?: string }).id === "passkey",
  ) as unknown as Authorizer;
  expect(provider?.id).toBe("passkey");
  expect((authConfig.providers[2] as { id?: string }).id).toBe("google");
  return provider;
}

function signedInMember() {
  mockFindUnique.mockResolvedValue({
    id: "member-1",
    email: "member@example.com",
    firstName: "Ada",
    lastName: "Lovelace",
    role: "USER",
    active: true,
    canLogin: true,
    deletedAt: null,
    emailVerified: true,
    passwordChangedAt: null,
    forcePasswordChange: false,
    twoFactorEnabled: false,
    twoFactorMethod: null,
    financeAccessLevel: "NONE",
    passwordHash: "hash",
    accessRoles: [{ role: "USER" }],
    webAuthnCredentials: [{ id: "passkey-1" }],
  });
}

const signingInUser = {
  id: "member-1",
  role: "USER",
  forcePasswordChange: false,
  isEmailVerified: true,
  twoFactorEnabled: false,
  twoFactorMethod: null,
};

function signIn(provider: string, user: Record<string, unknown> = signingInUser) {
  return authConfig.callbacks.jwt?.({
    token: {},
    user,
    account: { provider },
  } as never);
}

const passkeyUser = { ...signingInUser, passkeyCredentialId: "passkey-1" };

describe("passkey sign-in session (#4614)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    officerClaimsOverride.claims = null;
    mockUpdate.mockResolvedValue({ id: "member-1" });
    mockTicketDeleteMany.mockResolvedValue({ count: 1 });
    mockCredentialFindUnique.mockResolvedValue({ id: "passkey-1", memberId: "member-1" });
    mockCredentialFindFirst.mockResolvedValue({ id: "passkey-1" });
    mockLoadEffectiveModuleFlags.mockResolvedValue({ twoFactor: true });
    signedInMember();
  });

  it("records PASSKEY and both verified flags after the refresh, including a required officer", async () => {
    const signedIn = await signIn("passkey", passkeyUser);
    expect(signedIn).toEqual(
      expect.objectContaining({
        twoFactorVerified: true,
        twoFactorVerifiedByChallenge: true,
        twoFactorChallengeKind: "PASSKEY",
        signInSecondStep: "PASSKEY",
        lastAuthenticatedAt: Date.now(),
        lastFactorProvedAt: Date.now(),
      }),
    );

    officerClaimsOverride.claims = {
      officerTwoFactorRequired: true,
      twoFactorSatisfiesOfficer: true,
      officerSignInChallenge: true,
      officerTwoFactorGraceEndsAt: null,
      shouldStampGrace: false,
    };
    mockLoadEffectiveModuleFlags.mockResolvedValue({ twoFactor: false });
    const officer = await signIn("passkey", passkeyUser);
    expect(officer).toEqual(
      expect.objectContaining({
        twoFactorVerified: true,
        twoFactorVerifiedByChallenge: true,
        twoFactorChallengeKind: "PASSKEY",
        signInSecondStep: "PASSKEY",
        lastAuthenticatedAt: Date.now(),
      }),
    );
  });

  it("ends the session and does not stamp PASSKEY when that passkey is already gone", async () => {
    mockCredentialFindFirst.mockResolvedValue(null);
    const signedIn = await signIn("passkey", passkeyUser);
    expect(signedIn).toEqual(
      expect.objectContaining({
        sessionInvalidated: true,
        twoFactorVerified: false,
        twoFactorVerifiedByChallenge: false,
        hasPasskey: true,
      }),
    );
    expect(signedIn).not.toHaveProperty("signInSecondStep");
    expect(signedIn).not.toHaveProperty("lastAuthenticatedAt");
  });

  it("ends a later refresh when that passkey is gone and another remains", async () => {
    mockCredentialFindFirst.mockResolvedValue(null);
    const refreshed = await authConfig.callbacks.jwt?.({
      token: {
        id: "member-1",
        role: "USER",
        sessionIssuedAt: Date.now(),
        passkeyCredentialId: "passkey-1",
        twoFactorVerified: true,
        twoFactorVerifiedByChallenge: true,
        twoFactorChallengeKind: "PASSKEY",
        signInSecondStep: "PASSKEY",
        lastAuthenticatedAt: Date.now(),
      },
    } as never);
    expect(refreshed).toEqual(
      expect.objectContaining({
        sessionInvalidated: true,
        hasPasskey: true,
        passkeyCredentialId: "passkey-1",
      }),
    );
  });

  it("keeps the issuing passkey id off the client session", async () => {
    const token = await signIn("passkey", passkeyUser);
    const session = await authConfig.callbacks.session?.({
      session: {
        user: { name: "Ada Lovelace", email: "member@example.com" },
        expires: "2026-07-02T00:00:00.000Z",
      },
      token,
    } as never);
    expect(token).toEqual(expect.objectContaining({ passkeyCredentialId: "passkey-1" }));
    expect(session?.user).not.toHaveProperty("passkeyCredentialId");
  });

  it("does not end a password session that recorded no issuing passkey", async () => {
    mockCredentialFindFirst.mockResolvedValue(null);
    const password = await signIn("credentials");
    expect(password).toEqual(expect.objectContaining({ sessionInvalidated: false }));
    expect(password).not.toHaveProperty("passkeyCredentialId");
  });

  it("does not let a password sign-in or a client session update count as the passkey", async () => {
    const password = await signIn("credentials");
    expect(password).toEqual(
      expect.objectContaining({
        twoFactorVerified: false,
        twoFactorVerifiedByChallenge: false,
      }),
    );
    expect(password).not.toHaveProperty("signInSecondStep");
    expect(password).not.toHaveProperty("twoFactorChallengeKind");

    // A required officer's password does not start the five-minute clock.
    officerClaimsOverride.claims = {
      officerTwoFactorRequired: true,
      twoFactorSatisfiesOfficer: true,
      officerSignInChallenge: true,
      officerTwoFactorGraceEndsAt: null,
      shouldStampGrace: false,
    };
    const officerPassword = await signIn("credentials");
    expect(officerPassword).toEqual(
      expect.objectContaining({
        twoFactorVerified: false,
        twoFactorVerifiedByChallenge: false,
      }),
    );
    expect(officerPassword).not.toHaveProperty("lastAuthenticatedAt");
    expect(officerPassword).not.toHaveProperty("signInSecondStep");

    const updated = await authConfig.callbacks.jwt?.({
      token: {
        id: "member-1",
        sessionIssuedAt: Date.now(),
        twoFactorVerified: false,
        twoFactorVerifiedByChallenge: false,
      },
      trigger: "update",
      session: {
        user: {
          twoFactorVerified: true,
          twoFactorVerifiedByChallenge: true,
          signInSecondStep: "PASSKEY",
          twoFactorChallengeKind: "PASSKEY",
          lastAuthenticatedAt: Date.now(),
        },
      },
    } as never);
    expect(updated).toEqual(
      expect.objectContaining({
        twoFactorVerified: false,
        twoFactorVerifiedByChallenge: false,
      }),
    );
    expect(updated).not.toHaveProperty("signInSecondStep");
    expect(updated).not.toHaveProperty("lastAuthenticatedAt");
    expect(updated).not.toHaveProperty("twoFactorChallengeKind");
  });

  it("maps a spent ticket through the provider gates", async () => {
    const token = issueActionToken();
    mockTicketFindUnique.mockResolvedValue({
      id: "ticket-1",
      memberId: "member-1",
      credentialId: "passkey-1",
      tokenHash: token.tokenHash,
      expiresAt: new Date(Date.now() + 60_000),
    });

    await expect(passkeyProvider().authorize({ ticket: token.token })).resolves.toEqual(
      expect.objectContaining({
        id: "member-1",
        email: "member@example.com",
        name: "Ada Lovelace",
        isEmailVerified: true,
        twoFactorEnabled: false,
      }),
    );

    mockFindUnique.mockResolvedValue({
      id: "member-1",
      email: "member@example.com",
      firstName: "Ada",
      lastName: "Lovelace",
      role: "USER",
      active: true,
      canLogin: true,
      deletedAt: null,
      emailVerified: false,
      forcePasswordChange: false,
      twoFactorEnabled: false,
      twoFactorMethod: null,
      financeAccessLevel: "NONE",
      accessRoles: [{ role: "USER" }],
    });
    await expect(passkeyProvider().authorize({ ticket: token.token })).rejects.toMatchObject({
      code: "EMAIL_NOT_VERIFIED",
    });

    mockFindUnique.mockResolvedValue({
      id: "member-1",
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
      accessRoles: [{ role: "LODGE" }],
    });
    await expect(passkeyProvider().authorize({ ticket: token.token })).resolves.toBeNull();
  });
});
