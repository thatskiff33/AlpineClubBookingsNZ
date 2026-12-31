import type { MembershipTypeSubscriptionBehavior } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { matchesWhere } from "@/lib/__tests__/support/prisma-where";
import { requireCalendarDate } from "@/lib/club-time";
import {
  listSubscriptionStatus,
  NOT_REQUIRED_ROW_BILLING_NOTE,
} from "@/lib/subscription-season-row-note";

// #5190: once a club chooses its liability rule, a saved NOT_REQUIRED row
// exempts nobody, so `clearStaleNotRequiredRows` flips the untouched ones whose
// member now owes. It must never touch real billing state — above all a
// NO_INVOICE fee's active coverage claim, which leaves the row NOT_REQUIRED.

const behaviors = vi.hoisted(() => new Map<string, string>());
vi.mock("@/lib/membership-type-policy", () => ({
  resolveMembershipTypePoliciesForMembers: vi.fn(
    async (_db: unknown, params: { memberIds: string[] }) =>
      new Map(
        params.memberIds
          .filter((id) => behaviors.has(id))
          .map((id) => [id, { subscriptionBehavior: behaviors.get(id) }]),
      ),
  ),
}));

// #4519: the journal's doors are proved on PostgreSQL; here, which is called, with what, and when.
vi.mock("@/lib/member-money/doors", () => import("./support/subscription-doors-double"));

import { lockSubscriptionCharges, reverseSubscriptionManualReceipt } from "@/lib/member-money/doors";
import { TEST_JOURNAL } from "./support/subscription-doors-double";
import {
  CLEARED_ROWS_AUDIT_MEMBER_ID_LIMIT,
  clearStaleNotRequiredRows,
  clearedRowsAuditMetadata,
  findStaleNotRequiredRows,
} from "@/lib/member-subscription-defaults";

const SEASON = 2026;
// The club's today on the frozen test clock; only "Age today" reads it.
const TODAY = requireCalendarDate("2026-07-01");
const clearUp = (tx: unknown) =>
  clearStaleNotRequiredRows(tx as never, TEST_JOURNAL as never, {
    seasonYear: SEASON, yearEndMonth: 3, today: TODAY, actorMemberId: "officer",
  });
const NOTHING_CLEARED = { clearedCount: 0, clearedMemberIds: [] };

type Row = {
  memberId: string;
  seasonYear: number;
  status: string;
  xeroInvoiceId: string | null;
  manuallyMarkedPaidAt: Date | null;
  chargeCoverage: Array<{ chargeId: string; releasedAt: Date | null }>;
};

function row(memberId: string, overrides: Partial<Row> = {}): Row {
  return {
    memberId,
    seasonYear: SEASON,
    status: "NOT_REQUIRED",
    xeroInvoiceId: null,
    manuallyMarkedPaidAt: null,
    chargeCoverage: [],
    ...overrides,
  };
}

type MemberFixture = {
  id: string;
  ageTier: string;
  dateOfBirth: Date | null;
  firstName?: string;
  lastName?: string;
  active?: boolean;
  archivedAt?: Date | null;
  role?: string;
  seasonalMembershipAssignments?: Array<{ membershipType: { subscriptionBehavior: string } }>;
};

function member(
  id: string,
  behavior: MembershipTypeSubscriptionBehavior,
  ageTier: string,
  extra: Omit<MemberFixture, "id" | "ageTier" | "dateOfBirth"> = {},
): MemberFixture {
  behaviors.set(id, behavior);
  return {
    id,
    ageTier,
    dateOfBirth: null,
    firstName: id,
    lastName: "Member",
    active: true,
    archivedAt: null,
    // The members list's own type derivation reads these (`listStatus`).
    role: "MEMBER",
    seasonalMembershipAssignments: [{ membershipType: { subscriptionBehavior: behavior } }],
    ...extra,
  };
}

