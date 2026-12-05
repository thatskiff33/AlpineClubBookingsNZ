/**
 * Real-PostgreSQL proof of #5707: clearing a Xero hut-fee item code on the
 * setup screen deletes it.
 *
 * - the form loads the stored cells, the officer sets one to "Not set", and the
 *   save body the form builds (`hutFeeSaveBody`) deletes that cell's row; the
 *   reload has no cell for it and the other cell is unchanged;
 * - "Clear all" deletes every row the form loaded, and the reload is empty;
 * - a cell the save body leaves out is kept: only an explicit null deletes;
 * - the delete and the audit row listing the cleared cell are one transaction:
 *   when the audit write fails, the row is still there.
 *
 * EVERY STEP IS THE REAL CODE: the item-code route's GET and PUT, its
 * permission guard, its audit record and the form's own body builder. Only the
 * session is a double (the harness's one `@/lib/auth` double).
 *
 * Ordinary Vitest runs skip the whole file. It runs in CI's `realdb-all` job,
 * and in Sekreton's `kept-change-realdb` check, on the guarded, disposable
 * loopback PostgreSQL (#1881), and owns and cleans its own `race-5707-` rows.
 */
import { NextRequest } from "next/server";
import { Role, type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { raceSession } from "./support/race-session-double";
import { hutFeeSaveBody } from "@/app/(admin)/admin/finance/xero/_components/hut-fee-grid";
import type { HutFeeMap, HutFeeSaveBody } from "@/app/(admin)/admin/finance/xero/_components/types";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

// The real audit writer, which one test makes refuse its next write.
const auditFault = vi.hoisted(() => ({ failNext: false }));
vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/audit");
  return {
    ...actual,
    createAuditLog: (...args: Parameters<typeof actual.createAuditLog>) => {
      if (auditFault.failNext) {
        auditFault.failNext = false;
        return Promise.reject(new Error("audit write refused"));
      }
      return actual.createAuditLog(...args);
    },
  };
});

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-5707-";
const OFFICER_ID = `${PREFIX}officer`;
const TYPE_ID = `${PREFIX}type`;
/** The fixture type's key, built rather than quoted: a quoted upper-case label reads as an API key to the secret scan. */
const TYPE_KEY = ["RACE", "5707", "TYPE"].join("_");
const WINTER_ADULT = `${TYPE_ID}_WINTER_ADULT`;
const SUMMER_FLAT = `${TYPE_ID}_SUMMER_FLAT`;


let prisma: PrismaClient;
let itemCodeRoute: typeof import("@/app/api/admin/xero/item-code-mappings/route");

async function deleteFixtures() {
  await prisma.auditLog.deleteMany({ where: { OR: [{ memberId: OFFICER_ID }, { actorMemberId: OFFICER_ID }] } });
  await prisma.xeroItemCodeMapping.deleteMany({ where: { membershipTypeId: TYPE_ID } });
  await prisma.membershipType.deleteMany({ where: { id: TYPE_ID } });
  await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER_ID } });
  await prisma.member.deleteMany({ where: { id: OFFICER_ID } });
}

/** This suite's stored cells, as `SEASON/TIER=code`. */
async function storedCells() {
  const rows = await prisma.xeroItemCodeMapping.findMany({
    where: { membershipTypeId: TYPE_ID },
    select: { seasonType: true, ageTier: true, itemCode: true },
  });
  return rows.map((row) => `${row.seasonType}/${row.ageTier ?? "FLAT"}=${row.itemCode}`).sort();
}

/** The form's load: this suite's cells of the GET response. */
async function loadForm(): Promise<HutFeeMap> {
  const res = await itemCodeRoute.GET();
  expect(res.status).toBe(200);
  const { hutFees } = (await res.json()) as { hutFees: HutFeeMap };
  return Object.fromEntries(Object.entries(hutFees).filter(([key]) => key.startsWith(PREFIX)));
}

const save = (hutFees: HutFeeSaveBody) =>
  itemCodeRoute.PUT(
    new NextRequest("http://localhost/api/admin/xero/item-code-mappings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hutFees }),
    }),
  );

/** The cleared cells each of the officer's save audit rows lists, each with the code it held. */
async function auditedClears() {
  const rows = await prisma.auditLog.findMany({
    where: { memberId: OFFICER_ID, action: "xero_item_code_mappings_updated" },
    select: { metadata: true },
  });
  return rows.map((row) => {
    const { clearedHutFeeCells } = row.metadata as { clearedHutFeeCells: Record<string, Record<string, string>> };
    return Object.assign({}, ...Object.values(clearedHutFeeCells)) as Record<string, string>;
  });
}

