import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #5694: the pending sign-in every mailbox shares. What the bounce mailbox
 * does with it is pinned by `bounce-mailbox-sign-in.test.ts`; here, that a
 * newer sign-in is never removed by an older one ending, and that a stored
 * value the calling mailbox does not accept is no sign-in.
 */

vi.mock("server-only", () => ({}));
vi.mock("@/lib/audit", () => ({ createAuditLog: vi.fn() }));

const store = vi.hoisted(() => ({ remove: vi.fn() }));
vi.mock("@/lib/integration-credentials", () => ({
  withCredentialTransaction: async (_providers: unknown, work: (tx: unknown) => Promise<unknown>) => work({}),
  deleteIntegrationCredentialInTransaction: store.remove,
}));

const { parsePending, removeEndedSignIn } = await import("../mailbox-pending-sign-in");
const { StaleCredentialWriteError } = await import("@/lib/integration-credential-actor");

const SLOT = { provider: "bounce-mailbox", key: "oauth-pending-sign-in" } as const;
const ACTOR = { kind: "admin", memberId: "admin-1" } as const;

beforeEach(() => {
  store.remove.mockReset();
});

describe("parsePending", () => {
  const stored = JSON.stringify({
    provider: "MICROSOFT",
    clientId: "0000-app",
    tenant: null,
    clientSecret: "secret",
    state: "s1",
    codeVerifier: "v1",
    memberId: "admin-1",
    expiresAt: "2026-07-01T00:10:00.000Z",
  });

  it("is null when the calling mailbox does not accept the stored provider or fields", () => {
    expect(parsePending(stored, () => true)).toMatchObject({ provider: "MICROSOFT", state: "s1" });
    expect(parsePending(stored, (parsed) => parsed.provider === "GOOGLE")).toBeNull();
  });
});

describe("removeEndedSignIn", () => {
  it("removes only the version it read, in the caller's slot, and leaves a newer sign-in without failing", async () => {
    store.remove.mockRejectedValue(
      new StaleCredentialWriteError({ ...SLOT, expectation: { expect: "version", version: "v1" }, observedVersion: "v2" }),
    );
    await expect(removeEndedSignIn(SLOT, "v1", ACTOR, undefined)).resolves.toBeUndefined();
    expect(store.remove).toHaveBeenCalledWith(expect.objectContaining({ ...SLOT, actor: ACTOR, expect: { expect: "version", version: "v1" } }));
  });

  it("does not hide any other failure: the client secret may still be stored", async () => {
    store.remove.mockRejectedValue(new Error("database down"));
    await expect(removeEndedSignIn(SLOT, "v1", ACTOR, undefined)).rejects.toThrow("database down");
  });
});
