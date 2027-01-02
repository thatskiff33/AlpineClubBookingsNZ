/**
 * The club's GST number (#5291): what may be saved, and the one writer, which
 * saves the row and its audit entry in one serializable transaction.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { CLUB_GST_NUMBER_MAX_LENGTH, parseClubGstNumber } from "@/lib/club-gst-number";
import { readClubGstNumber, saveClubGstNumber } from "@/lib/club-gst-number-settings";

describe("parseClubGstNumber", () => {
  it("trims a number and keeps any club's format, not one country's", () => {
    for (const value of ["12-345-678", "123 456 789", "51 824 753 556", "GB 123 4567 89", "NL.001/B01", "1"]) {
      expect(parseClubGstNumber(`  ${value} `)).toEqual({ ok: true, gstNumber: value });
    }
  });

  it("reads blank as clearing the number", () => {
    expect(parseClubGstNumber("")).toEqual({ ok: true, gstNumber: null });
    expect(parseClubGstNumber("  \n ")).toEqual({ ok: true, gstNumber: null });
  });

  it("refuses no digit, a second line, other characters and a number that is too long", () => {
    for (const value of ["pending", "12-345\n678", "12\t345", "12,345", "<b>1</b>", "१२३", "1".repeat(CLUB_GST_NUMBER_MAX_LENGTH + 1)]) {
      expect(parseClubGstNumber(value)).toEqual({ ok: false });
    }
    expect(parseClubGstNumber("1".repeat(CLUB_GST_NUMBER_MAX_LENGTH))).toMatchObject({ ok: true });
  });
});

describe("the stored number", () => {
  let row: { gstNumber: string | null } | null;
  const audit = vi.fn(async (_args: { data: Record<string, unknown> }) => undefined);
  const tx = {
    clubGstNumberSettings: {
      findUnique: vi.fn(async () => row),
      upsert: vi.fn(async (args: { create: { gstNumber: string | null }; update: { gstNumber: string | null } }) => {
        row = { gstNumber: (row ? args.update : args.create).gstNumber };
      }),
    },
    auditLog: { create: audit },
  };
  const transaction = vi.fn(async (fn: (client: typeof tx) => Promise<unknown>, _options?: unknown) => fn(tx));
  const db = { $transaction: transaction } as never;
  const save = (gstNumber: string | null) =>
    saveClubGstNumber(db, { gstNumber, actingMemberId: "officer-1", request: new Request("http://localhost/api/admin/club-gst-number") });

  beforeEach(() => {
    vi.clearAllMocks();
    row = null;
  });

  it("reads no row and an empty number as not set, and lets a failed read through", async () => {
    expect(await readClubGstNumber(tx as never)).toBeNull();
    row = { gstNumber: " " };
    expect(await readClubGstNumber(tx as never)).toBeNull();
    tx.clubGstNumberSettings.findUnique.mockRejectedValueOnce(new Error("database is down"));
    await expect(readClubGstNumber(tx as never)).rejects.toThrow("database is down");
  });

  it("saves, changes and clears it, each with one audit row holding before and after", async () => {
    expect(await save("12-345-678")).toEqual({ changed: true });
    expect(await save("98-765-432")).toEqual({ changed: true });
    expect(await save(null)).toEqual({ changed: true });
    expect(row).toEqual({ gstNumber: null });
    expect(transaction.mock.calls[0]![1]).toEqual({ isolationLevel: "Serializable" });
    expect(audit.mock.calls.map(([args]) => args.data.metadata)).toEqual([
      { before: null, after: "12-345-678" },
      { before: "12-345-678", after: "98-765-432" },
      { before: "98-765-432", after: null },
    ]);
    expect(audit.mock.calls[0]![0].data).toMatchObject({
      action: "CLUB_GST_NUMBER_SAVED",
      category: "admin",
      entityType: "ClubGstNumberSettings",
      actorMemberId: "officer-1",
    });
    expect(tx.clubGstNumberSettings.upsert.mock.calls[0]![0].create).toMatchObject({ updatedByMemberId: "officer-1" });
  });

  it("writes nothing when the number is already that", async () => {
    row = { gstNumber: "12-345-678" };
    expect(await save("12-345-678")).toEqual({ changed: false });
    expect(tx.clubGstNumberSettings.upsert).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
});
