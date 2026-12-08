/**
 * #5476 (ALP-731): the managed contact-group sync groups members by their
 * subscription category, run against the stateful Xero fake
 * (`src/test/providers/xero-fake.ts`) behind the real client seam, so every
 * call goes through `callXeroApi` and its retry wrapper. The ledger and the
 * member rows are held in memory; no live provider and no database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { XeroClient } from "xero-node";
import { XeroFake } from "@/test/providers/xero-fake";
import { xeroTransport } from "@/test/providers/xero-transport";

type Operation = { id: string; idempotencyKey: string; status: "RUNNING" | "SUCCEEDED" | "FAILED"; requestPayload: Record<string, unknown> };

const mocks = vi.hoisted(() => {
  const state = {
    members: new Map<string, { id: string; ageTier: "ADULT" | "YOUTH"; firstName: string; lastName: string; xeroContactId: string | null }>(),
    /** Current-season category per member; absent means no assignment. */
    categories: new Map<string, string | null>(),
    operations: [] as Operation[],
    /** The stored category mappings `loadXeroGroupingContext` reads. */
    mappingRows: [] as Array<{ subscriptionCategoryId: string; groupId: string; groupName: null; subscriptionCategory: { isBuiltIn: boolean } }>,
  };
  const prisma = {
    xeroGroupingSettings: { findUnique: vi.fn(async () => null) },
    xeroContactGroupRule: { findMany: vi.fn(async () => []) },
    xeroSubscriptionCategoryGroup: { findMany: vi.fn(async () => state.mappingRows) },
    member: { findUnique: vi.fn(async ({ where }: { where: { id: string } }) => state.members.get(where.id) ?? null) },
    seasonalMembershipAssignment: {
      findMany: vi.fn(async ({ where }: { where: { memberId: { in: string[] } } }) =>
        where.memberId.in
          .filter((memberId) => state.categories.has(memberId))
          .map((memberId) => ({ memberId, subscriptionCategoryId: state.categories.get(memberId) ?? null })),
      ),
    },
  };
  return { state, prisma };
});
const state = mocks.state;

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/xero-api-usage", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-usage")),
  recordXeroApiUsage: vi.fn(async () => undefined),
  xeroDailyBudgetAllowsDeferrableCall: vi.fn(async () => true),
}));
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("@/lib/financial-year-server", () => ({ refreshFinancialYearConfig: vi.fn(async () => 3) }));
vi.mock("@/lib/club-time-zone-runtime", () => ({ readClubTimeZoneOutsideRequest: async () => "Pacific/Auckland" }));
// The type axis resolves every member to no membership type, so only tier rules match.
vi.mock("@/lib/membership-type-policy", () => ({
  resolveMembershipTypePolicyForMember: vi.fn(async () => null),
  resolveMembershipTypePoliciesForMembers: vi.fn(async () => new Map()),
}));
vi.mock("@/lib/xero-sync", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-sync")),
  startXeroSyncOperation: vi.fn(async (input: { idempotencyKey: string; requestPayload: Record<string, unknown> }) => {
    const operation: Operation = { id: `op_${state.operations.length + 1}`, idempotencyKey: input.idempotencyKey, status: "RUNNING", requestPayload: input.requestPayload };
    state.operations.push(operation);
    return operation;
  }),
  failXeroSyncOperation: vi.fn(async (operation: Operation) => {
    operation.status = "FAILED";
  }),
}));
vi.mock("@/lib/xero-contact-create-recovery", () => ({
  completeMemberContactOperation: vi.fn(async (_memberId: string, _contactId: string, operation: Operation) => {
    operation.status = "SUCCEEDED";
  }),
}));
vi.mock("@/lib/xero-contact-cache", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-contact-cache")),
  refreshXeroContactCachesFromContact: vi.fn(async () => undefined),
}));

const { setXeroClientForTests, resetXeroClientForTests } = await import("@/lib/xero-test-client-override");
const { resetXeroRateLimitStateForTests } = await import("@/lib/xero-api-client");
const { buildXeroIdempotencyKey, buildXeroPayloadHash } = await import("@/lib/xero-sync");
const { reconcileMembersXeroContactGroups, syncManagedXeroContactGroupForMember } = await import("@/lib/xero-contact-groups");
type Context = import("@/lib/xero-member-grouping").XeroGroupingContext;
type ActiveContext = import("@/lib/xero-member-grouping").ActiveXeroGroupingContext;
type Rule = import("@/lib/xero-member-grouping").XeroGroupingRule;

type Api = XeroClient["accountingApi"];
let fake: XeroFake;
let session: ReturnType<typeof xeroTransport>;
let after: Partial<Record<keyof Api, () => void>>;
let calls: string[];
let groups: Record<"couple" | "family" | "single" | "adults" | "byHand", string>;

