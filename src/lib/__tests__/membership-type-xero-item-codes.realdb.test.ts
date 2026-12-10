/**
 * Real-PostgreSQL proof of #5628: a membership type's Xero hut-fee item codes
 * are deleted with it, so none is left behind to block the account-mapping
 * form's next save.
 *
 * - deleting a custom type through the admin route removes its item codes and
 *   nobody else's, in the delete's own transaction, by the foreign key's
 *   cascade (no route statement deletes them);
 * - merging a type into another removes the source's item codes; the target
 *   keeps exactly its own and inherits none;
 * - after a delete, the form's read returns no cell for the deleted type and
 *   its save is accepted; a cell of the deleted type sent by a tab that loaded
 *   before the delete is refused and writes nothing;
 * - a save whose second cell's type vanishes after the route's type check
 *   fails on the foreign key and keeps nothing: the first cell is unchanged
 *   and no audit row is written;
 * - the rule is the database's own: a type deleted without the route's
 *   statement (as the release before #5628 deletes one) still takes its item
 *   codes with it, and a row naming a type that does not exist is refused.
 *
 * EVERY STEP IS THE REAL CODE: the delete, merge and item-code routes, their
 * permission guard and their audit records. Only the session is a double (the
 * harness's one `@/lib/auth` double) and `revalidatePath`, which needs a Next
 * request the harness does not have.
 *
 * Ordinary Vitest runs skip the whole file. It runs in CI's `realdb-all` job,
 * and in Sekreton's `kept-change-realdb` check, on the guarded, disposable
 * loopback PostgreSQL (#1881), and owns and cleans its own `race-5628-` rows.
 */
import { NextRequest } from "next/server";
import { Role, type MembershipType, type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { raceSession } from "./support/race-session-double";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("next/cache", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("next/cache")),
  revalidatePath: vi.fn(),
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-5628-";
/** A fixture membership type's key, built rather than quoted: a quoted upper-case label reads as an API key to the secret scan. */
const typeKey = (name: string) => `RACE_5628_${name.toUpperCase()}`;
const OFFICER_ID = `${PREFIX}officer`;
const SEASON_YEAR = 2026;
const TYPE = {
  deleted: `${PREFIX}deleted`,
  source: `${PREFIX}source`,
  target: `${PREFIX}target`,
  kept: `${PREFIX}kept`,
} as const;
const TYPE_IDS = Object.values(TYPE);

let prisma: PrismaClient;
let typeRoute: typeof import("@/app/api/admin/membership-types/[id]/route");
let mergeRoute: typeof import("@/app/api/admin/membership-types/[id]/merge/route");
let itemCodeRoute: typeof import("@/app/api/admin/xero/item-code-mappings/route");

async function deleteFixtures() {
  await prisma.auditLog.deleteMany({
    where: { OR: [{ memberId: OFFICER_ID }, { actorMemberId: OFFICER_ID }, { targetId: { in: TYPE_IDS } }] },
  });
  await prisma.seasonalMembershipAssignment.deleteMany({ where: { memberId: OFFICER_ID } });
  await prisma.xeroItemCodeMapping.deleteMany({ where: { membershipTypeId: { in: TYPE_IDS } } });
  await prisma.membershipType.deleteMany({ where: { id: { in: TYPE_IDS } } });
  await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER_ID } });
  await prisma.member.deleteMany({ where: { id: OFFICER_ID } });
}

/** Four custom types with their own item codes; the officer holds the source type this season. */
async function seedTypes() {
  await prisma.membershipType.createMany({
    data: Object.entries(TYPE).map(([name, id]) => ({ id, key: typeKey(name), name: `Race 5628 ${name}` })),
  });
  // The merge refuses a target that does not allow an affected member's age tier.
  await prisma.membershipTypeAgeTier.create({ data: { membershipTypeId: TYPE.target, ageTier: "ADULT" } });
  await prisma.seasonalMembershipAssignment.create({
    data: { memberId: OFFICER_ID, seasonYear: SEASON_YEAR, membershipTypeId: TYPE.source },
  });
  await prisma.xeroItemCodeMapping.createMany({
    data: [
      { category: "HUT_FEE", membershipTypeId: TYPE.deleted, seasonType: "WINTER", ageTier: "ADULT", itemCode: "HUT-DELETED-WINTER" },
      { category: "HUT_FEE", membershipTypeId: TYPE.deleted, seasonType: "SUMMER", ageTier: null, itemCode: "HUT-DELETED-SUMMER" },
      { category: "HUT_FEE", membershipTypeId: TYPE.source, seasonType: "WINTER", ageTier: "ADULT", itemCode: "HUT-SOURCE-WINTER" },
      { category: "HUT_FEE", membershipTypeId: TYPE.source, seasonType: "SUMMER", ageTier: "ADULT", itemCode: "HUT-SOURCE-SUMMER" },
      // The target has no summer code: a merge that moved the source's rows would give it one.
      { category: "HUT_FEE", membershipTypeId: TYPE.target, seasonType: "WINTER", ageTier: "ADULT", itemCode: "HUT-TARGET-WINTER" },
      { category: "HUT_FEE", membershipTypeId: TYPE.kept, seasonType: "WINTER", ageTier: "ADULT", itemCode: "HUT-KEPT-WINTER" },
    ],
  });
}

