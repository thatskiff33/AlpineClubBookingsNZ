/**
 * Real-PostgreSQL proof of ALP-1253: a family edit that removes a member at the
 * moment somebody adds them to the same family.
 *
 * The four doors that add a member who may already be in the family (an accepted
 * invitation, a claimed partner invitation, a linked dependant, an approved
 * child request) used an `upsert` with an empty `update`. Prisma runs that as
 * separate reads, so a removal committing between them failed the whole save.
 * Each door is raced against the real family edit in both orders:
 *
 * - the add decides first: it saves, then the removal takes the member out;
 * - the removal runs first: the add waits for it, then puts the member back.
 *   The member had chosen this family for billing, so the edit still has their
 *   own row to update after it removed the membership: an add that waited while
 *   holding that row would be a deadlock.
 *
 * The last cases race the same doors against a deleted family, an edit that
 * swaps two members, and each other, where the wrong row or key order is a
 * deadlock.
 *
 * Only the session is a double. The suite owns and cleans its `race-1253f-`
 * rows on the guarded, disposable loopback PostgreSQL (#1881).
 */
import { NextRequest } from "next/server";
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { issueActionToken } from "@/lib/action-tokens";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { untilBlockedBy, untilBlockedChain } from "./support/race-lock-waits";
import { raceSession } from "./support/race-session-double";
import { gateStatements } from "./support/race-statement-gate";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-1253f-";
const OFFICER = `${PREFIX}officer`;
const PARENT = `${PREFIX}parent`;
const ADULT = `${PREFIX}adult`;
const CHILD = `${PREFIX}child`;
const GROUP = `${PREFIX}group`;
const REQUEST = `${PREFIX}request`;
const owned = { startsWith: PREFIX };

let prisma: PrismaClient;

async function deleteFixtures() {
  await prisma.auditLog.deleteMany({
    where: { OR: [{ memberId: owned }, { actorMemberId: owned }, { subjectMemberId: owned }, { targetId: owned }] },
  });
  await prisma.emailLog.deleteMany({ where: { to: owned } });
  await prisma.familyGroup.deleteMany({ where: { id: GROUP } });
  await prisma.memberAccessRole.deleteMany({ where: { memberId: owned } });
  await prisma.member.updateMany({ where: { id: owned }, data: { parentMemberId: null, inheritEmailFromId: null, inheritEmailChoiceId: null } });
  await prisma.member.deleteMany({ where: { id: owned } });
}

async function seedFamily() {
  const member = (id: string, ageTier: "ADULT" | "CHILD") =>
    prisma.member.create({
      data: {
        id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Family", lastName: id.replace(PREFIX, ""),
        ageTier, active: true, canLogin: ageTier === "ADULT",
      },
      select: { id: true },
    });
  await member(OFFICER, "ADULT");
  await prisma.memberAccessRole.create({ data: { memberId: OFFICER, role: "ADMIN" } });
  await member(PARENT, "ADULT");
  await member(ADULT, "ADULT");
  await member(CHILD, "CHILD");
  await prisma.familyGroup.create({ data: { id: GROUP, name: "Race 1253" }, select: { id: true } });
  await prisma.familyGroupMember.createMany({
    data: [PARENT, ADULT, CHILD].map((memberId) => ({ familyGroupId: GROUP, memberId })),
  });
  await prisma.member.updateMany({ where: { id: { in: [ADULT, CHILD] } }, data: { billingFamilyGroupId: GROUP } });
}