function makeTx(input: {
  settings: { requiredTypeAgeRule: string; liabilityAgeSource: string } | null;
  rows: Row[];
  members: MemberFixture[];
}) {
  const calls: string[] = [];
  vi.mocked(lockSubscriptionCharges).mockImplementation(async (_tx, chargeIds) => {
    calls.push(`charges:${chargeIds.join(",")}`);
  });
  vi.mocked(reverseSubscriptionManualReceipt).mockImplementation(async (_tx, _journal, { chargeId }) => {
    calls.push(`reverse:${chargeId}`);
    return true;
  });
  const coverage = () =>
    input.rows.flatMap((subscription) => subscription.chargeCoverage.map((claim) => ({ ...claim, subscription })));
  const tx = {
    $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const shared = strings.join("?").includes("pg_advisory_xact_lock_shared(") ? "shared:" : "";
      calls.push(`lock:${shared}${String(values[0])}`);
      return 0;
    }),
    membershipLockoutSettings: {
      findUnique: vi.fn(async () => {
        calls.push("settings");
        return input.settings;
      }),
    },
    memberSubscription: {
      findMany: vi.fn(async (args: { where: Record<string, unknown> }) =>
        input.rows
          .filter((candidate) => matchesWhere(candidate, args.where))
          .map((candidate) => ({ memberId: candidate.memberId })),
      ),
      updateManyAndReturn: vi.fn(
        async (args: { where: Record<string, unknown>; data: { status: string } }) => {
          const matched = input.rows.filter((candidate) => matchesWhere(candidate, args.where));
          for (const candidate of matched) candidate.status = args.data.status;
          calls.push("flip");
          return matched.map((candidate) => ({ memberId: candidate.memberId }));
        },
      ),
    },
    membershipSubscriptionChargeCoverage: {
      findMany: vi.fn(async (args: { where: Record<string, unknown> }) =>
        [...new Set(coverage().filter((claim) => matchesWhere(claim, args.where)).map((claim) => claim.chargeId))]
          .sort()
          .map((chargeId) => ({ chargeId })),
      ),
    },
    // A voided family bill for each id asked for, with the rows it covered.
    membershipSubscriptionCharge: {
      findMany: vi.fn(async (args: { where: { id: { in: string[] } } }) =>
        args.where.id.in.map((id) => ({
          id,
          status: "VOIDED",
          billingBasis: "PER_FAMILY",
          xeroInvoiceId: null,
          coverage: coverage()
            .filter((claim) => claim.chargeId === id)
            .map(({ releasedAt, subscription }) => ({
              subscriptionId: subscription.memberId,
              releasedAt,
              subscription: { manuallyMarkedPaidByMemberId: null, ...subscription },
            })),
        })),
      ),
    },
    member: {
      findMany: vi.fn(async (args: { where: { id: { in: string[] } } }) =>
        input.members.filter((candidate) => args.where.id.in.includes(candidate.id)),
      ),
    },
    // #5451: the stored role-default types the list status falls back to.
    membershipType: { findMany: vi.fn(async () => []) },
    // CHILD is age-exempt; YOUTH and ADULT owe a subscription.
    ageTierSetting: {
      findMany: vi.fn(async () => [
        { tier: "CHILD", minAge: 5, maxAge: 12, label: "Child", sortOrder: 1, subscriptionRequiredForBooking: false, familyGroupRequestCreateMemberAllowed: false },
        { tier: "YOUTH", minAge: 13, maxAge: 17, label: "Youth", sortOrder: 2, subscriptionRequiredForBooking: true, familyGroupRequestCreateMemberAllowed: false },
        { tier: "ADULT", minAge: 18, maxAge: null, label: "Adult", sortOrder: 3, subscriptionRequiredForBooking: true, familyGroupRequestCreateMemberAllowed: false },
      ]),
    },
  };
  return { tx, calls };
}

