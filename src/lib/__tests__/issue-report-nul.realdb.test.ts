/**
 * #5500: PostgreSQL refuses a NUL character in an issue report's page title or
 * description, so `POST /api/issue-reports` refuses it first, as a 400.
 *
 * The first case writes the row directly and proves the refusal the route's
 * schema guards against is real (it was found by reading the code). The second
 * drives the route against the same database: a 400, and no row written.
 *
 * Ordinary Vitest runs skip the whole file. CI's real-PostgreSQL job runs it
 * against the guarded loopback race database; it owns and cleans its own
 * `race-5500-` fixtures.
 */
import type { PrismaClient } from "@prisma/client";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { raceSession } from "@/lib/__tests__/support/race-session-double";
import { assertSafeRaceDbUrl } from "./support/race-db-url";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const MEMBER_ID = "race-5500-member";
const VALID_REPORT = {
  pageUrl: "http://localhost:3000/book",
  pageTitle: "Book | Example Club",
  description: "The review step shows the wrong guest ages after editing.",
};

let db: PrismaClient;
let POST: typeof import("@/app/api/issue-reports/route").POST;

(RUN ? describe : describe.skip)("a NUL character in an issue report, in PostgreSQL", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(URL, "Issue report NUL refusal");
    process.env.DATABASE_URL = URL;
    ({ prisma: db } = await import("@/lib/prisma"));
    ({ POST } = await import("@/app/api/issue-reports/route"));
    await db.member.create({
      data: {
        id: MEMBER_ID,
        firstName: "Fixture",
        lastName: "Reporter",
        email: "issue-report-nul@example.invalid",
        passwordHash: "not-a-password",
        active: true,
        canLogin: true,
      },
    });
    raceSession.current = { user: { id: MEMBER_ID, role: "MEMBER", accessRoles: [], canLogin: true } };
  }, 30_000);

  afterAll(async () => {
    raceSession.current = null;
    if (!db) return;
    await db.issueReport.deleteMany({ where: { memberId: MEMBER_ID } });
    await db.member.deleteMany({ where: { id: MEMBER_ID } });
  });

  it.each([
    ["page title", { pageTitle: "Book\u0000 | Example Club" }],
    ["description", { description: "The review step\u0000 shows the wrong guest ages." }],
  ])("the database refuses a NUL in the %s when it is written directly", async (_field, override) => {
    await expect(
      db.issueReport.create({ data: { memberId: MEMBER_ID, ...VALID_REPORT, ...override } }),
    ).rejects.toThrow(/0x00/);
  });

  it.each([
    ["page title", { pageTitle: "Book\u0000 | Example Club" }],
    ["description", { description: "The review step\u0000 shows the wrong guest ages." }],
  ])("the route answers a NUL in the %s with a 400 and writes nothing", async (_field, override) => {
    const res = await POST(
      new NextRequest("http://localhost:3000/api/issue-reports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...VALID_REPORT, ...override }),
      }),
    );

    expect({ status: res.status, body: await res.json() }).toMatchObject({
      status: 400,
      body: { error: "Text cannot contain the NUL character" },
    });
    expect(await db.issueReport.count({ where: { memberId: MEMBER_ID } })).toBe(0);
  });
});
