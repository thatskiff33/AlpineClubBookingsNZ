import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: vi.fn(),
  },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const mockRequireActiveSessionUser = vi.fn<(...args: unknown[]) => Promise<Response | null>>(async () => null);
vi.mock("@/lib/session-guards", async () => ({
  requireAdmin: (await import("./helpers/require-admin-mock"))
    .evaluateRequireAdminMock,
  requireActiveSessionUser: (...args: Parameters<typeof mockRequireActiveSessionUser>) => mockRequireActiveSessionUser(...args),
}));

vi.mock("@/lib/logger", () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { RECORD_CONTENDED_MESSAGE } from "@/lib/transaction-contended-response";
import { DELETE } from "@/app/api/admin/members/[id]/dependents/[dependentId]/route";

type MockMember = {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  ageTier: "INFANT" | "CHILD" | "YOUTH" | "ADULT";
  active: boolean;
  parentMemberId: string | null;
  secondaryParentId: string | null;
  inheritParentEmail: boolean;
  inheritEmailFromId: string | null;
  inheritEmailChoiceId: string | null;
  canLogin: boolean;
  archivedAt: Date | null;
};

const adminSession = { user: { id: "admin-1", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } } as any;

function makeRequest() {
  return new NextRequest("http://localhost/api/admin/members/parent-1/dependents/child-1", {
    method: "DELETE",
  });
}

function makeParent(overrides: Partial<MockMember> = {}): MockMember {
  return {
    id: "parent-1",
    firstName: "Parent",
    lastName: "Member",
    email: "parent@example.com",
    ageTier: "ADULT",
    active: true,
    parentMemberId: null,
    secondaryParentId: null,
    inheritParentEmail: false,
    inheritEmailFromId: null,
    inheritEmailChoiceId: null,
    canLogin: true,
    archivedAt: null,
    ...overrides,
  };
}

function makeDependent(overrides: Partial<MockMember> = {}): MockMember {
  return {
    id: "child-1",
    firstName: "Child",
    lastName: "Member",
    email: "child@example.com",
    ageTier: "CHILD",
    active: true,
    parentMemberId: "parent-1",
    secondaryParentId: null,
    inheritParentEmail: true,
    inheritEmailFromId: "parent-1",
    inheritEmailChoiceId: "parent-1",
    canLogin: false,
    archivedAt: null,
    ...overrides,
  };
}

function setupTransaction(members: MockMember[]) {
  const membersById = new Map(members.map((member) => [member.id, member]));

  const tx = {
    member: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const member = membersById.get(where.id);
        if (!member) return null;
        // The route selects the parent RELATIONS, not just the columns, so the
        // stub has to project them — derived from the columns rather than
        // hand-set on each fixture, so a fixture cannot claim a parent link in
        // one place and deny it in the other. Without this the route saw
        // `secondaryParent: undefined` for a member that plainly had one and
        // silently took the "no remaining parent" branch.
        const relation = (id: string | null) =>
          id ? (membersById.get(id) ?? null) : null;
        return {
          ...member,
          parent: relation(member.parentMemberId),
          secondaryParent: relation(member.secondaryParentId),
        };
      }),
      // #2255: the transitive email resolver re-reads the remaining parent's
      // chain a level at a time. Only the "these ids" shape is issued here.
      findMany: vi.fn(async ({ where }: { where: any }) => {
        if (!where?.id?.in) {
          throw new Error(
            `unexpected member.findMany shape: ${JSON.stringify(where)}`
          );
        }
        const wanted = new Set<string>(where.id.in);
        return members.filter((member) => wanted.has(member.id));
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: any }) => {
        const member = membersById.get(where.id);
        if (!member) return null;
        return { ...member, ...data };
      }),
    },
    auditLog: {
      create: vi.fn(async () => ({})),
    },
    $executeRaw: vi.fn(async () => 1),
  };

  vi.mocked(prisma.$transaction).mockImplementation(async (fn: any) => fn(tx));

  return tx;
}

