import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";

const mockRequireAdmin = vi.fn();
vi.mock("@/lib/session-guards", () => ({
  requireAdmin: (...args: unknown[]) => mockRequireAdmin(...args),
}));

const mockFindUnique = vi.fn();
const mockUpdate = vi.fn();
const mockDelete = vi.fn();
const mockExecuteRaw = vi.fn();
const mockTransaction = vi.fn(async (callback: (tx: unknown) => unknown) => callback({
  $executeRaw: mockExecuteRaw,
  choreTemplate: {
    findUnique: (...a: unknown[]) => mockFindUnique(...a),
    update: (...a: unknown[]) => mockUpdate(...a),
    delete: (...a: unknown[]) => mockDelete(...a),
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: (callback: (tx: unknown) => unknown) => mockTransaction(callback),
    choreTemplate: {
      findUnique: (...a: unknown[]) => mockFindUnique(...a),
      update: (...a: unknown[]) => mockUpdate(...a),
      delete: (...a: unknown[]) => mockDelete(...a),
    },
  },
}));

const mockCreateAuditLog = vi.fn();
vi.mock("@/lib/audit", () => ({
  createAuditLog: (...a: unknown[]) => mockCreateAuditLog(...a),
}));

const mockLogger = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock("@/lib/logger", () => ({ default: mockLogger }));

import { TRANSACTION_CONTENDED_CODE, TRANSACTION_CONTENDED_MESSAGE } from "@/lib/transaction-contended-response";
import { PUT, DELETE } from "@/app/api/admin/chores/[id]/route";

function okGuard(userId = "admin1") {
  return { ok: true as const, session: { user: { id: userId } } };
}
function forbiddenGuard() {
  return {
    ok: false as const,
    response: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
  };
}

function putReq(body: unknown) {
  return new NextRequest("http://localhost/api/admin/chores/chore1", {
    method: "PUT",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
}
function deleteReq() {
  return new NextRequest("http://localhost/api/admin/chores/chore1", { method: "DELETE" });
}
function prismaError(code: string) {
  return new Prisma.PrismaClientKnownRequestError("raw Prisma text", { code, clientVersion: "test" });
}
const params = Promise.resolve({ id: "chore1" });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("PUT /api/admin/chores/[id] (#1988 audit coverage)", () => {
  it("writes a member-actor audit row with before/after on update", async () => {
    mockRequireAdmin.mockResolvedValue(okGuard("admin1"));
    mockFindUnique.mockResolvedValue({
      id: "chore1",
      name: "Old",
      active: true,
      isEssential: false,
      lodgeId: "lodge1",
    });
    mockUpdate.mockResolvedValue({
      id: "chore1",
      name: "New",
      active: true,
      isEssential: false,
      lodgeId: "lodge1",
    });

    const res = await PUT(putReq({ name: "New" }), { params });
    expect(res.status).toBe(200);
    expect(mockCreateAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "CHORE_TEMPLATE_UPDATED",
        actorMemberId: "admin1",
        entityType: "ChoreTemplate",
        entityId: "chore1",
        category: "admin",
        metadata: expect.objectContaining({
          before: expect.objectContaining({ name: "Old" }),
          after: expect.objectContaining({ name: "New" }),
        }),
      }),
    );
    expect(mockExecuteRaw).toHaveBeenCalledTimes(1);
    expect(mockExecuteRaw.mock.invocationCallOrder[0]).toBeLessThan(mockUpdate.mock.invocationCallOrder[0]);
  });

  it("404s and does not audit when the chore is missing", async () => {
    mockRequireAdmin.mockResolvedValue(okGuard());
    mockFindUnique.mockResolvedValue(null);

    const res = await PUT(putReq({ name: "New" }), { params });
    expect(res.status).toBe(404);
    expect(mockCreateAuditLog).not.toHaveBeenCalled();
  });

  it("403s and does not audit when forbidden", async () => {
    mockRequireAdmin.mockResolvedValue(forbiddenGuard());
    const res = await PUT(putReq({ name: "New" }), { params });
    expect(res.status).toBe(403);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockCreateAuditLog).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/admin/chores/[id] (#1988 audit coverage)", () => {
  it("writes a member-actor audit row on delete", async () => {
    mockRequireAdmin.mockResolvedValue(okGuard("admin1"));
    mockFindUnique.mockResolvedValue({
      id: "chore1",
      name: "Sweep",
      lodgeId: "lodge1",
    });
    mockDelete.mockResolvedValue({ id: "chore1" });

    const res = await DELETE(new NextRequest("http://localhost/api/admin/chores/chore1"), {
      params,
    });
    expect(res.status).toBe(200);
    expect(mockCreateAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "CHORE_TEMPLATE_DELETED",
        actorMemberId: "admin1",
        entityType: "ChoreTemplate",
        entityId: "chore1",
        category: "admin",
      }),
    );
    expect(mockExecuteRaw).toHaveBeenCalledTimes(1);
    expect(mockExecuteRaw.mock.invocationCallOrder[0]).toBeLessThan(mockDelete.mock.invocationCallOrder[0]);
  });

  it("404s and does not audit when the chore is missing", async () => {
    mockRequireAdmin.mockResolvedValue(okGuard());
    mockFindUnique.mockResolvedValue(null);

    const res = await DELETE(new NextRequest("http://localhost/api/admin/chores/chore1"), {
      params,
    });
    expect(res.status).toBe(404);
    expect(mockCreateAuditLog).not.toHaveBeenCalled();
  });
});

