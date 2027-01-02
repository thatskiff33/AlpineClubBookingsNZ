import { beforeEach, describe, expect, it, vi } from "vitest";

/** The GST number's route (#5291): finance view reads, finance edit changes, through the real permission check. */
const mocks = vi.hoisted(() => ({ auth: vi.fn(), read: vi.fn(), save: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/session-guards", async () => {
  const { hasAdminAreaAccess } = await import("@/lib/admin-permissions");
  return {
    requireAdmin: async ({ permission }: { permission: { area: "finance"; level: "view" | "edit" } }) => {
      const session = await mocks.auth();
      return hasAdminAreaAccess(session.user, permission)
        ? { ok: true, session }
        : { ok: false, response: Response.json({ error: "Forbidden" }, { status: 403 }) };
    },
  };
});
vi.mock("@/lib/club-gst-number-settings", () => ({
  CLUB_GST_NUMBER_UNCHANGED_MESSAGE: "nothing to save",
  readClubGstNumber: mocks.read,
  saveClubGstNumber: mocks.save,
}));
vi.mock("@/lib/logger", () => ({ default: { warn: vi.fn() } }));

import { CLUB_GST_NUMBER_RULE } from "@/lib/club-gst-number";
import { GET, PUT } from "../route";

const signInAs = (role: string) => mocks.auth.mockResolvedValue({ user: { id: "officer-1", accessRoles: [role], canLogin: true } });
const put = (body: unknown) => PUT(new Request("http://localhost/api/admin/club-gst-number", { method: "PUT", body: JSON.stringify(body) }));

describe("/api/admin/club-gst-number", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.read.mockResolvedValue("12-345-678");
    mocks.save.mockResolvedValue({ changed: true });
  });

  it("shows the number to finance view, and refuses a change from it", async () => {
    signInAs("ADMIN_READONLY");
    expect(await (await GET()).json()).toEqual({ gstNumber: "12-345-678" });
    expect((await put({ gstNumber: "1" })).status).toBe(403);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("refuses an admin with no finance access both", async () => {
    signInAs("ADMIN_CONTENT");
    expect((await GET()).status).toBe(403);
    expect((await put({ gstNumber: "1" })).status).toBe(403);
  });

  it("saves for a treasurer, who is not a Full Admin, trimmed and with the acting officer", async () => {
    signInAs("FINANCE_ADMIN");
    const response = await put({ gstNumber: " 12-345-678 " });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ gstNumber: "12-345-678" });
    expect(mocks.save).toHaveBeenCalledWith({}, expect.objectContaining({ gstNumber: "12-345-678", actingMemberId: "officer-1" }));
    await put({ gstNumber: "" });
    expect(mocks.save).toHaveBeenLastCalledWith({}, expect.objectContaining({ gstNumber: null }));
  });

  it("names the rule for a number it refuses, and refuses other fields, an unchanged number and contention", async () => {
    signInAs("FINANCE_ADMIN");
    const refused = await put({ gstNumber: "pending" });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: CLUB_GST_NUMBER_RULE });
    expect((await put({ gstNumber: "1", gstRegistered: true })).status).toBe(400);
    expect((await put({})).status).toBe(400);
    expect(mocks.save).not.toHaveBeenCalled();
    mocks.save.mockResolvedValueOnce({ changed: false });
    expect((await put({ gstNumber: "1" })).status).toBe(400);
    mocks.save.mockRejectedValueOnce({ code: "P2034" });
    expect((await put({ gstNumber: "1" })).status).toBe(503);
    mocks.save.mockRejectedValueOnce(new Error("database is down"));
    await expect(put({ gstNumber: "1" })).rejects.toThrow("database is down");
  });
});