/** The doors that add a member to a family. Each resolves once the save has committed. */
const DOORS: Array<{ door: string; memberId: string; prepare: () => Promise<() => Promise<unknown>> }> = [
  {
    door: "an accepted invitation",
    memberId: ADULT,
    prepare: async () => {
      await prisma.familyGroupJoinRequest.create({
        data: { id: REQUEST, familyGroupId: GROUP, requesterId: PARENT, type: "ADULT_INVITE", invitedMemberId: ADULT },
        select: { id: true },
      });
      const { PUT } = await import("@/app/api/members/family/invitations/route");
      return async () => {
        raceSession.current = { user: { id: ADULT, role: "USER", accessRoles: [], canLogin: true } };
        const answered = PUT(new NextRequest("http://localhost/api/members/family/invitations", {
          method: "PUT", body: JSON.stringify({ invitationId: REQUEST, action: "accept" }), headers: { "content-type": "application/json" },
        }));
        const response = await answered;
        expect(response.status, await response.clone().text()).toBe(200);
        expect(await requestStatus()).toBe("APPROVED");
      };
    },
  },
  {
    door: "a claimed partner invitation",
    memberId: ADULT,
    prepare: async () => {
      const claim = await preparePartnerClaim();
      return async () => {
        expect(await claim()).toMatchObject({ ok: true });
      };
    },
  },
  {
    door: "a linked dependant",
    memberId: CHILD,
    prepare: async () => {
      return async () => {
        expect(await linkToParent(CHILD, { inheritEmail: false })).toBeLessThan(300);
        expect(await prisma.member.findUniqueOrThrow({ where: { id: CHILD }, select: { parentMemberId: true } })).toEqual({ parentMemberId: PARENT });
      };
    },
  },
  {
    door: "an approved child request",
    memberId: CHILD,
    prepare: async () => {
      await prisma.familyGroupJoinRequest.create({
        data: { id: REQUEST, familyGroupId: GROUP, requesterId: PARENT, type: "CHILD_REQUEST", childFirstName: "Family", childLastName: "child" },
        select: { id: true },
      });
      const { reviewAdminFamilyGroupRequest } = await import("@/lib/admin-family-group-requests-service");
      return async () => {
        const answer = await reviewAdminFamilyGroupRequest({
          adminMemberId: OFFICER,
          data: { requestId: REQUEST, action: "approve", linkedMemberId: CHILD, inheritEmailFromId: "", notifyMember: false },
        });
        expect(answer.init?.status ?? 200, JSON.stringify(answer.body)).toBe(200);
        expect(await requestStatus()).toBe("APPROVED");
      };
    },
  },
];

const OFFICER_SESSION = { user: { id: OFFICER, role: "ADMIN" } };

async function requestStatus() {
  return (await prisma.familyGroupJoinRequest.findUniqueOrThrow({ where: { id: REQUEST }, select: { status: true } })).status;
}

/** A partner invitation from the parent to the adult, ready to claim. */
async function preparePartnerClaim({ createPartnerLink = false } = {}) {
  const issued = issueActionToken();
  await prisma.partnerInviteToken.create({
    data: {
      tokenHash: issued.tokenHash, familyGroupId: GROUP, invitedEmail: `${ADULT}@example.invalid`, createdById: PARENT,
      expiresAt: new Date("2026-08-01T00:00:00.000Z"), createPartnerLink,
    },
  });
  const { claimPartnerInviteToken } = await import("@/lib/partner-invite-token");
  return () => claimPartnerInviteToken({ rawToken: issued.token, memberId: ADULT });
}

/** The officer links `memberId` as the parent's dependant and adds them to the family. */
async function linkToParent(memberId: string, { inheritEmail }: { inheritEmail: boolean }) {
  const { POST } = await import("@/app/api/admin/members/[id]/dependents/link/route");
  raceSession.current = OFFICER_SESSION;
  const response = await POST(new NextRequest(`http://localhost/api/admin/members/${PARENT}/dependents/link`, {
    method: "POST", body: JSON.stringify({ memberId, addToFamilyGroupIds: [GROUP], inheritEmail, disableLogin: false }),
    headers: { "content-type": "application/json" },
  }), { params: Promise.resolve({ id: PARENT }) });
  return response.status;
}