const member = (id: string, contactId: string | null, ageTier: "ADULT" | "YOUTH" = "ADULT") =>
  state.members.set(id, { id, ageTier, firstName: "Test", lastName: id, xeroContactId: contactId });
const groupsOf = (contactId: string) =>
  fake.snapshot().contactGroups.filter((group) => group.contactIDs.includes(contactId)).map((group) => group.name).sort();
const byCategory = (mappings: Array<[categoryId: string, groupId: string, individual?: boolean]>): ActiveContext => ({
  mode: "NONE",
  activeRules: [],
  categoryMappings: mappings.map(([subscriptionCategoryId, groupId, individual]) => ({
    subscriptionCategoryId, groupId, groupName: null, isIndividual: individual ?? false,
  })),
  yearEndMonth: 3,
});
const sync = (memberId: string, context: Context) => syncManagedXeroContactGroupForMember(memberId, { context });

let contactA: string;

beforeEach(() => {
  vi.stubEnv("APP_ENVIRONMENT_ROLE", "non-production");
  fake = new XeroFake();
  session = xeroTransport(fake);
  after = {};
  calls = [];
  // Records each call and runs an optional hook once the fake has answered.
  const accountingApi = new Proxy(session.xero.accountingApi, {
    get(target, property, receiver) {
      const original = Reflect.get(target, property, receiver) as unknown;
      if (typeof original !== "function") return original;
      return async (...args: unknown[]) => {
        calls.push(String(property));
        const result = await (original as (...sent: unknown[]) => Promise<unknown>).apply(target, args);
        const hook = after[property as keyof Api];
        if (hook) {
          delete after[property as keyof Api];
          hook();
        }
        return result;
      };
    },
  });
  setXeroClientForTests({ tenantId: session.tenantId, xero: { accountingApi } as XeroClient });
  groups = {
    couple: fake.createContactGroup("Couples").contactGroupID,
    family: fake.createContactGroup("Families").contactGroupID,
    single: fake.createContactGroup("Singles").contactGroupID,
    adults: fake.createContactGroup("Adults").contactGroupID,
    byHand: fake.createContactGroup("Committee").contactGroupID,
  };
  contactA = fake.createContact("contact-a", "member-a").contactID;
  state.members.clear();
  state.categories.clear();
  state.operations = [];
  state.mappingRows = [];
  member("member-a", contactA);
});
afterEach(() => {
  resetXeroClientForTests();
  resetXeroRateLimitStateForTests();
  vi.unstubAllEnvs();
});

const mapped = () => byCategory([["cat-couple", groups.couple], ["cat-family", groups.family], ["cat-individual", groups.single, true]]);

