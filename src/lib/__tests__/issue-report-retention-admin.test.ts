import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  requireActiveSessionUser: vi.fn(async () => null),
  logAudit: vi.fn(),
  issueReportFindMany: vi.fn(),
  issueReportCount: vi.fn(),
  issueReportFindUnique: vi.fn(),
  issueReportUpdate: vi.fn(),
  issueReportUpdateMany: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  auth: mocks.auth,
}));

vi.mock("@/lib/session-guards", async () => ({
  requireAdmin: (await import("./helpers/require-admin-mock"))
    .evaluateRequireAdminMock,
  requireActiveSessionUser: mocks.requireActiveSessionUser,
}));

vi.mock("@/lib/audit", () => ({
  logAudit: mocks.logAudit,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    issueReport: {
      findMany: mocks.issueReportFindMany,
      count: mocks.issueReportCount,
      findUnique: mocks.issueReportFindUnique,
      update: mocks.issueReportUpdate,
      updateMany: mocks.issueReportUpdateMany,
    },
  },
}));

vi.mock("@/lib/logger", () => ({
  default: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import { redactExpiredIssueReportSensitiveData } from "@/lib/issue-report-retention";
import { GET as listIssueReports } from "@/app/api/admin/issue-reports/route";
import {
  GET as getIssueReport,
  PATCH as patchIssueReport,
} from "@/app/api/admin/issue-reports/[id]/route";

function adminSession() {
  mocks.auth.mockResolvedValue({
    user: { id: "admin-1", role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true },
  } as never);
}

function memberSession() {
  mocks.auth.mockResolvedValue({
    user: { id: "member-1", role: "MEMBER", accessRoles: [{ role: "USER" }], canLogin: true },
  } as never);
}

const DAY_MS = 24 * 60 * 60 * 1000;

function reportRecord() {
  // Dates are relative to the real clock so the unexpired screenshot stays
  // unexpired; fixed dates here previously turned into a time bomb.
  const capturedAt = new Date(Date.now() - 30 * DAY_MS);
  const expiresAt = new Date(Date.now() + 30 * DAY_MS);
  return {
    id: "issue-1",
    pageUrl: "https://tac.example/book",
    pageTitle: "Book",
    description: "Something broke on the booking form.",
    screenshotDataUrl: "data:image/png;base64,cG5n",
    screenshotCapturedAt: capturedAt,
    screenshotExpiresAt: expiresAt,
    screenshotDeletedAt: null,
    screenshotDeletedById: null,
    screenshotDeleteReason: null,
    browserInfo: "Vitest Browser",
    browserInfoExpiresAt: expiresAt,
    browserInfoDeletedAt: null,
    resolvedAt: null,
    resolvedById: null,
    resolutionNote: null,
    createdAt: capturedAt,
    updatedAt: capturedAt,
    member: {
      id: "member-1",
      firstName: "Casey",
      lastName: "Member",
      email: "casey@example.com",
    },
  };
}

describe("issue report retention and admin triage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireActiveSessionUser.mockResolvedValue(null);
  });

  it("redacts expired screenshots and browser info", async () => {
    const now = new Date("2026-06-11T00:00:00Z");
    mocks.issueReportUpdateMany
      .mockResolvedValueOnce({ count: 2 })
      .mockResolvedValueOnce({ count: 3 });

    const result = await redactExpiredIssueReportSensitiveData(now);

    expect(result).toEqual({
      screenshotsRedacted: 2,
      browserInfoRedacted: 3,
    });
    expect(mocks.issueReportUpdateMany).toHaveBeenNthCalledWith(1, {
      where: {
        screenshotDataUrl: { not: null },
        screenshotExpiresAt: { lte: now },
      },
      data: {
        screenshotDataUrl: null,
        screenshotDeletedAt: now,
        screenshotDeletedById: null,
        screenshotDeleteReason: "retention_expired",
      },
    });
    expect(mocks.issueReportUpdateMany).toHaveBeenNthCalledWith(2, {
      where: {
        browserInfo: { not: null },
        browserInfoExpiresAt: { lte: now },
      },
      data: {
        browserInfo: null,
        browserInfoDeletedAt: now,
      },
    });
  });

  it("requires admin access to view issue reports", async () => {
    memberSession();

    const response = await getIssueReport(
      new NextRequest("http://localhost/api/admin/issue-reports/issue-1"),
      { params: Promise.resolve({ id: "issue-1" }) }
    );

    expect(response.status).toBe(403);
    expect(mocks.issueReportFindUnique).not.toHaveBeenCalled();
  });

  it("lists issue reports without selecting screenshot blobs", async () => {
    adminSession();
    mocks.issueReportFindMany.mockResolvedValue([reportRecord()]);
    mocks.issueReportCount.mockResolvedValue(1);

    const response = await listIssueReports(
      new NextRequest("http://localhost/api/admin/issue-reports?status=OPEN")
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.reports[0].screenshot.retained).toBe(true);
    expect(body.reports[0].screenshot.dataUrl).toBeUndefined();
    expect(mocks.issueReportFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.not.objectContaining({
          screenshotDataUrl: true,
        }),
      })
    );
  });

  it("returns detail screenshots through the audited admin route", async () => {
    adminSession();
    mocks.issueReportFindUnique.mockResolvedValue(reportRecord());

    const response = await getIssueReport(
      new NextRequest("http://localhost/api/admin/issue-reports/issue-1"),
      { params: Promise.resolve({ id: "issue-1" }) }
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.report.screenshot.dataUrl).toBe("data:image/png;base64,cG5n");
    expect(mocks.logAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "issue_report.admin_viewed",
        memberId: "admin-1",
        targetId: "issue-1",
      })
    );
  });

  // GHSA-q9f4-243m-6f54. A row written before new reports were held to the
  // configured origin can carry another host. This is the link an officer
  // clicks, so both readers apply the same rule on the way out.
  it("shows a stored page address on the configured origin only, in the list and the detail", async () => {
    adminSession();
    const original = process.env.NEXTAUTH_URL;
    process.env.NEXTAUTH_URL = "https://club.example";
    try {
      const poisoned = {
        ...reportRecord(),
        pageUrl: "https://evil.example/admin/members?tab=1#top",
      };
      mocks.issueReportFindMany.mockResolvedValue([poisoned]);
      mocks.issueReportCount.mockResolvedValue(1);
      mocks.issueReportFindUnique.mockResolvedValue(poisoned);

      const list = await listIssueReports(
        new NextRequest("http://localhost/api/admin/issue-reports?status=OPEN", {
          headers: { "x-forwarded-host": "evil.example", host: "evil.example" },
        })
      );
      const detail = await getIssueReport(
        new NextRequest("http://localhost/api/admin/issue-reports/issue-1", {
          headers: { "x-forwarded-host": "evil.example", host: "evil.example" },
        }),
        { params: Promise.resolve({ id: "issue-1" }) }
      );
      const listBody = await list.json();
      const detailBody = await detail.json();

      expect(listBody.reports[0].pageUrl).toBe(
        "https://club.example/admin/members?tab=1#top"
      );
      expect(detailBody.report.pageUrl).toBe(
        "https://club.example/admin/members?tab=1#top"
      );
      expect(JSON.stringify(listBody)).not.toContain("evil.example");
      expect(JSON.stringify(detailBody)).not.toContain("evil.example");
    } finally {
      if (original === undefined) delete process.env.NEXTAUTH_URL;
      else process.env.NEXTAUTH_URL = original;
    }
  });

  it("falls back to the site's own address when a stored page address is not a web address, in the list and the detail", async () => {
    adminSession();
    const original = process.env.NEXTAUTH_URL;
    process.env.NEXTAUTH_URL = "https://club.example";
    try {
      const notAWebAddress = { ...reportRecord(), pageUrl: "javascript:alert(1)" };
      mocks.issueReportFindUnique.mockResolvedValue(notAWebAddress);
      mocks.issueReportFindMany.mockResolvedValue([notAWebAddress]);
      mocks.issueReportCount.mockResolvedValue(1);

      const detail = await getIssueReport(
        new NextRequest("http://localhost/api/admin/issue-reports/issue-1"),
        { params: Promise.resolve({ id: "issue-1" }) }
      );
      const list = await listIssueReports(
        new NextRequest("http://localhost/api/admin/issue-reports?status=OPEN")
      );

      expect((await detail.json()).report.pageUrl).toBe("https://club.example");
      expect((await list.json()).reports[0].pageUrl).toBe("https://club.example");
    } finally {
      if (original === undefined) delete process.env.NEXTAUTH_URL;
      else process.env.NEXTAUTH_URL = original;
    }
  });

  it("deletes screenshots without deleting report metadata", async () => {
    adminSession();
    mocks.issueReportFindUnique
      .mockResolvedValueOnce({
        id: "issue-1",
        screenshotDataUrl: "data:image/png;base64,cG5n",
        screenshotDeletedAt: null,
      })
      .mockResolvedValueOnce({
        ...reportRecord(),
        screenshotDataUrl: null,
        screenshotDeletedAt: new Date("2026-05-11T01:00:00Z"),
        screenshotDeletedById: "admin-1",
        screenshotDeleteReason: "Sensitive data visible",
      });
    mocks.issueReportUpdate.mockResolvedValue({ id: "issue-1" });

    const response = await patchIssueReport(
      new NextRequest("http://localhost/api/admin/issue-reports/issue-1", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "deleteScreenshot",
          reason: "Sensitive data visible",
        }),
      }),
      { params: Promise.resolve({ id: "issue-1" }) }
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mocks.issueReportUpdate).toHaveBeenCalledWith({
      where: { id: "issue-1" },
      data: expect.objectContaining({
        screenshotDataUrl: null,
        screenshotDeletedById: "admin-1",
        screenshotDeleteReason: "Sensitive data visible",
      }),
    });
    expect(body.report.screenshot.dataUrl).toBeNull();
    expect(mocks.logAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "issue_report.screenshot_deleted",
        memberId: "admin-1",
        targetId: "issue-1",
      })
    );
  });

  // #5500: the same rule as the report itself. PostgreSQL cannot store NUL, so
  // a decision's free text is refused as a 400 before the row is even read,
  // rather than failing on the write as a 500.
  it.each([
    ["resolution note", { action: "resolve", note: "Fixed\u0000 in the booking form." }],
    ["screenshot deletion reason", { action: "deleteScreenshot", reason: "Sensitive\u0000 data visible" }],
  ])("refuses a NUL character in the %s with a 400 that says so", async (_field, decision) => {
    adminSession();

    const response = await patchIssueReport(
      new NextRequest("http://localhost/api/admin/issue-reports/issue-1", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(decision),
      }),
      { params: Promise.resolve({ id: "issue-1" }) }
    );

    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).toContain("Text cannot contain the NUL character");
    expect(mocks.issueReportFindUnique).not.toHaveBeenCalled();
    expect(mocks.issueReportUpdate).not.toHaveBeenCalled();
    expect(mocks.logAudit).not.toHaveBeenCalled();
  });
});