/** The officer deletes the family: the real admin delete. */
async function deleteFamily() {
  const { DELETE } = await import("@/app/api/admin/family-groups/[id]/route");
  raceSession.current = OFFICER_SESSION;
  const response = await DELETE(new NextRequest(`http://localhost/api/admin/family-groups/${GROUP}`, { method: "DELETE" }), {
    params: Promise.resolve({ id: GROUP }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
}

/** The officer saves the family without `memberId`. */
const removeFromFamily = (memberId: string) => saveFamily([PARENT, ADULT, CHILD].filter((id) => id !== memberId));

/** The officer saves the family with exactly these members: the real admin edit. */
async function saveFamily(memberIds: string[], expectedStatus = 200) {
  const { PUT } = await import("@/app/api/admin/family-groups/[id]/route");
  raceSession.current = OFFICER_SESSION;
  const response = await PUT(new NextRequest(`http://localhost/api/admin/family-groups/${GROUP}`, {
    method: "PUT", body: JSON.stringify({ memberIds }),
    headers: { "content-type": "application/json" },
  }), { params: Promise.resolve({ id: GROUP }) });
  expect(response.status, await response.clone().text()).toBe(expectedStatus);
}

async function inFamily(memberId: string) {
  return (await prisma.familyGroupMember.count({ where: { familyGroupId: GROUP, memberId } })) === 1;
}

async function billingFamily(memberId: string) {
  return (await prisma.member.findUniqueOrThrow({ where: { id: memberId }, select: { billingFamilyGroupId: true } })).billingFamilyGroupId;
}

/** The family's own fee is billed to `memberId`: the group row then points at a membership. */
async function billThrough(memberId: string) {
  const membership = { familyGroupId_memberId: { familyGroupId: GROUP, memberId } };
  await prisma.familyGroup.update({ where: { id: GROUP }, data: { billingMembership: { connect: membership } }, select: { id: true } });
}

/** The outcome of a promise whose rejection may land before it is awaited. */
const settled = (work: Promise<unknown>) => work.then(() => "saved", (error: unknown) => error);

(RUN ? describe : describe.skip)("adding a member while a family edit removes them — real PostgreSQL (ALP-1253)", () => {
  let gates: ReturnType<typeof gateStatements>;

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Family membership removal race");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
  });

  beforeEach(async () => {
    await deleteFixtures();
    await seedFamily();
    gates = gateStatements();
  });

  afterEach(() => {
    gates.restore();
    raceSession.current = null;
  });

  afterAll(async () => {
    if (prisma) await deleteFixtures();
  });

  it.each(DOORS)("$door decides first, the removal commits before it saves: it still saves, and the member is out", async ({ memberId, prepare }) => {
    const add = await prepare();
    const decided = gates.hold("after", ({ text, values }) =>
      text.includes('"FamilyGroupMember"') && values.includes(GROUP) && values.includes(memberId));
    const added = settled(add());
    await decided.reached;

    await removeFromFamily(memberId);
    decided.release();

    expect(await added).toBe("saved");
    expect(await inFamily(memberId)).toBe(false);
    expect(await billingFamily(memberId)).toBeNull();
  });

  it.each(DOORS)("the removal runs first, $door waits for it: both save, and the member is back in the family", async ({ memberId, prepare }) => {
    const add = await prepare();
    const removing = gates.hold("after", ({ text, values }) =>
      text.startsWith("DELETE") && text.includes('"FamilyGroupMember"') && values.includes(memberId));
    const removed = settled(removeFromFamily(memberId));
    const removalPid = await removing.reached;

    const added = settled(add());
    await Promise.race([
      untilBlockedBy(prisma, [removalPid]),
      added.then((early) => { throw new Error(`the add did not wait for the removal: ${String(early)}`); }),
    ]);
    removing.release();

    expect(await removed).toBe("saved");
    expect(await added).toBe("saved");
    expect(await inFamily(memberId)).toBe(true);
    // The removal still cleared the member's billing choice; being added back does not restore it.
    expect(await billingFamily(memberId)).toBeNull();
  });

  /** Waits until something is queued behind `pid`, failing at once if `work` ends instead. */
  const waitsBehind = (pid: number, work: Promise<unknown>) => Promise.race([
    untilBlockedBy(prisma, [pid]),
    work.then((early) => { throw new Error(`nothing waited: ${String(early)}`); }),
  ]);

  it("a partner claim decides first, the family is deleted meanwhile: both save, and the family is gone", async () => {
    await billThrough(PARENT);
    const claim = await preparePartnerClaim();
    const consumed = gates.hold("after", ({ text }) => text.startsWith("UPDATE") && text.includes('"PartnerInviteToken"'));
    const claimed = settled(claim().then((answer) => expect(answer).toMatchObject({ ok: true })));
    const claimPid = await consumed.reached;

    const deleted = settled(deleteFamily());
    await waitsBehind(claimPid, deleted);
    consumed.release();

    expect(await claimed).toBe("saved");
    expect(await deleted).toBe("saved");
    expect(await prisma.familyGroup.count({ where: { id: GROUP } })).toBe(0);
  });

  it("the family is deleted first, a partner claim waits for it: the claim is refused and nothing is left behind", async () => {
    const claim = await preparePartnerClaim();
    // The delete is one statement, so it is stopped part way by a row it clears: the child's billing family.
    const held = gates.hold("after", ({ text }) => text.includes("FOR UPDATE") && text.includes('"Member"'));
    const holder = settled(prisma.$transaction((tx) => tx.$queryRaw`SELECT "id" FROM "Member" WHERE "id" = ${CHILD} FOR UPDATE`));
    const holderPid = await held.reached;
    const deleted = settled(deleteFamily());
    await waitsBehind(holderPid, deleted);

    const claimed = claim();
    await Promise.race([
      untilBlockedChain(prisma, holderPid, 2),
      claimed.then((early) => { throw new Error(`the claim did not wait: ${JSON.stringify(early)}`); }),
    ]);
    held.release();

    expect(await holder).toBe("saved");
    expect(await deleted).toBe("saved");
    expect(await claimed).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/family group is not available/) });
    expect(await inFamily(ADULT)).toBe(false);
  });

  it("a member already in the family claims, and it is deleted before the invitation is spent: the claim says the family is gone", async () => {
    const claim = await preparePartnerClaim();
    const joined = gates.hold("after", ({ text, values }) =>
      text.startsWith("INSERT") && text.includes('"FamilyGroupMember"') && values.includes(ADULT));
    const claimed = claim();
    await joined.reached;

    await deleteFamily();
    joined.release();

    expect(await claimed).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/family group is not available/) });
  });

  it("an edit that swaps two members joins one first, the family is deleted meanwhile: both save, and the family is gone", async () => {
    await prisma.familyGroupMember.deleteMany({ where: { memberId: ADULT } });
    const joined = gates.hold("after", ({ text, values }) =>
      text.startsWith("INSERT") && text.includes('"FamilyGroupMember"') && values.includes(ADULT));
    const edited = settled(saveFamily([PARENT, ADULT]));
    const editPid = await joined.reached;

    const deleted = settled(deleteFamily());
    await waitsBehind(editPid, deleted);
    joined.release();

    expect(await edited).toBe("saved");
    expect(await deleted).toBe("saved");
    expect(await prisma.familyGroup.count({ where: { id: GROUP } })).toBe(0);
  });

  it("the family is deleted while an edit is about to save: the edit is told it is gone", async () => {
    const saving = gates.hold("before", ({ text }) => text.startsWith("UPDATE") && text.includes('"FamilyGroup"'));
    const edited = settled(saveFamily([PARENT, ADULT], 404));
    await saving.reached;
    await deleteFamily();
    saving.release();
    expect(await edited).toBe("saved");
  });

  it("two edits at once each swap somebody in for the member the family is billed to: both save, and that member is out", async () => {
    await prisma.familyGroupMember.deleteMany({ where: { memberId: ADULT } });
    await billThrough(CHILD);
    const joined = gates.hold("after", ({ text, values }) =>
      text.startsWith("INSERT") && text.includes('"FamilyGroupMember"') && values.includes(ADULT));
    const first = settled(saveFamily([PARENT, ADULT]));
    const firstPid = await joined.reached;

    const second = settled(saveFamily([PARENT, OFFICER]));
    await waitsBehind(firstPid, second);
    joined.release();

    expect(await first).toBe("saved");
    expect(await second).toBe("saved");
    expect(await inFamily(CHILD)).toBe(false);
    expect(await inFamily(ADULT)).toBe(true);
    expect(await inFamily(OFFICER)).toBe(true);
  });

  it("a dependant link moves on the email of someone billed through a family being deleted: both save, and nothing points at the family", async () => {
    await prisma.familyGroupMember.deleteMany({ where: { memberId: ADULT } });
    await prisma.member.update({
      where: { id: CHILD }, data: { inheritParentEmail: true, inheritEmailFromId: ADULT, inheritEmailChoiceId: ADULT }, select: { id: true },
    });
    // Not in the family, so not billed through it: the child is the only row the link and the delete both write.
    await prisma.member.update({ where: { id: ADULT }, data: { billingFamilyGroupId: null }, select: { id: true } });
    const joined = gates.hold("after", ({ text, values }) =>
      text.startsWith("INSERT") && text.includes('"FamilyGroupMember"') && values.includes(ADULT));
    const linked = linkToParent(ADULT, { inheritEmail: true });
    const linkPid = await joined.reached;

    const deleted = settled(deleteFamily());
    await waitsBehind(linkPid, deleted);
    joined.release();

    expect(await linked).toBeLessThan(300);
    expect(await deleted).toBe("saved");
    expect(await prisma.familyGroupMember.count({ where: { familyGroupId: GROUP } })).toBe(0);
    expect(await billingFamily(CHILD)).toBeNull();
    // The link moved the child's email on, which is the write that met the delete's.
    expect(await prisma.member.findUniqueOrThrow({ where: { id: CHILD }, select: { inheritEmailFromId: true } })).not.toEqual({ inheritEmailFromId: ADULT });
  });

  it("two claims of one invitation at once: one saves, the other is told it was used", async () => {
    await prisma.familyGroupMember.deleteMany({ where: { memberId: ADULT } });
    const claim = await preparePartnerClaim();
    const joined = gates.hold("after", ({ text, values }) =>
      text.startsWith("INSERT") && text.includes('"FamilyGroupMember"') && values.includes(ADULT));
    const first = claim();
    const firstPid = await joined.reached;
    const second = claim();
    await waitsBehind(firstPid, second);
    joined.release();

    expect(await first).toMatchObject({ ok: true, alreadyMember: false });
    expect(await second).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/already been used/) });
    expect(await inFamily(ADULT)).toBe(true);
  });

  it("a dependant link adds a member while an edit swaps them in for someone who gets their email: both save", async () => {
    await prisma.familyGroupMember.deleteMany({ where: { memberId: ADULT } });
    await prisma.member.update({
      where: { id: CHILD }, data: { inheritParentEmail: true, inheritEmailFromId: ADULT, inheritEmailChoiceId: ADULT }, select: { id: true },
    });
    const joined = gates.hold("after", ({ text, values }) =>
      text.startsWith("INSERT") && text.includes('"FamilyGroupMember"') && values.includes(ADULT));
    const linked = linkToParent(ADULT, { inheritEmail: true });
    const linkPid = await joined.reached;

    const edited = settled(saveFamily([PARENT, ADULT]));
    await waitsBehind(linkPid, edited);
    joined.release();

    expect(await linked).toBeLessThan(300);
    expect(await edited).toBe("saved");
    expect(await inFamily(ADULT)).toBe(true);
    expect(await inFamily(CHILD)).toBe(false);
    expect(await billingFamily(CHILD)).toBeNull();
    // The link moved the child's email on, which is the write that met the edit's.
    expect(await prisma.member.findUniqueOrThrow({ where: { id: CHILD }, select: { inheritEmailFromId: true } })).not.toEqual({ inheritEmailFromId: ADULT });
  });

  it("a partner claim joins first, a dependant link of the same two waits: the claim saves and the link is refused", async () => {
    await prisma.familyGroupMember.deleteMany({ where: { memberId: ADULT } });
    const claim = await preparePartnerClaim({ createPartnerLink: true });
    const joined = gates.hold("after", ({ text, values }) =>
      text.startsWith("INSERT") && text.includes('"FamilyGroupMember"') && values.includes(ADULT));
    const claimed = claim();
    const claimPid = await joined.reached;

    const linked = linkToParent(ADULT, { inheritEmail: false });
    await waitsBehind(claimPid, linked);
    joined.release();

    expect(await claimed).toMatchObject({ ok: true });
    const status = await linked;
    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
    expect(await inFamily(ADULT)).toBe(true);
    expect(await prisma.memberPartnerLink.count({ where: { OR: [{ memberAId: ADULT }, { memberBId: ADULT }] } })).toBe(1);
  });

  it("a dependant link joins first, a partner claim of the same two waits: both save, without a partner link", async () => {
    await prisma.familyGroupMember.deleteMany({ where: { memberId: ADULT } });
    const claim = await preparePartnerClaim({ createPartnerLink: true });
    const joined = gates.hold("after", ({ text, values }) =>
      text.startsWith("INSERT") && text.includes('"FamilyGroupMember"') && values.includes(ADULT));
    const linked = linkToParent(ADULT, { inheritEmail: false });
    const linkPid = await joined.reached;

    const claimed = claim();
    await waitsBehind(linkPid, claimed);
    joined.release();

    expect(await linked).toBeLessThan(300);
    expect(await claimed).toMatchObject({ ok: true });
    expect(await inFamily(ADULT)).toBe(true);
    expect(await prisma.memberPartnerLink.count({ where: { OR: [{ memberAId: ADULT }, { memberBId: ADULT }] } })).toBe(0);
  });
});