describe("grouping Xero contacts by subscription category (#5476)", () => {
  it("moves a member from the old category's group to the new one, leaving groups the club made by hand", async () => {
    fake.addContactsToGroup("seed", groups.couple, [contactA]);
    fake.addContactsToGroup("seed-hand", groups.byHand, [contactA]);
    state.categories.set("member-a", "cat-family");

    const result = await sync("member-a", mapped());

    expect(groupsOf(contactA)).toEqual(["Committee", "Families"]);
    expect(result.addedGroupIds).toEqual([groups.family]);
    expect(result.removedGroupIds).toEqual([groups.couple]);
    expect(state.operations.map((operation) => operation.status)).toEqual(["SUCCEEDED"]);
  });

  it("places a member with no current-season assignment in the Individual group", async () => {
    await sync("member-a", mapped());
    expect(groupsOf(contactA)).toEqual(["Singles"]);
  });

  it("takes a member whose category has no group out of every mapped group and adds none", async () => {
    fake.addContactsToGroup("seed", groups.couple, [contactA]);
    fake.addContactsToGroup("seed-hand", groups.byHand, [contactA]);
    state.categories.set("member-a", "cat-unmapped");

    const result = await sync("member-a", mapped());

    expect(groupsOf(contactA)).toEqual(["Committee"]);
    expect(result.expectedCategoryGroup).toBeNull();
  });

  it("is a no-op on a second run: no write, no ledger row", async () => {
    state.categories.set("member-a", "cat-couple");
    await sync("member-a", mapped());
    calls = [];

    const again = await sync("member-a", mapped());

    expect(again.addedGroupIds).toEqual([]);
    expect(calls).toEqual(["getContact"]);
    expect(state.operations).toHaveLength(1);
  });

  it("groups on both axes at once, each add under its own key", async () => {
    const adults: Rule = { membershipTypeId: null, ageTiers: ["ADULT"], kind: "MANAGED", groupId: groups.adults, groupName: "Adults", sortOrder: 0 };
    state.categories.set("member-a", "cat-couple");

    const result = await sync("member-a", { ...mapped(), mode: "MEMBERSHIP_TYPE_AND_AGE", activeRules: [adults] });

    expect(groupsOf(contactA)).toEqual(["Adults", "Couples"]);
    expect(result.addedGroupIds).toEqual([groups.adults, groups.couple]);
    expect(state.operations[0]?.requestPayload).toMatchObject({
      plannedAddGroupId: groups.adults,
      plannedCategoryAddGroupId: groups.couple,
    });
  });

  it("retries an add whose reply was lost under the same key, so Xero applies it once", async () => {
    session.failAfterApply("createContactGroupContacts", { statusCode: 503, headers: { "retry-after": "0" } });
    state.categories.set("member-a", "cat-couple");

    await sync("member-a", mapped());

    expect(calls.filter((call) => call === "createContactGroupContacts")).toHaveLength(2);
    expect(fake.snapshot().contactGroups.find((group) => group.contactGroupID === groups.couple)?.contactIDs).toEqual([contactA]);
    expect(state.operations.map((operation) => operation.status)).toEqual(["SUCCEEDED"]);
  });

  it("counts a remove Xero answers 404 as already absent, not as a removal", async () => {
    fake.addContactsToGroup("seed", groups.couple, [contactA]);
    state.categories.set("member-a", "cat-family");
    // Someone takes the contact out of the group in Xero after the app read it.
    after.getContact = () => fake.removeContactFromGroup(groups.couple, contactA);

    const result = await sync("member-a", mapped());

    expect(result.removedGroupIds).toEqual([]);
    expect(result.alreadyAbsentGroupIds).toEqual([groups.couple]);
    expect(state.operations.map((operation) => operation.status)).toEqual(["SUCCEEDED"]);
  });

  it("ledgers an add to a group deleted in Xero as a failure and rethrows it", async () => {
    fake.deleteContactGroup(groups.couple);
    state.categories.set("member-a", "cat-couple");

    await expect(sync("member-a", mapped())).rejects.toBeDefined();

    expect(state.operations.map((operation) => operation.status)).toEqual(["FAILED"]);
    expect(groupsOf(contactA)).toEqual([]);
  });

  it("stops a batch at Xero's daily limit and reports it", async () => {
    const contactB = fake.createContact("contact-b", "member-b").contactID;
    member("member-b", contactB);
    state.mappingRows = [{ subscriptionCategoryId: "cat-individual", groupId: groups.single, groupName: null, subscriptionCategory: { isBuiltIn: true } }];
    session.failNext({ statusCode: 429, headers: { "retry-after": "60", "x-rate-limit-problem": "day" } });

    const result = await reconcileMembersXeroContactGroups(["member-a", "member-b"]);

    expect(result).toEqual({ processed: 0, failed: 0, haltedByDailyLimit: true });
    expect(groupsOf(contactA)).toEqual([]);
    expect(groupsOf(contactB)).toEqual([]);
  });

  it("with no category mapped, writes the ledger payload and key it always has", async () => {
    const adults: Rule = { membershipTypeId: null, ageTiers: ["ADULT"], kind: "MANAGED", groupId: groups.adults, groupName: "Adults", sortOrder: 0 };
    const context: Context = { mode: "MEMBERSHIP_TYPE_AND_AGE", activeRules: [adults], categoryMappings: [], yearEndMonth: 3 };
    fake.addContactsToGroup("seed-hand", groups.byHand, [contactA]);

    await sync("member-a", context);

    // The pre-#5476 payload, composed field by field as that code did.
    const legacyPayload = {
      memberId: "member-a",
      memberName: "Test member-a",
      mode: "MEMBERSHIP_TYPE_AND_AGE",
      ageTier: "ADULT",
      xeroContactId: contactA,
      managedGroup: { id: groups.adults, name: "Adults" },
      acceptedGroupIds: [groups.adults],
      managedUniverse: [groups.adults],
      plannedAddGroupId: groups.adults,
      plannedRemoveGroupIds: [],
      currentGroups: [{ id: groups.byHand, name: "Committee" }],
    };
    const operation = state.operations[0]!;
    expect(operation.idempotencyKey).toBe(
      buildXeroIdempotencyKey("member", "member-a", "managed-contact-group", buildXeroPayloadHash(legacyPayload), "v2"),
    );
    // The stored copy drops only the composed name (INV-PRIV-011).
    const stored: Record<string, unknown> = { ...legacyPayload };
    delete stored.memberName;
    expect(operation.requestPayload).toEqual(stored);
  });
});