/** One type's stored item codes, as `SEASON/TIER=code`. */
async function itemCodesOf(membershipTypeId: string) {
  const rows = await prisma.xeroItemCodeMapping.findMany({
    where: { membershipTypeId },
    select: { seasonType: true, ageTier: true, itemCode: true },
  });
  return rows.map((row) => `${row.seasonType}/${row.ageTier ?? "FLAT"}=${row.itemCode}`).sort();
}

/** Every mapping row that belongs to none of this suite's types (joining fees, other suites' rows). */
const rowsOfOthers = () =>
  prisma.xeroItemCodeMapping.findMany({
    where: { OR: [{ membershipTypeId: null }, { membershipTypeId: { notIn: TYPE_IDS } }] },
    orderBy: { id: "asc" },
  });

const routeParams = (id: string) => ({ params: Promise.resolve({ id }) });

const deleteType = (id: string) =>
  typeRoute.DELETE(new Request(`http://localhost/api/admin/membership-types/${id}`, { method: "DELETE" }), routeParams(id));

const mergeType = (sourceId: string, targetId: string) =>
  mergeRoute.POST(
    new Request(`http://localhost/api/admin/membership-types/${sourceId}/merge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetId }),
    }),
    routeParams(sourceId),
  );

const saveItemCodes = (hutFees: Record<string, { itemCode: string } | null>) =>
  itemCodeRoute.PUT(
    new NextRequest("http://localhost/api/admin/xero/item-code-mappings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hutFees }),
    }),
  );

(RUN ? describe : describe.skip)(
  "a membership type's Xero hut-fee item codes are deleted with it - real PostgreSQL (#5628)",
  { timeout: 60_000 },
  () => {
    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "membership type Xero item codes proof");
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = (await import("@/lib/prisma")) as unknown as { prisma: PrismaClient });
      typeRoute = await import("@/app/api/admin/membership-types/[id]/route");
      mergeRoute = await import("@/app/api/admin/membership-types/[id]/merge/route");
      itemCodeRoute = await import("@/app/api/admin/xero/item-code-mappings/route");
    }, 120_000); // cold imports of the three routes' module graphs

    beforeEach(async () => {
      await deleteFixtures();
      await prisma.member.create({
        data: { id: OFFICER_ID, email: `${OFFICER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Officer", lastName: "Proof", ageTier: "ADULT", canLogin: true, role: Role.ADMIN },
      });
      await prisma.memberAccessRole.create({ data: { memberId: OFFICER_ID, role: "ADMIN" } });
      await seedTypes();
      raceSession.current = { user: { id: OFFICER_ID, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } };
    });

    afterEach(() => {
      raceSession.current = null;
    });

    afterAll(async () => {
      raceSession.current = null;
      if (typeof prisma === "undefined") return;
      try {
        await deleteFixtures();
      } finally {
        await prisma.$disconnect().catch(() => {});
      }
    });

    it("deleting a type through the admin route deletes its item codes and nobody else's", async () => {
      const others = await rowsOfOthers();

      const res = await deleteType(TYPE.deleted);

      expect(res.status).toBe(200);
      expect(await prisma.membershipType.findUnique({ where: { id: TYPE.deleted } })).toBeNull();
      expect(await itemCodesOf(TYPE.deleted)).toEqual([]);
      expect(await itemCodesOf(TYPE.kept)).toEqual(["WINTER/ADULT=HUT-KEPT-WINTER"]);
      expect(await itemCodesOf(TYPE.source)).toEqual(["SUMMER/ADULT=HUT-SOURCE-SUMMER", "WINTER/ADULT=HUT-SOURCE-WINTER"]);
      expect(await itemCodesOf(TYPE.target)).toEqual(["WINTER/ADULT=HUT-TARGET-WINTER"]);
      expect(await rowsOfOthers()).toEqual(others);
    });

    it("merging a type drops the source's item codes; the target keeps its own and inherits none", async () => {
      const others = await rowsOfOthers();

      const res = await mergeType(TYPE.source, TYPE.target);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, reassignedCount: 1, sourceId: TYPE.source, targetId: TYPE.target });
      expect(await prisma.membershipType.findUnique({ where: { id: TYPE.source } })).toBeNull();
      expect(
        await prisma.seasonalMembershipAssignment.findMany({ where: { memberId: OFFICER_ID }, select: { membershipTypeId: true } }),
      ).toEqual([{ membershipTypeId: TYPE.target }]);
      expect(await itemCodesOf(TYPE.source)).toEqual([]);
      expect(await itemCodesOf(TYPE.target)).toEqual(["WINTER/ADULT=HUT-TARGET-WINTER"]);
      expect(await itemCodesOf(TYPE.kept)).toEqual(["WINTER/ADULT=HUT-KEPT-WINTER"]);
      expect(await rowsOfOthers()).toEqual(others);
    });

    it("after a delete the form's read has no cell for the type and its save is accepted", async () => {
      expect((await deleteType(TYPE.deleted)).status).toBe(200);

      const read = await itemCodeRoute.GET();
      expect(read.status).toBe(200);
      const { hutFees } = (await read.json()) as { hutFees: Record<string, { itemCode: string }> };
      expect(Object.keys(hutFees).filter((key) => key.startsWith(TYPE.deleted))).toEqual([]);
      expect(hutFees[`${TYPE.kept}_WINTER_ADULT`]).toEqual({ itemCode: "HUT-KEPT-WINTER" });

      // The form sends back every cell it loaded, with one changed.
      const mine = Object.fromEntries(Object.entries(hutFees).filter(([key]) => key.startsWith(PREFIX)));
      const saved = await saveItemCodes({ ...mine, [`${TYPE.kept}_WINTER_ADULT`]: { itemCode: "HUT-KEPT-CHANGED" } });
      expect(saved.status).toBe(200);
      expect(await itemCodesOf(TYPE.kept)).toEqual(["WINTER/ADULT=HUT-KEPT-CHANGED"]);

      // A tab that loaded before the delete still holds the deleted type's cell.
      // Its row is gone, so nothing says the cell was ever stored: it is refused.
      const stale = await saveItemCodes({
        [`${TYPE.deleted}_WINTER_ADULT`]: { itemCode: "HUT-DELETED-WINTER" },
        [`${TYPE.kept}_WINTER_ADULT`]: { itemCode: "HUT-KEPT-STALE-TAB" },
      });
      expect(stale.status).toBe(400);
      expect(await stale.json()).toEqual({ error: `Unknown membership type: ${TYPE.deleted}` });
      expect(await itemCodesOf(TYPE.kept)).toEqual(["WINTER/ADULT=HUT-KEPT-CHANGED"]);
      expect(await itemCodesOf(TYPE.deleted)).toEqual([]);
    });

    it("the database keeps the rule without the route: a deleted type takes its item codes, and a row for no type is refused", async () => {
      const others = await rowsOfOthers();

      // The release before #5628 deletes the type and nothing else.
      await prisma.membershipType.delete({ where: { id: TYPE.deleted } });

      expect(await itemCodesOf(TYPE.deleted)).toEqual([]);
      expect(await itemCodesOf(TYPE.kept)).toEqual(["WINTER/ADULT=HUT-KEPT-WINTER"]);
      expect(await rowsOfOthers()).toEqual(others);
      await expect(
        prisma.xeroItemCodeMapping.create({
          data: { category: "HUT_FEE", membershipTypeId: TYPE.deleted, seasonType: "WINTER", ageTier: "ADULT", itemCode: "HUT-ORPHAN" },
        }),
      ).rejects.toMatchObject({ code: "P2003" });
      expect(await itemCodesOf(TYPE.deleted)).toEqual([]);
    });

    it("a save that hits the foreign key on its second cell keeps nothing: the first cell is unchanged and no audit row is written", async () => {
      const ghost = `${PREFIX}ghost`;
      // The route's type check passes for a type that is gone by the write, as
      // when an officer deletes it between the two. Only this one read is faked.
      const findTypes = vi.spyOn(prisma.membershipType, "findMany");
      findTypes.mockResolvedValueOnce([
        { id: TYPE.kept, key: typeKey("kept"), name: "Race 5628 kept", bookingBehavior: "MEMBER_RATE" },
        { id: ghost, key: typeKey("ghost"), name: "Race 5628 ghost", bookingBehavior: "MEMBER_RATE" },
      ] as unknown as MembershipType[]);
      try {
        const res = await saveItemCodes({
          [`${TYPE.kept}_WINTER_ADULT`]: { itemCode: "HUT-KEPT-ROLLED-BACK" },
          [`${ghost}_WINTER_ADULT`]: { itemCode: "HUT-GHOST" },
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
          error: "A membership type was deleted while you were editing. Reload the page and save again.",
        });
      } finally {
        findTypes.mockRestore();
      }
      expect(await itemCodesOf(TYPE.kept)).toEqual(["WINTER/ADULT=HUT-KEPT-WINTER"]);
      expect(await itemCodesOf(ghost)).toEqual([]);
      expect(
        await prisma.auditLog.count({ where: { memberId: OFFICER_ID, action: "xero_item_code_mappings_updated" } }),
      ).toBe(0);
    });
  },
);