describe("a chore write that fails says what happened (ALP-1100)", () => {
  const CHORE = { id: "chore1", name: "Sweep", active: true, isEssential: false, lodgeId: "lodge1" };
  const writes = [
    { verb: "update", write: mockUpdate, send: () => PUT(putReq({ name: "New" }), { params }) },
    { verb: "delete", write: mockDelete, send: () => DELETE(deleteReq(), { params }) },
  ];

  beforeEach(() => {
    mockRequireAdmin.mockResolvedValue(okGuard());
    mockFindUnique.mockResolvedValue(CHORE);
  });

  describe.each(writes)("$verb", ({ verb, write, send }) => {
    it("answers 404 when the chore went before the lock was taken", async () => {
      mockFindUnique.mockResolvedValueOnce(CHORE).mockResolvedValueOnce(null);

      const res = await send();
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Chore not found" });
      expect(write).not.toHaveBeenCalled();
      expect(mockCreateAuditLog).not.toHaveBeenCalled();
    });

    it("answers 404 when the database finds no row to write", async () => {
      write.mockRejectedValueOnce(prismaError("P2025"));

      const res = await send();
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Chore not found" });
      expect(mockCreateAuditLog).not.toHaveBeenCalled();
    });

    it.each(["P2028", "P2034"])("answers the shared busy 503 for a contended transaction (%s)", async (code) => {
      mockTransaction.mockRejectedValueOnce(prismaError(code));

      const res = await send();
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBeTruthy();
      expect(await res.json()).toEqual({
        error: TRANSACTION_CONTENDED_MESSAGE,
        code: TRANSACTION_CONTENDED_CODE,
      });
      expect(mockCreateAuditLog).not.toHaveBeenCalled();
    });

    it("answers a logged 500, without the raw text, for any other fault in the write", async () => {
      const fault = new Error("connect ECONNREFUSED 10.0.0.4");
      write.mockRejectedValueOnce(fault);

      const res = await send();
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: `Failed to ${verb} chore` });
      expect(mockLogger.error).toHaveBeenCalledWith({ err: fault, choreId: "chore1" }, expect.any(String));
      expect(mockCreateAuditLog).not.toHaveBeenCalled();
    });

    it("answers a logged 500 when the read before the lock fails", async () => {
      const fault = new Error("connect ECONNREFUSED 10.0.0.4");
      mockFindUnique.mockRejectedValueOnce(fault);

      const res = await send();
      expect(res.status).toBe(500);
      expect(mockLogger.error).toHaveBeenCalledWith({ err: fault, choreId: "chore1" }, expect.any(String));
      expect(write).not.toHaveBeenCalled();
    });
  });

  it("answers 409 and says to deactivate when a roster holds the chore being deleted", async () => {
    mockDelete.mockRejectedValueOnce(prismaError("P2003"));

    const res = await DELETE(deleteReq(), { params });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error:
        "This chore is on a past or current roster, so it cannot be deleted. Deactivate it instead to keep it off new rosters.",
    });
    expect(mockCreateAuditLog).not.toHaveBeenCalled();
  });
});