const CHOSEN = { requiredTypeAgeRule: "AGE_TIER_EXEMPTS", liabilityAgeSource: "SEASON_START" };
const NOT_CHOSEN = { requiredTypeAgeRule: "NOT_CHOSEN", liabilityAgeSource: "NOT_CHOSEN" } as const;

describe("clearStaleNotRequiredRows (#5190)", () => {
  beforeEach(() => {
    behaviors.clear();
    vi.clearAllMocks();
  });

  it("does nothing while the club has not chosen its rule", async () => {
    const rows = [row("youth")];
    const { tx } = makeTx({
      settings: null,
      rows,
      members: [member("youth", "BASED_ON_AGE_TIER", "YOUTH")],
    });

    await expect(clearUp(tx)).resolves.toEqual(NOTHING_CLEARED);
    expect(rows[0]!.status).toBe("NOT_REQUIRED");
    expect(tx.memberSubscription.updateManyAndReturn).not.toHaveBeenCalled();
  });

  const RELEASED = new Date("2026-05-01T00:00:00.000Z");
  /** A voided family bill: one member marked paid by hand, the other exempt until the club's rule says they owe. */
  const voidedFamily = (chargeId = "family") => [
    row(`${chargeId}-marked`, { status: "PAID", manuallyMarkedPaidAt: RELEASED, chargeCoverage: [{ chargeId, releasedAt: RELEASED }] }),
    row(`${chargeId}-exempt`, { chargeCoverage: [{ chargeId, releasedAt: RELEASED }] }),
  ];

  it("takes back the family receipt an exempt member's row was settling, under charges held before the rule key, and only once (#4519)", async () => {
    const rows = [...voidedFamily(), row("other-season", { seasonYear: SEASON + 1, chargeCoverage: [{ chargeId: "other", releasedAt: RELEASED }] })];
    const { tx, calls } = makeTx({ settings: CHOSEN, rows, members: [member("family-exempt", "REQUIRED", "ADULT")] });

    await expect(clearUp(tx)).resolves.toEqual({ clearedCount: 1, clearedMemberIds: ["family-exempt"] });
    expect(calls).toEqual([
      "lock:membership-subscription-billing:2026",
      "charges:family",
      "lock:membership-subscription-liability-rule",
      "settings",
      "flip",
      "reverse:family",
    ]);
    expect(reverseSubscriptionManualReceipt).toHaveBeenCalledExactlyOnceWith(
      tx, TEST_JOURNAL, expect.objectContaining({ chargeId: "family", actorMemberId: "officer" }),
    );

    await expect(clearUp(tx)).resolves.toEqual(NOTHING_CLEARED);
    expect(reverseSubscriptionManualReceipt).toHaveBeenCalledTimes(1);
  });

  it("moves no row, so takes no receipt back, when another writer settled the row first (#4519)", async () => {
    // The family still has someone to pay, so only the guard on "nothing moved" keeps its bill alone.
    const rows = voidedFamily();
    const members = [member("family-exempt", "REQUIRED", "ADULT")];
    const { tx } = makeTx({ settings: CHOSEN, rows, members });
    tx.member.findMany.mockImplementationOnce(async () => {
      rows[1]!.status = "UNPAID";
      return members;
    });

    await expect(clearUp(tx)).resolves.toEqual(NOTHING_CLEARED);
    expect(tx.memberSubscription.updateManyAndReturn).toHaveBeenCalledTimes(1);
    expect(reverseSubscriptionManualReceipt).not.toHaveBeenCalled();
  });

  it("leaves a row that became not required on a bill it does not hold, and the next run clears it (#4519)", async () => {
    const rows = [...voidedFamily("held"), ...voidedFamily("late")];
    rows[3]!.status = "NOT_INVOICED";
    const members = [member("held-exempt", "REQUIRED", "ADULT"), member("late-exempt", "REQUIRED", "ADULT")];
    const { tx, calls } = makeTx({ settings: CHOSEN, rows, members });
    // The Xero sync commits between the choice of charges and the read of who owes.
    vi.mocked(lockSubscriptionCharges).mockImplementationOnce(async (_tx, chargeIds) => {
      calls.push(`charges:${chargeIds.join(",")}`);
      rows[3]!.status = "NOT_REQUIRED";
    });

    await expect(clearUp(tx)).resolves.toEqual({ clearedCount: 1, clearedMemberIds: ["held-exempt"] });
    expect(rows[3]!.status).toBe("NOT_REQUIRED");
    await expect(clearUp(tx)).resolves.toEqual({ clearedCount: 1, clearedMemberIds: ["late-exempt"] });
    expect(calls.filter((call) => /^(charges|reverse):/.test(call))).toEqual(["charges:held", "reverse:held", "charges:late", "reverse:late"]);
  });

  it("takes the billing season key, then the charge rows, then the liability-rule key exclusive, before it judges anyone", async () => {
    const { tx, calls } = makeTx({ settings: CHOSEN, rows: [], members: [] });
    await clearUp(tx);
    // Season key first: the rule key is never held while waiting on a confirm.
    expect(calls[0]).toBe("lock:membership-subscription-billing:2026");
    expect(calls[1]).toBe("charges:");
    expect(calls[2]).toBe("lock:membership-subscription-liability-rule");
    expect(calls[3]).toBe("settings");
  });

  it("flips only untouched rows whose member owes under the chosen rule, and is idempotent", async () => {
    const released = new Date("2026-05-01T00:00:00.000Z");
    const rows = [
      row("youth"), // owes: flipped
      row("child"), // age-exempt: kept
      row("life"), // NOT_REQUIRED type: kept
      row("no-invoice", { chargeCoverage: [{ chargeId: "no-invoice-charge", releasedAt: null }] }), // covered by a NO_INVOICE fee: kept
      row("re-billable", { chargeCoverage: [{ chargeId: "voided-charge", releasedAt: released }] }), // released claim only: flipped
      row("manual", { manuallyMarkedPaidAt: released }), // manual mark: kept
      row("invoiced", { xeroInvoiceId: "inv-1" }), // invoiced: kept
      row("unresolved"), // no resolvable type: kept
      row("other-season", { seasonYear: SEASON + 1 }), // another season: kept
    ];
    const members = [
      member("youth", "BASED_ON_AGE_TIER", "YOUTH"),
      member("child", "BASED_ON_AGE_TIER", "CHILD"),
      member("life", "NOT_REQUIRED", "ADULT"),
      member("no-invoice", "REQUIRED", "ADULT"),
      member("re-billable", "REQUIRED", "ADULT"),
      member("manual", "REQUIRED", "ADULT"),
      member("invoiced", "REQUIRED", "ADULT"),
      { id: "unresolved", ageTier: "ADULT", dateOfBirth: null },
      member("other-season", "REQUIRED", "ADULT"),
    ];
    const { tx } = makeTx({ settings: CHOSEN, rows, members });

    await expect(clearUp(tx)).resolves.toEqual({
      clearedCount: 2,
      clearedMemberIds: ["re-billable", "youth"],
    });
    expect(
      Object.fromEntries(rows.map((candidate) => [candidate.memberId, candidate.status])),
    ).toEqual({
      youth: "NOT_INVOICED",
      child: "NOT_REQUIRED",
      life: "NOT_REQUIRED",
      "no-invoice": "NOT_REQUIRED",
      "re-billable": "NOT_INVOICED",
      manual: "NOT_REQUIRED",
      invoiced: "NOT_REQUIRED",
      unresolved: "NOT_REQUIRED",
      "other-season": "NOT_REQUIRED",
    });

    await expect(clearUp(tx)).resolves.toEqual(NOTHING_CLEARED);
  });

  it("re-asserts the guards at write time, so a claim landing after the read keeps the row", async () => {
    const rows = [row("youth")];
    const { tx } = makeTx({
      settings: CHOSEN,
      rows,
      members: [member("youth", "BASED_ON_AGE_TIER", "YOUTH")],
    });
    // A NO_INVOICE confirm attaches an active claim between the read and the write.
    tx.member.findMany.mockImplementationOnce(async () => {
      rows[0]!.chargeCoverage.push({ chargeId: "no-invoice-charge", releasedAt: null });
      return [member("youth", "BASED_ON_AGE_TIER", "YOUTH")];
    });

    await expect(clearUp(tx)).resolves.toEqual(NOTHING_CLEARED);
    expect(rows[0]!.status).toBe("NOT_REQUIRED");
  });

  it("audits the total and at most the capped number of flipped member ids", () => {
    const ids = Array.from(
      { length: CLEARED_ROWS_AUDIT_MEMBER_ID_LIMIT + 1 },
      (_, index) => `m${String(index).padStart(3, "0")}`,
    );
    expect(
      clearedRowsAuditMetadata({ clearedCount: ids.length, clearedMemberIds: ids }, SEASON),
    ).toEqual({
      seasonYear: SEASON,
      total: ids.length,
      memberIds: ids.slice(0, CLEARED_ROWS_AUDIT_MEMBER_ID_LIMIT),
      memberIdsTruncated: true,
    });
    expect(
      clearedRowsAuditMetadata({ clearedCount: 1, clearedMemberIds: ["m1"] }, SEASON),
    ).toEqual({ seasonYear: SEASON, total: 1, memberIds: ["m1"], memberIdsTruncated: false });
  });
});