/** What the one audit row of this unlink says. */
function auditDetails(tx: ReturnType<typeof setupTransaction>) {
  expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
  const [{ data }] = tx.auditLog.create.mock.calls[0] as unknown as [{ data: { details: string } }];
  return JSON.parse(data.details);
}

async function unlinkDependent(parentId = "parent-1", dependentId = "child-1") {
  return DELETE(makeRequest(), {
    params: Promise.resolve({ id: parentId, dependentId }),
  });
}

describe("DELETE /api/admin/members/[id]/dependents/[dependentId]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(auth).mockResolvedValue(adminSession);
    mockRequireActiveSessionUser.mockResolvedValue(null);
  });

  it("removes the parent link and clears inherited email from that parent", async () => {
    const tx = setupTransaction([makeParent(), makeDependent()]);

    const res = await unlinkDependent();

    expect(res.status).toBe(200);
    expect(tx.member.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "child-1" },
        data: expect.objectContaining({
          parentMemberId: null,
          inheritParentEmail: false,
          inheritEmailFromId: null,
        }),
      })
    );
    expect(tx.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: "member.dependent.unlink",
          memberId: "admin-1",
          targetId: "child-1",
        }),
      })
    );
    expect(auditDetails(tx)).toEqual({
      parentMemberId: "parent-1",
      linkType: "PRIMARY",
      promotedSecondaryParent: false,
      clearedEmailInheritance: true,
      nextEmailSourceId: null,
    });
  });

  it("removes a second parent and leaves the first and their email alone", async () => {
    const tx = setupTransaction([
      makeParent(),
      makeParent({ id: "parent-2", email: "parent2@example.com" }),
      makeDependent({ parentMemberId: "parent-2", secondaryParentId: "parent-1", inheritEmailFromId: "parent-2", inheritEmailChoiceId: "parent-2" }),
    ]);

    expect((await unlinkDependent()).status).toBe(200);
    expect(tx.member.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { secondaryParentId: null } })
    );
    expect(auditDetails(tx)).toEqual({
      parentMemberId: "parent-1",
      linkType: "SECONDARY",
      promotedSecondaryParent: false,
      clearedEmailInheritance: false,
      nextEmailSourceId: "parent-2",
    });
  });

  it("writes nothing when the dependant gains another parent while the unlink waits (ALP-1267)", async () => {
    const tx = setupTransaction([
      makeParent(),
      makeParent({ id: "parent-2", email: "parent2@example.com" }),
      makeDependent({ secondaryParentId: "parent-2" }),
    ]);
    const read = tx.member.findUnique.getMockImplementation()!;
    let reads = 0;
    tx.member.findUnique.mockImplementation(async (args) => {
      const member = await read(args);
      // The first read of the dependant is the one made before their row is held.
      return member && args.where.id === "child-1" && ++reads === 1
        ? { ...member, secondaryParentId: null, secondaryParent: null }
        : member;
    });

    const res = await unlinkDependent();

    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/try again/i);
    expect(tx.member.update).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("asks the officer to try again when the wait for another save runs out (ALP-1267)", async () => {
    setupTransaction([makeParent(), makeDependent()]);
    vi.mocked(prisma.$transaction).mockRejectedValueOnce(
      Object.assign(new Error("Transaction already closed"), { code: "P2028" })
    );

    const res = await unlinkDependent();

    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBeTruthy();
    expect((await res.json()).error).toBe(RECORD_CONTENDED_MESSAGE);
  });

  it("keeps manual email inheritance when unlinking the parent", async () => {
    // #2716: a hand-pick is expressed by the CHOICE, which is what the admin
    // member-edit writer actually sets. This fixture used to leave
    // `inheritEmailChoiceId` at its default of "parent-1" while calling itself
    // manual — a state no writer produces, and one that reads as a derived
    // decision naming the very parent being unlinked. The route now asks who
    // the decision named rather than trusting `inheritParentEmail`, which the
    // hand-pick writer never sets, so the fixture has to say what it means.
    const tx = setupTransaction([
      makeParent(),
      makeDependent({
        inheritParentEmail: false,
        inheritEmailFromId: "manual-source",
        inheritEmailChoiceId: "manual-source",
      }),
    ]);

    const res = await unlinkDependent();

    expect(res.status).toBe(200);
    expect(tx.member.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          parentMemberId: null,
        },
      })
    );
  });

  /**
   * #2255. Inheritance is DERIVED from a parent link or chosen by hand, and the
   * unlink route has to tell the two apart. It used to do that by asking
   * whether the stored pointer named this parent or this parent's own source —
   * a one-hop test that made sense only while resolution was one hop.
   *
   * Once resolution walks up the family, a derived pointer routinely names an
   * ancestor two or three hops away, and the one-hop test called it "manual"
   * and left it in place: the member ended up with no parent link at all and a
   * permanent inheritance from someone they were no longer connected to, with
   * the response and audit both reporting `clearedEmailInheritance: false`.
   *
   * The flag `inheritParentEmail` is the provenance record, so that is what
   * decides. These cases pin both halves of it at depth.
   */
  describe("provenance of the stored source at depth (#2255)", () => {
    it("clears a pointer inherited from the GRANDparent, not just the parent", async () => {
      const tx = setupTransaction([
        makeParent({ email: "walk-in-1@no-email.invalid", parentMemberId: "gp-1" }),
        makeParent({ id: "gp-1", email: "gp@example.com" }),
        makeDependent({ inheritEmailFromId: "gp-1" }),
      ]);

      const res = await unlinkDependent();

      expect(res.status).toBe(200);
      expect(tx.member.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            parentMemberId: null,
            inheritParentEmail: false,
            inheritEmailFromId: null,
          }),
        })
      );
      expect((await res.json()).clearedEmailInheritance).toBe(true);
    });

    it("clears a pointer inherited from the GREAT-grandparent", async () => {
      const tx = setupTransaction([
        makeParent({ email: "walk-in-1@no-email.invalid", parentMemberId: "gp-1" }),
        makeParent({
          id: "gp-1",
          email: "walk-in-2@no-email.invalid",
          parentMemberId: "ggp-1",
        }),
        makeParent({ id: "ggp-1", email: "ggp@example.com" }),
        makeDependent({ inheritEmailFromId: "ggp-1" }),
      ]);

      const res = await unlinkDependent();

      expect(res.status).toBe(200);
      expect(tx.member.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            inheritParentEmail: false,
            inheritEmailFromId: null,
          }),
        })
      );
    });

    it("re-resolves onto the REMAINING parent, and no further (#2716)", async () => {
      // Two parents; the primary is unlinked. The secondary can receive mail, so
      // the child's contact of record moves to them.
      const tx = setupTransaction([
        makeParent(),
        makeParent({ id: "parent-2", email: "parent2@example.com" }),
        makeDependent({ secondaryParentId: "parent-2" }),
      ]);

      const res = await unlinkDependent();

      expect(res.status).toBe(200);
      expect(tx.member.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            parentMemberId: "parent-2",
            secondaryParentId: null,
            inheritParentEmail: true,
            inheritEmailFromId: "parent-2",
            inheritEmailChoiceId: "parent-2",
          }),
        })
      );
      expect(auditDetails(tx)).toEqual({
        parentMemberId: "parent-1",
        linkType: "PRIMARY",
        promotedSecondaryParent: true,
        clearedEmailInheritance: true,
        nextEmailSourceId: "parent-2",
      });
    });

    it("clears rather than reaching past a remaining parent with no address", async () => {
      // This USED to fall back onto the secondary parent's own ancestor so the
      // child did not lose club email entirely. #2716 removed that route, so the
      // child is left with nobody — visibly, on the admin "no reachable email
      // address" surface — rather than quietly routed to a grandparent nobody
      // chose.
      const tx = setupTransaction([
        makeParent(),
        makeParent({
          id: "parent-2",
          email: "walk-in-2@no-email.invalid",
          parentMemberId: "gp-2",
        }),
        makeParent({ id: "gp-2", email: "gp2@example.com" }),
        makeDependent({ secondaryParentId: "parent-2" }),
      ]);

      const res = await unlinkDependent();

      expect(res.status).toBe(200);
      expect(tx.member.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            parentMemberId: "parent-2",
            secondaryParentId: null,
            inheritParentEmail: false,
            inheritEmailFromId: null,
            inheritEmailChoiceId: null,
          }),
        })
      );
    });

    it("never stores a CHAINED pointer when the remaining parent themselves inherits", async () => {
      // #2255 (R2), still load-bearing under #2716 and now for a simpler reason.
      // parent-2 inherits from gp-2, so parent-2 is not a mailbox at all — their
      // own `email` column is a stale copy of gp-2's. This route has no
      // validator behind it, so an un-terminal answer would be written straight
      // to the database and break the flat-terminal invariant every reader
      // depends on. The answer is now NOBODY rather than gp-2's own source.
      const tx = setupTransaction([
        makeParent(),
        makeParent({
          id: "parent-2",
          email: "walk-in-2@no-email.invalid",
          inheritEmailFromId: "gp-2",
          inheritEmailChoiceId: "gp-2",
          parentMemberId: "gp-2",
        }),
        makeParent({ id: "gp-2", email: "gp2@example.com" }),
        makeDependent({ secondaryParentId: "parent-2" }),
      ]);

      const res = await unlinkDependent();

      expect(res.status).toBe(200);
      expect(tx.member.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            inheritParentEmail: false,
            inheritEmailFromId: null,
            inheritEmailChoiceId: null,
          }),
        })
      );
    });

    it("still leaves a MANUAL source alone even when it names an ancestor", async () => {
      // The distinguishing case: the stored id is one the derived path could
      // also have produced, but the admin chose it, so unlinking a parent must
      // not touch it. #2716 — the CHOICE is what records that, and it names the
      // grandparent rather than the parent being unlinked. That is now the whole
      // test: the flag is no longer consulted, because the hand-pick writer does
      // not set it.
      const tx = setupTransaction([
        makeParent({ parentMemberId: "gp-1" }),
        makeParent({ id: "gp-1", email: "gp@example.com" }),
        makeDependent({
          inheritParentEmail: false,
          inheritEmailFromId: "gp-1",
          inheritEmailChoiceId: "gp-1",
        }),
      ]);

      const res = await unlinkDependent();

      expect(res.status).toBe(200);
      expect(tx.member.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { parentMemberId: null },
        })
      );
      expect((await res.json()).clearedEmailInheritance).toBe(false);
    });

    it("keeps a hand-picked guardian whose address is temporarily gone", async () => {
      // The regression review caught. A hand-picked guardian whose mailbox has
      // gone away holds a live CHOICE beside a NULL pointer — the ordinary
      // shape after #2716. The route's old test also fired on
      // `inheritEmailChoiceId !== null`, so unlinking a parent re-pointed the
      // child at that parent and silently replaced the admin's guardian: the
      // consent question this feature must not answer by itself.
      const tx = setupTransaction([
        makeParent(),
        makeDependent({
          inheritEmailFromId: null,
          inheritEmailChoiceId: "guardian-1",
        }),
      ]);

      const res = await unlinkDependent();

      expect(res.status).toBe(200);
      expect(tx.member.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { parentMemberId: null },
        })
      );
      expect((await res.json()).clearedEmailInheritance).toBe(false);
    });
  });

  it("rejects removing a link from the wrong parent", async () => {
    const tx = setupTransaction([
      makeParent(),
      makeDependent({ parentMemberId: "other-parent" }),
    ]);

    const res = await unlinkDependent();

    expect(res.status).toBe(422);
    expect((await res.json()).error).toMatch(/not linked/i);
    expect(tx.member.update).not.toHaveBeenCalled();
  });
});