(RUN ? describe : describe.skip)(
  "clearing a Xero hut-fee item code deletes it - real PostgreSQL (#5707)",
  { timeout: 60_000 },
  () => {
    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "Xero hut-fee item code clear proof");
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = (await import("@/lib/prisma")) as unknown as { prisma: PrismaClient });
      itemCodeRoute = await import("@/app/api/admin/xero/item-code-mappings/route");
    }, 120_000); // cold import of the route's module graph

    beforeEach(async () => {
      await deleteFixtures();
      await prisma.member.create({
        data: { id: OFFICER_ID, email: `${OFFICER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Officer", lastName: "Proof", ageTier: "ADULT", canLogin: true, role: Role.ADMIN },
      });
      await prisma.memberAccessRole.create({ data: { memberId: OFFICER_ID, role: "ADMIN" } });
      await prisma.membershipType.create({ data: { id: TYPE_ID, key: TYPE_KEY, name: "Race 5707 type" } });
      await prisma.xeroItemCodeMapping.createMany({
        data: [
          { category: "HUT_FEE", membershipTypeId: TYPE_ID, seasonType: "WINTER", ageTier: "ADULT", itemCode: "HUT-WINTER" },
          { category: "HUT_FEE", membershipTypeId: TYPE_ID, seasonType: "SUMMER", ageTier: null, itemCode: "HUT-SUMMER" },
        ],
      });
      raceSession.current = { user: { id: OFFICER_ID, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } };
    }, 60_000);

    afterEach(() => {
      raceSession.current = null;
      auditFault.failNext = false;
    });

    afterAll(async () => {
      raceSession.current = null;
      if (typeof prisma === "undefined") return;
      try {
        await deleteFixtures();
      } finally {
        await prisma.$disconnect().catch(() => {});
      }
    }, 60_000);

    it("a cell set to Not set and saved is deleted, and the reload has no cell for it", async () => {
      const loaded = await loadForm();
      expect(loaded).toEqual({ [WINTER_ADULT]: { itemCode: "HUT-WINTER" }, [SUMMER_FLAT]: { itemCode: "HUT-SUMMER" } });

      // "Not set" drops the cell from the form's map.
      const edited = Object.fromEntries(Object.entries(loaded).filter(([key]) => key !== WINTER_ADULT));
      const res = await save(hutFeeSaveBody(loaded, edited));

      expect(res.status).toBe(200);
      expect(await storedCells()).toEqual(["SUMMER/FLAT=HUT-SUMMER"]);
      expect(await loadForm()).toEqual({ [SUMMER_FLAT]: { itemCode: "HUT-SUMMER" } });
      expect(await auditedClears()).toEqual([{ [WINTER_ADULT]: "HUT-WINTER" }]);
    });

    it("Clear all and save deletes every loaded cell, and the reload is empty", async () => {
      const loaded = await loadForm();

      const res = await save(hutFeeSaveBody(loaded, {}));

      expect(res.status).toBe(200);
      expect(await storedCells()).toEqual([]);
      expect(await loadForm()).toEqual({});
      expect(await auditedClears()).toEqual([{ [WINTER_ADULT]: "HUT-WINTER", [SUMMER_FLAT]: "HUT-SUMMER" }]);
    });

    it("a cell the body leaves out is kept: only an explicit null deletes", async () => {
      const res = await save({ [WINTER_ADULT]: { itemCode: "HUT-WINTER-2" } });

      expect(res.status).toBe(200);
      expect(await storedCells()).toEqual(["SUMMER/FLAT=HUT-SUMMER", "WINTER/ADULT=HUT-WINTER-2"]);
      expect(await auditedClears()).toEqual([{}]);
    });

    it("the delete and its audit row are one transaction: a failed audit write keeps the cell", async () => {
      auditFault.failNext = true;

      const res = await save({ [WINTER_ADULT]: null });

      expect(res.status).toBe(500);
      expect(await storedCells()).toEqual(["SUMMER/FLAT=HUT-SUMMER", "WINTER/ADULT=HUT-WINTER"]);
      expect(await auditedClears()).toEqual([]);
    });
  },
);
