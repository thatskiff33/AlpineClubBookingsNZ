import { strFromU8, strToU8 } from "fflate";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { ADULT_MEMBER_HOSTING_FILE } from "@/lib/config-transfer/categories/adult-member-hosting";
import {
  bookingPoliciesExporter,
  bookingPoliciesImporter,
  MINIMUM_STAY_POLICIES_FILE,
} from "@/lib/config-transfer/categories/booking-policies";
import {
  WAITLIST_MINIMUM_STAY_FILE,
  WAITLIST_MINIMUM_STAY_NOT_CARRIED_WARNING,
} from "@/lib/config-transfer/categories/waitlist-minimum-stay";
import type { ExportContext } from "@/lib/config-transfer/export-types";
import type { ApplyContext, PlanContext } from "@/lib/config-transfer/import-types";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

/**
 * The waitlist's minimum-stay setting in a configuration bundle (ALP-1269): it
 * travels, a bundle from before it existed still imports and leaves the target's
 * answers alone, and a file that is there is the complete set.
 *
 * MUTATION PROOF. Drop the `if (!bytes)` return in `planWaitlistMinimumStay` or
 * `applyWaitlistMinimumStay` and "a bundle without the file" fails; drop the
 * club-wide blank check and "refuses" fails.
 */

const LODGES = [
  { id: "id-a", slug: "alpha" },
  { id: "id-b", slug: "bravo" },
];
type Row = {
  id: string;
  scopeKey: string;
  lodgeId: string | null;
  basis: string | null;
  version: number;
};
let rows: Row[] = [];

const EMPTY = { findMany: async () => [] };
/** One in-memory table behind both the preview's reads and the apply's writes. */
const client = {
  lodge: { findMany: async () => LODGES },
  minimumStayPolicy: EMPTY,
  adultMemberHostingPolicy: EMPTY,
  waitlistMinimumStayPolicy: {
    findMany: async () => structuredClone(rows),
    create: async ({ data }: { data: Omit<Row, "id"> }) => {
      rows.push({ id: `new-${rows.length}`, ...data });
      return { id: "new" };
    },
    updateMany: async ({ where, data }: { where: Partial<Row>; data: Partial<Row> }) => {
      const row = rows.find((r) => r.id === where.id && r.version === where.version);
      if (row) Object.assign(row, data);
      return { count: row ? 1 : 0 };
    },
    deleteMany: async ({ where }: { where: Partial<Row> }) => {
      const before = rows.length;
      rows = rows.filter((r) => !(r.id === where.id && r.version === where.version));
      return { count: before - rows.length };
    },
  },
};

function files(csv: string | null): Map<string, Uint8Array> {
  return new Map([
    [
      MINIMUM_STAY_POLICIES_FILE,
      strToU8("scope,name,startDate,endDate,triggerDays,minimumNights,capacityMode,active\n"),
    ],
    [ADULT_MEMBER_HOSTING_FILE, strToU8("scope,mode,capacityMode,hostScopes\n")],
    ...(csv === null ? [] : [[WAITLIST_MINIMUM_STAY_FILE, strToU8(csv)] as const]),
  ]);
}
const base = (csv: string | null) => ({
  files: files(csv),
  manifest: {} as never,
  mode: "merge" as const,
  resolutions: new Map(),
  format: CLUB_FORMAT_TEST,
});
const plan = (csv: string | null) =>
  bookingPoliciesImporter.plan({
    ...base(csv),
    db: client,
    selectedCategories: ["booking-policies"],
  } as unknown as PlanContext);
const apply = (csv: string | null) =>
  bookingPoliciesImporter.apply({
    ...base(csv),
    tx: client,
    actorMemberId: "admin-1",
    imageRemap: new Map(),
    notes: { doorCodesWritten: [] },
  } as unknown as ApplyContext);
async function exported(): Promise<string> {
  const entries = await bookingPoliciesExporter.export({
    db: client,
    includeDoorCodes: false,
    media: { reference: vi.fn() },
  } as unknown as ExportContext);
  return strFromU8(entries.find((e) => e.path === WAITLIST_MINIMUM_STAY_FILE)!.bytes);
}
const answers = () =>
  Object.fromEntries(rows.map((row) => [row.scopeKey, row.basis]));

beforeEach(() => {
  rows = [
    { id: "p-club", scopeKey: "club-wide", lodgeId: null, basis: "NIGHTS_LEFT", version: 2 },
    { id: "p-a", scopeKey: "id-a", lodgeId: "id-a", basis: null, version: 1 },
  ];
});

describe("the waitlist's minimum-stay setting in a bundle", () => {
  it("round trips: what one app exports, the same app reads as unchanged", async () => {
    const csv = await exported();
    expect(csv).toBe("scope,basis\nclub-wide,NIGHTS_LEFT\nlodge:alpha,\n");
    const result = await plan(csv);
    expect(result.errors).toEqual([]);
    expect(result.warnings).not.toContain(WAITLIST_MINIMUM_STAY_NOT_CARRIED_WARNING);
    expect(result.items.map((item) => [item.key, item.action])).toEqual([
      ["club-wide", "unchanged"],
      ["lodge:alpha", "unchanged"],
    ]);
  });

  it("emits a header-only file for a club that never answered", async () => {
    rows = [];
    expect(await exported()).toBe("scope,basis\n");
  });

  it("leaves the target alone, and says so, for a bundle without the file", async () => {
    const before = answers();
    const result = await plan(null);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toContain(WAITLIST_MINIMUM_STAY_NOT_CARRIED_WARNING);
    expect(result.items).toEqual([]);
    await apply(null);
    expect(answers()).toEqual(before);
  });

  it("treats a file that is there as the complete set", async () => {
    const csv = "scope,basis\nclub-wide,NIGHTS_ASKED_FOR\nlodge:bravo,NIGHTS_LEFT\n";
    const { items } = await plan(csv);
    expect(Object.fromEntries(items.map((item) => [item.key, item.action]))).toEqual({
      "club-wide": "update",
      "lodge:bravo": "create",
      "lodge:alpha": "delete",
    });
    expect(await apply(csv)).toMatchObject({ created: 1, updated: 1, deleted: 1 });
    expect(answers()).toEqual({ "club-wide": "NIGHTS_ASKED_FOR", "id-b": "NIGHTS_LEFT" });
    expect(rows.find((row) => row.scopeKey === "club-wide")?.version).toBe(3);
  });

  it.each([
    ["a value it does not know", "club-wide,SOMETIMES\n", /basis/],
    ["a club row that follows nothing", "club-wide,\n", /nothing above it to follow/],
    ["an unknown lodge", "lodge:nowhere,NIGHTS_LEFT\n", /"nowhere" does not exist/],
    ["an unknown scope", "alpha,NIGHTS_LEFT\n", /expected "club-wide" or "lodge:<slug>"/],
    ["the same scope twice", "club-wide,NIGHTS_LEFT\nclub-wide,NIGHTS_LEFT\n", /duplicate row/],
  ])("refuses %s, and never reads it as a clear", async (_name, body, message) => {
    const csv = `scope,basis\n${body}`;
    const result = await plan(csv);
    expect(result.errors.join("\n")).toMatch(message);
    expect(result.items).toEqual([]);
    const before = answers();
    await expect(apply(csv)).rejects.toThrow(message);
    expect(answers()).toEqual(before);
  });

  it("refuses a file with other columns", async () => {
    expect((await plan("scope\nclub-wide\n")).errors.join("\n")).toMatch(/header must be exactly/);
  });
});