describe("findStaleNotRequiredRows: the one selection the preview lists and the clear-up resets (#5190)", () => {
  beforeEach(() => {
    behaviors.clear();
    vi.clearAllMocks();
  });

  function fixtures() {
    const archived = new Date("2026-05-01T00:00:00.000Z");
    const rows = [
      row("youth"),
      row("child"),
      row("inactive"),
      row("archived"),
      row("invoiced", { xeroInvoiceId: "inv-1" }),
      row("unresolved"),
    ];
    const members = [
      member("youth", "BASED_ON_AGE_TIER", "YOUTH", { firstName: "Yara", lastName: "Young" }),
      member("child", "BASED_ON_AGE_TIER", "CHILD"),
      member("inactive", "REQUIRED", "ADULT", { firstName: "Ivan", lastName: "Idle", active: false }),
      member("archived", "REQUIRED", "ADULT", { firstName: "Ada", lastName: "Archived", archivedAt: archived }),
      member("invoiced", "REQUIRED", "ADULT"),
      { id: "unresolved", ageTier: "ADULT", dateOfBirth: null },
    ];
    return { rows, members };
  }

  it("selects nobody for a rule that is not chosen", async () => {
    const { tx } = makeTx({ settings: CHOSEN, ...fixtures() });
    await expect(
      findStaleNotRequiredRows(tx as never, {
        seasonYear: SEASON,
        yearEndMonth: 3,
        settings: { requiredTypeAgeRule: "NOT_CHOSEN", liabilityAgeSource: "NOT_CHOSEN" },
        listSettings: NOT_CHOSEN,
        today: TODAY,
      }),
    ).resolves.toEqual([]);
    expect(tx.memberSubscription.findMany).not.toHaveBeenCalled();
  });

  it("names every member whose untouched row the rule would reset, flagging those billing never considers", async () => {
    const { tx } = makeTx({ settings: CHOSEN, ...fixtures() });
    const stale = await findStaleNotRequiredRows(tx as never, {
      seasonYear: SEASON,
      yearEndMonth: 3,
      settings: CHOSEN as never,
      listSettings: NOT_CHOSEN,
      today: TODAY,
    });
    expect(
      stale.map(({ memberId, name, inBillingPopulation }) => ({ memberId, name, inBillingPopulation })),
    ).toEqual([
      { memberId: "archived", name: "Ada Archived", inBillingPopulation: false },
      { memberId: "inactive", name: "Ivan Idle", inBillingPopulation: false },
      { memberId: "youth", name: "Yara Young", inBillingPopulation: true },
    ]);
  });

  // Owner decision 22 Nov 2026 (#5190 comment 7070827526): a noted row shows
  // billing's status, so the preview names the status the members list shows.
  it("states each row's members-list status and note, from the lists' own helpers", async () => {
    const { tx } = makeTx({ settings: NOT_CHOSEN, ...fixtures() });
    const stale = await findStaleNotRequiredRows(tx as never, {
      seasonYear: SEASON,
      yearEndMonth: 3,
      settings: CHOSEN as never,
      listSettings: NOT_CHOSEN,
      today: TODAY,
    });
    const listed = Object.fromEntries(
      stale.map((row) => [row.memberId, { status: row.listStatus, note: row.listNote }]),
    );
    expect(listed).toEqual({
      // Active and owing on billing's side: "Not Invoiced" with the note.
      youth: { status: "NOT_INVOICED", note: NOT_REQUIRED_ROW_BILLING_NOTE },
      // Outside the billing population: no note, so the row's own status.
      archived: { status: "NOT_REQUIRED", note: null },
      inactive: { status: "NOT_REQUIRED", note: null },
    });
    for (const row of stale) {
      expect(row.listStatus).toBe(
        listSubscriptionStatus({
          notRequired: false,
          seasonRowStatus: "NOT_REQUIRED",
          billingNote: row.listNote,
        }),
      );
    }
  });

  // #5451: the preview states how the members list reads each stale row, so it
  // reads an unassigned member's type as the list does: the role's default type
  // as the club saved it. This club saved the reverse of the seeded values.
  it("states an unassigned member's list status by the club's saved role-default type (#5451)", async () => {
    const rows = [row("user"), row("admin")];
    const unassigned = { seasonalMembershipAssignments: [] };
    const members = [
      // Full, a USER's default type, saved as not requiring a subscription; the
      // (mocked) type resolver answers from that same saved row.
      member("user", "NOT_REQUIRED", "ADULT", { role: "USER", ...unassigned }),
      // Admin saved as requiring one.
      member("admin", "REQUIRED", "ADULT", { role: "ADMIN", firstName: "Ada", lastName: "Admin", ...unassigned }),
    ];
    const { tx } = makeTx({ settings: NOT_CHOSEN, rows, members });
    tx.membershipType.findMany.mockResolvedValue([
      { key: "FULL", subscriptionBehavior: "NOT_REQUIRED" },
      { key: "ADMIN", subscriptionBehavior: "REQUIRED" },
    ] as never);

    const stale = await findStaleNotRequiredRows(tx as never, {
      seasonYear: SEASON,
      yearEndMonth: 3,
      settings: CHOSEN as never,
      listSettings: NOT_CHOSEN,
      today: TODAY,
    });
    // The unassigned USER owes nothing, so their saved row is not stale. The
    // unassigned admin owes, and the list already says so with the note; the
    // seeded Admin value would state "NOT_REQUIRED" with no note.
    expect(stale.map(({ memberId, listStatus, listNote }) => ({ memberId, listStatus, listNote }))).toEqual([
      { memberId: "admin", listStatus: "NOT_INVOICED", listNote: NOT_REQUIRED_ROW_BILLING_NOTE },
    ]);
  });

  it("is exactly what saving that rule resets: the preview and the clear-up cannot disagree", async () => {
    const { tx } = makeTx({ settings: CHOSEN, ...fixtures() });
    const previewed = await findStaleNotRequiredRows(tx as never, {
      seasonYear: SEASON,
      yearEndMonth: 3,
      settings: CHOSEN as never,
      listSettings: CHOSEN as never,
      today: TODAY,
    });
    const cleared = await clearUp(tx);
    expect(cleared.clearedMemberIds).toEqual(previewed.map((stale) => stale.memberId).sort());
    expect(cleared.clearedCount).toBe(previewed.length);
  });
});
