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
 * - the add decides first: the removal waits for it, then takes the member out;
 * - the removal runs first: the add waits for it, then puts the member back.
 *   The member had chosen this family for billing, so the edit still has their
 *   own row to update after it removed the membership: an add that waited while
 *   holding that row would be a deadlock.
 *
 * The last cases race the same doors against a deleted family, an edit that
 * swaps two members, and each other, where the wrong row or key order is a
 * deadlock. So do the four writers that take a member out of EVERY family,
 * when the family is billed to that member; a merge of that member is raced
 * against the one of them that shares no lock key with it.
 *
 * ALP-1279: a member who is cancelled, deactivated, deleted or archived while
 * they join must end up out of the family in either order, and a refused join
 * spends no invitation and approves no request.
 *
 * ALP-1267: an officer who unlinks a dependant, or gives one their own email,
 * writes that dependant's `Member` row while those same writers hold the
 * family's row or a parent's. Both save in either order. ALP-1306: so does one
 * who links a dependant to a second parent and says nothing about email.
 *
 * Only the session is a double. The suite owns and cleans its `race-1253f-`
 * rows on the guarded, disposable loopback PostgreSQL (#1881).
 */
import { NextRequest } from "next/server";
import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { issueActionToken } from "@/lib/action-tokens";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { untilBlockedBy } from "./support/race-lock-waits";
import { previewMerge, settledOrBlockedBy } from "./support/member-merge-race";
import { raceSession } from "./support/race-session-double";
import { gateStatements } from "./support/race-statement-gate";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
// The fee screen refreshes pages once it has saved, which needs a running Next.js server.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-1253f-";
const OFFICER = `${PREFIX}officer`;
const PARENT = `${PREFIX}parent`;
const ADULT = `${PREFIX}adult`;
const CHILD = `${PREFIX}child`;
const GROUP = `${PREFIX}group`;
const LATER_GROUP = `${PREFIX}group-later`;
const REQUEST = `${PREFIX}request`;
const owned = { startsWith: PREFIX };

let prisma: PrismaClient;

/** Every audit insert sent outside a transaction, which is how `logAudit` sends one: it returns before the row lands. */
const auditWrites: Array<PromiseLike<unknown>> = [];

/** Counts audit rows once those inserts have landed, so neither a missing row nor an extra one is a matter of timing. */
async function auditRows(where: Prisma.AuditLogWhereInput) {
  await Promise.all(auditWrites);
  return prisma.auditLog.count({ where });
}

async function deleteFixtures() {
  await prisma.auditLog.deleteMany({
    where: { OR: [{ memberId: owned }, { actorMemberId: owned }, { subjectMemberId: owned }, { targetId: owned }] },
  });
  await prisma.emailLog.deleteMany({ where: { to: owned } });
  await prisma.familyGroup.deleteMany({ where: { id: owned } });
  await prisma.membershipCancellationRequest.deleteMany({ where: { requestedByMemberId: owned } });
  await prisma.memberLifecycleActionRequest.deleteMany({ where: { memberId: owned } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId: owned } });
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
      await requestToFamily({ type: "ADULT_INVITE", invitedMemberId: ADULT });
      return async () => {
        expect(await acceptInvitation()).toBe(200);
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

async function acceptInvitation() {
  const { PUT } = await import("@/app/api/members/family/invitations/route");
  raceSession.current = { user: { id: ADULT, role: "USER", accessRoles: [], canLogin: true } };
  return (await PUT(new NextRequest("http://localhost/api/members/family/invitations", {
    method: "PUT", body: JSON.stringify({ invitationId: REQUEST, action: "accept" }), headers: { "content-type": "application/json" },
  }))).status;
}

async function requestStatus() {
  return (await prisma.familyGroupJoinRequest.findUniqueOrThrow({ where: { id: REQUEST }, select: { status: true } })).status;
}

/** A partner invitation, from the parent to the adult unless told otherwise, ready to claim. */
async function preparePartnerClaim({ createPartnerLink = false, from = PARENT, to = ADULT } = {}) {
  const issued = issueActionToken();
  await prisma.partnerInviteToken.create({
    data: {
      tokenHash: issued.tokenHash, familyGroupId: GROUP, invitedEmail: `${to}@example.invalid`, createdById: from,
      expiresAt: new Date("2026-08-01T00:00:00.000Z"), createPartnerLink,
    },
  });
  const { claimPartnerInviteToken } = await import("@/lib/partner-invite-token");
  return () => claimPartnerInviteToken({ rawToken: issued.token, memberId: to });
}

/** The officer links `memberId` as a dependant, of the parent unless told otherwise, and adds them to the family. */
async function linkToParent(
  memberId: string,
  { groups = [GROUP], parentId = PARENT, ...email }: { inheritEmail: boolean; inheritEmailFromId?: string; groups?: string[]; parentId?: string },
) {
  const { POST } = await import("@/app/api/admin/members/[id]/dependents/link/route");
  raceSession.current = OFFICER_SESSION;
  const response = await POST(new NextRequest(`http://localhost/api/admin/members/${parentId}/dependents/link`, {
    method: "POST", body: JSON.stringify({ memberId, addToFamilyGroupIds: groups, ...email, disableLogin: false }),
    headers: { "content-type": "application/json" },
  }), { params: Promise.resolve({ id: parentId }) });
  return response.status;
}

/** The officer unlinks `memberId` from the parent, or from `parentId`. */
async function unlinkFromParent(memberId: string, parentId = PARENT) {
  const { DELETE } = await import("@/app/api/admin/members/[id]/dependents/[dependentId]/route");
  raceSession.current = OFFICER_SESSION;
  const url = `http://localhost/api/admin/members/${parentId}/dependents/${memberId}`;
  return (await DELETE(new NextRequest(url, { method: "DELETE" }), { params: Promise.resolve({ id: parentId, dependentId: memberId }) })).status;
}

/** The officer deletes the family: the real admin delete. */
async function deleteFamily(expectedStatus = 200) {
  const { DELETE } = await import("@/app/api/admin/family-groups/[id]/route");
  raceSession.current = OFFICER_SESSION;
  const response = await DELETE(new NextRequest(`http://localhost/api/admin/family-groups/${GROUP}`, { method: "DELETE" }), {
    params: Promise.resolve({ id: GROUP }),
  });
  expect(response.status, await response.clone().text()).toBe(expectedStatus);
}

/** The officer saves the family without `memberId`. */
const removeFromFamily = (memberId: string) => saveFamily([PARENT, ADULT, CHILD].filter((id) => id !== memberId));

/** The officer saves the family with exactly these members: the real admin edit. */
const saveFamily = (memberIds: string[], expectedStatus = 200) => putFamily({ memberIds }, expectedStatus);

async function putFamily(body: { memberIds?: string[]; name?: string }, expectedStatus: number) {
  const { PUT } = await import("@/app/api/admin/family-groups/[id]/route");
  raceSession.current = OFFICER_SESSION;
  const response = await PUT(new NextRequest(`http://localhost/api/admin/family-groups/${GROUP}`, {
    method: "PUT", body: JSON.stringify(body),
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

/** The officer approves the pending request, as the child it names when it is a child request. */
async function approveRequest(linkedMemberId?: string, inheritEmailFromId = "", requestId = REQUEST) {
  const { reviewAdminFamilyGroupRequest } = await import("@/lib/admin-family-group-requests-service");
  const answer = await reviewAdminFamilyGroupRequest({
    adminMemberId: OFFICER,
    data: { requestId, action: "approve", linkedMemberId, inheritEmailFromId, notifyMember: false },
  });
  expect(answer.init?.status ?? 200, JSON.stringify(answer.body)).toBe(200);
}

const requestToFamily = (data: Pick<Prisma.FamilyGroupJoinRequestUncheckedCreateInput, "type" | "status" | "invitedMemberId" | "subjectMemberId" | "childFirstName" | "childLastName">) =>
  prisma.familyGroupJoinRequest.create({ data: { id: REQUEST, familyGroupId: GROUP, requesterId: PARENT, ...data }, select: { id: true } });

/** Writers that change a membership or a `Member` row, and only then a request for the same family. */
const REQUEST_LAST: Array<{ writer: string; first: string; prepare: () => Promise<() => Promise<unknown>> }> = [
  {
    writer: "an approved removal",
    first: '"FamilyGroupMember"',
    prepare: async () => {
      await requestToFamily({ type: "REMOVAL_REQUEST", subjectMemberId: CHILD });
      return () => approveRequest();
    },
  },
  {
    writer: "an approved request for a child already in it",
    first: '"Member"',
    prepare: async () => {
      await requestToFamily({ type: "CHILD_REQUEST", childFirstName: "Family", childLastName: "child" });
      return () => approveRequest(CHILD);
    },
  },
  {
    writer: "a merge of one of its members",
    first: '"FamilyGroupMember"',
    prepare: async () => {
      await requestToFamily({ type: "ADULT_INVITE", status: "APPROVED", invitedMemberId: ADULT });
      return previewMerge(PARENT, ADULT, OFFICER);
    },
  },
];

/** The family's own fee is billed to `memberId`: the group row then points at a membership. */
async function billThrough(memberId: string, familyGroupId = GROUP) {
  const membership = { familyGroupId_memberId: { familyGroupId, memberId } };
  await prisma.familyGroup.update({ where: { id: familyGroupId }, data: { billingMembership: { connect: membership } }, select: { id: true } });
}

/** The officer bills the family to `memberId` on the fee screen: the real save. */
async function billOnFeeScreen(memberId: string, expectedStatus = 200) {
  const { POST } = await import("@/app/api/admin/fee-configuration/route");
  raceSession.current = OFFICER_SESSION;
  const response = await POST(new NextRequest("http://localhost/api/admin/fee-configuration", {
    method: "POST", body: JSON.stringify({ action: "SET_FAMILY_BILLING_MEMBER", familyGroupId: GROUP, billingMemberId: memberId }),
    headers: { "content-type": "application/json" },
  }));
  expect(response.status, await response.clone().text()).toBe(expectedStatus);
}

/** The officer deactivates these members from the member list. */
async function deactivate(ids: string[]) {
  const { POST } = await import("@/app/api/admin/members/bulk-update/route");
  raceSession.current = OFFICER_SESSION;
  const response = await POST(new NextRequest("http://localhost/api/admin/members/bulk-update", {
    method: "POST", body: JSON.stringify({ ids, action: "deactivate" }), headers: { "content-type": "application/json" },
  }));
  expect(response.status, await response.clone().text()).toBe(200);
}

/**
 * The four writers that take a member out of every family they are in. Each
 * takes the adult out unless told otherwise, and all but the archive write their
 * `Member` row first.
 */
const REMOVERS: Array<{ remover: string; prepare: (memberId?: string) => Promise<() => Promise<unknown>> }> = [
  {
    remover: "an approved membership cancellation",
    prepare: async (memberId = ADULT) => {
      const request = await prisma.membershipCancellationRequest.create({
        data: { requestedByMemberId: memberId, participants: { create: { memberId, confirmedAt: new Date("2026-06-01T00:00:00.000Z") } } },
        select: { id: true, participants: { select: { id: true } } },
      });
      const { reviewMembershipCancellationParticipant } = await import("@/lib/membership-cancellation-admin");
      return () => reviewMembershipCancellationParticipant({
        requestId: request.id, participantId: request.participants[0]!.id, action: "approve", adminMemberId: OFFICER, notifyMember: false,
      });
    },
  },
  { remover: "a bulk deactivation", prepare: async (memberId = ADULT) => () => deactivate([memberId]) },
  {
    remover: "an approved account deletion",
    prepare: async (memberId = ADULT) => {
      const { id } = await prisma.deletionRequest.create({ data: { memberId }, select: { id: true } });
      const { POST } = await import("@/app/api/admin/deletion-requests/[id]/route");
      return async () => {
        raceSession.current = OFFICER_SESSION;
        const response = await POST(new NextRequest(`http://localhost/api/admin/deletion-requests/${id}`, {
          method: "POST", body: JSON.stringify({ action: "approve" }), headers: { "content-type": "application/json" },
        }), { params: Promise.resolve({ id }) });
        expect(response.status, await response.clone().text()).toBe(200);
      };
    },
  },
  {
    // Only a cancelled member is archived; an officer can still have them in a family.
    remover: "an approved archive",
    prepare: async (memberId = ADULT) => {
      await prisma.member.update({
        where: { id: memberId }, data: { active: false, canLogin: false, cancelledAt: new Date("2026-06-01T00:00:00.000Z") }, select: { id: true },
      });
      const { createMemberArchiveRequest, reviewMemberArchiveRequest } = await import("@/lib/member-lifecycle-actions");
      const { request } = await createMemberArchiveRequest({ memberId, requestedByMemberId: memberId === PARENT ? ADULT : PARENT, reason: "Left the club" });
      return () => reviewMemberArchiveRequest({ requestId: request.id, reviewedByMemberId: OFFICER, action: "approve", notifyMember: false });
    },
  },
];

const billedTo = async (familyGroupId: string) =>
  (await prisma.familyGroup.findUniqueOrThrow({ where: { id: familyGroupId }, select: { billingMembershipId: true } })).billingMembershipId;

/** The outcome of a promise whose rejection may land before it is awaited. */
const settled = (work: Promise<unknown>) => work.then(() => "saved", (error: unknown) => error);

(RUN ? describe : describe.skip)("adding a member while a family edit removes them — real PostgreSQL (ALP-1253)", () => {
  let gates: ReturnType<typeof gateStatements>;
  let restoreAuditCreate: (() => void) | undefined;

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Family membership removal race");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    const createAudit = prisma.auditLog.create.bind(prisma.auditLog);
    const auditCreate = vi.spyOn(prisma.auditLog, "create").mockImplementation((args) => {
      const write = createAudit(args);
      auditWrites.push(write);
      return write;
    });
    restoreAuditCreate = () => auditCreate.mockRestore();
  });

  beforeEach(async () => {
    await deleteFixtures();
    await seedFamily();
    gates = gateStatements();
  });

  afterEach(async () => {
    gates.restore();
    raceSession.current = null;
    // An insert still on its way would land after the next case has cleaned up.
    await Promise.all(auditWrites.splice(0));
  });

  afterAll(async () => {
    restoreAuditCreate?.();
    if (prisma) await deleteFixtures();
  });

  /** Waits until something is queued behind `pid`, failing at once if `work` ends instead. */
  const waitsBehind = (pid: number, work: Promise<unknown>) => Promise.race([
    untilBlockedBy(prisma, [pid]),
    work.then((early) => { throw new Error(`nothing waited: ${String(early)}`); }),
  ]);

  it.each(DOORS)("$door decides first, the removal waits for it: both save, and the member is out", async ({ memberId, prepare }) => {
    const add = await prepare();
    const decided = gates.hold("after", ({ text, values }) =>
      text.includes('"FamilyGroupMember"') && values.includes(GROUP) && values.includes(memberId));
    const added = settled(add());
    const addPid = await decided.reached;

    const removed = settled(removeFromFamily(memberId));
    await waitsBehind(addPid, removed);
    decided.release();

    expect(await added).toBe("saved");
    expect(await removed).toBe("saved");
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
    await waitsBehind(removalPid, added);
    removing.release();

    expect(await removed).toBe("saved");
    expect(await added).toBe("saved");
    expect(await inFamily(memberId)).toBe(true);
    // The removal still cleared the member's billing choice; being added back does not restore it.
    expect(await billingFamily(memberId)).toBeNull();
  });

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
    const deleting = gates.hold("after", ({ text }) => text.startsWith("DELETE") && text.includes('"FamilyGroupMember"'));
    const deleted = settled(deleteFamily());
    const deletePid = await deleting.reached;

    const claimed = claim();
    await waitsBehind(deletePid, claimed);
    deleting.release();

    expect(await deleted).toBe("saved");
    expect(await claimed).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/family group is not available/) });
    expect(await inFamily(ADULT)).toBe(false);
  });

  it("the family is deleted as a member already in it is about to claim: the claim says the family is gone", async () => {
    const claim = await preparePartnerClaim();
    const joining = gates.hold("before", ({ text, values }) => text.includes('"FamilyGroup"') && text.includes("FOR SHARE") && values.includes(GROUP));
    const claimed = claim();
    await joining.reached;

    await deleteFamily();
    joining.release();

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
    const saving = gates.hold("before", ({ text, values }) => text.includes("FOR NO KEY UPDATE") && values.includes(GROUP));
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

  it("a dependant billed through the family is unlinked from their parent, the family is deleted meanwhile: both save", async () => {
    await prisma.member.update({
      where: { id: CHILD }, data: { parentMemberId: PARENT, inheritParentEmail: true, inheritEmailFromId: PARENT, inheritEmailChoiceId: PARENT }, select: { id: true },
    });
    const unlinking = gates.hold("after", ({ text }) => text.startsWith("UPDATE") && text.includes('"Member"'));
    const unlinked = unlinkFromParent(CHILD);
    const unlinkPid = await unlinking.reached;

    const deleted = settled(deleteFamily());
    await waitsBehind(unlinkPid, deleted);
    unlinking.release();

    expect(await unlinked).toBe(200);
    expect(await deleted).toBe("saved");
    expect(await prisma.familyGroup.count({ where: { id: GROUP } })).toBe(0);
    expect(await billingFamily(CHILD)).toBeNull();
  });

  it.each(REQUEST_LAST)("$writer is under way, the family is deleted meanwhile: both save, and the family is gone", async ({ first, prepare }) => {
    const write = await prepare();
    const wrote = gates.hold("after", ({ text }) => /^(UPDATE|DELETE)/.test(text) && text.includes(first));
    const written = settled(write());
    const writerPid = await wrote.reached;

    const deleted = settled(deleteFamily());
    await waitsBehind(writerPid, deleted);
    wrote.release();

    expect(await written).toBe("saved");
    expect(await deleted).toBe("saved");
    expect(await prisma.familyGroup.count({ where: { id: GROUP } })).toBe(0);
    expect(await billingFamily(CHILD)).toBeNull();
  });

  it("the member the family is billed to claims an invitation to it, their removal is approved meanwhile: both save, and they are out", async () => {
    await billThrough(ADULT);
    const claim = await preparePartnerClaim();
    await requestToFamily({ type: "REMOVAL_REQUEST", subjectMemberId: ADULT });
    const joining = gates.hold("after", ({ text, values }) => text.includes("FOR SHARE") && values.includes(GROUP));
    const claimed = settled(claim().then((answer) => expect(answer).toMatchObject({ ok: true, alreadyMember: true })));
    const claimPid = await joining.reached;

    const removed = settled(approveRequest());
    await waitsBehind(claimPid, removed);
    joining.release();

    expect(await claimed).toBe("saved");
    expect(await removed).toBe("saved");
    expect(await inFamily(ADULT)).toBe(false);
    expect(await prisma.familyGroup.findUniqueOrThrow({ where: { id: GROUP }, select: { billingMembershipId: true } })).toEqual({ billingMembershipId: null });
  });

  // The archive is not here: it takes only a cancelled member, whom every door refuses whichever goes first.
  describe.each((["partner claim", "ADULT_INVITE", "JOIN_REQUEST", "ADULT_REQUEST", "CHILD_REQUEST", "GROUP_CREATE"] as const).flatMap((door) =>
    ["an approved membership cancellation", "a bulk deactivation", "an approved account deletion"].map((remover) => ({ door, remover }))))("$door into a new family, against $remover", ({ door, remover }) => {
    let remove: () => Promise<unknown>;
    let join: () => Promise<number>;

    beforeEach(async () => {
      await prisma.familyGroupMember.deleteMany({ where: door === "GROUP_CREATE" ? { familyGroupId: GROUP } : { memberId: ADULT } });
      await prisma.member.update({ where: { id: ADULT }, data: {
        billingFamilyGroupId: null, ageTier: door === "CHILD_REQUEST" ? "CHILD" : "ADULT",
        canLogin: door !== "ADULT_REQUEST" && door !== "CHILD_REQUEST",
      } });
      remove = await prepareRemover(remover);
      if (door === "partner claim") {
        const claim = await preparePartnerClaim();
        join = async () => {
          const result = await claim();
          return result.ok ? 200 : result.status;
        };
      } else if (door === "ADULT_INVITE") {
        await requestToFamily({ type: door, invitedMemberId: ADULT });
        join = acceptInvitation;
      } else {
        const requesterJoins = door === "GROUP_CREATE" || door === "JOIN_REQUEST";
        await prisma.familyGroupJoinRequest.create({ data: {
          id: REQUEST, familyGroupId: GROUP, requesterId: requesterJoins ? ADULT : PARENT, type: door,
        } });
        const { reviewAdminFamilyGroupRequest } = await import("@/lib/admin-family-group-requests-service");
        join = async () => (await reviewAdminFamilyGroupRequest({
          adminMemberId: OFFICER,
          data: { requestId: REQUEST, action: "approve", linkedMemberId: requesterJoins ? undefined : ADULT, notifyMember: false },
        })).init?.status ?? 200;
      }
    });

    it("waits for the uncommitted removal and rolls back the join", async () => {
      const removing = gates.hold("after", ({ text, values }) => text.includes("FOR UPDATE NOWAIT") && values.includes(ADULT));
      const removed = settled(remove());
      const pid = await removing.reached;
      const joined = join();
      await waitsBehind(pid, joined);
      removing.release();
      expect(await removed).toBe("saved");
      expect(await joined).toBe(door === "ADULT_INVITE" ? 403 : 422);
      expect(await inFamily(ADULT)).toBe(false);
      if (door !== "partner claim") expect(await requestStatus()).toBe("PENDING");
    });

    it("finishes first and the removal then takes the new membership out", async () => {
      const joining = gates.hold("before", ({ text }) => text.startsWith("UPDATE") &&
        text.includes(door === "partner claim" ? '"PartnerInviteToken"' : '"FamilyGroupJoinRequest"'));
      const joined = join();
      const pid = await joining.reached;
      let removed = settled(remove());
      if (remover === "an approved account deletion" && (door === "partner claim" || door === "ADULT_INVITE")) {
        // These two take no member key, so the deletion's fence is refused at once and the officer tries again.
        expect(String(await removed)).toContain("HOSTING_COVERAGE_PARTICIPANT_RETRY");
        joining.release();
        expect(await joined).toBe(200);
        removed = settled(remove());
      } else {
        await waitsBehind(pid, removed);
        joining.release();
        expect(await joined).toBe(200);
      }
      expect(await removed).toBe("saved");
      expect(await inFamily(ADULT)).toBe(false);
    });
  });

  it("an invitation is accepted before a bulk deactivation fences the member: the officer is refused and the member stays active", async () => {
    await prisma.familyGroupMember.deleteMany({ where: { memberId: ADULT } });
    await requestToFamily({ type: "ADULT_INVITE", invitedMemberId: ADULT });
    const deactivating = gates.hold("after", ({ text, values }) => text.startsWith("UPDATE") && text.includes('"Member"') && values.includes(ADULT));
    const removed = settled(deactivate([ADULT]));
    const pid = await deactivating.reached;
    const joined = acceptInvitation();
    await waitsBehind(pid, joined);
    deactivating.release();
    expect(String(await removed)).toContain("HOSTING_COVERAGE_PARTICIPANT_RETRY");
    expect(await joined).toBe(200);
    expect(await inFamily(ADULT)).toBe(true);
    expect(await prisma.member.findUniqueOrThrow({ where: { id: ADULT }, select: { active: true } })).toEqual({ active: true });
  });

  // The leaving member's own row is written before their dependants', so a join must reach the two in the same order.
  it.each(["a new family's partner", "the sender of an invitation", "the sender, whose partner is already in the family"])(
    "%s has their account deleted while the member who gets their email joins: both save", async (leaving) => {
      const inAlready = leaving.endsWith("already in the family");
      await prisma.member.update({
        where: { id: PARENT }, data: { inheritEmailFromId: ADULT, inheritEmailChoiceId: ADULT, inheritParentEmail: true }, select: { id: true },
      });
      const remove = await prepareRemover("an approved account deletion");
      let join: () => Promise<unknown>;
      if (leaving === "a new family's partner") {
        await prisma.familyGroupMember.deleteMany({ where: { familyGroupId: GROUP } });
        await requestToFamily({ type: "GROUP_CREATE", invitedMemberId: ADULT });
        join = () => approveRequest();
      } else {
        await prisma.familyGroupMember.deleteMany({ where: { memberId: { in: inAlready ? [ADULT] : [ADULT, PARENT] } } });
        const claim = await preparePartnerClaim({ from: ADULT, to: PARENT, createPartnerLink: inAlready });
        join = async () => expect(await claim()).toMatchObject({ ok: true, alreadyMember: inAlready });
      }
      const removing = gates.hold("after", ({ text, values }) => text.includes("FOR UPDATE NOWAIT") && values.includes(ADULT));
      const removed = settled(remove());
      const pid = await removing.reached;
      const joined = settled(join());
      await waitsBehind(pid, joined);
      removing.release();
      expect(await removed).toBe("saved");
      expect(await joined).toBe("saved");
      expect(await inFamily(PARENT)).toBe(true);
    });

  describe.each(REMOVERS)("$remover takes out the member the family is billed to", ({ prepare, remover }) => {
    // They also chose this family for their own billing, so an edit or a delete goes on to their `Member` row.
    beforeEach(() => billThrough(ADULT));

    const isRemoval = ({ text }: { text: string }) => text.startsWith("DELETE") && text.includes('"FamilyGroupMember"');

    /** The officer's saves that take the group's row and then go on to that member's membership. */
    const OFFICER_SAVES = [
      { save: "the family is deleted", run: () => deleteFamily(), nameLeft: null },
      { save: "an edit takes them out without a new name", run: () => removeFromFamily(ADULT), nameLeft: "Race 1253" },
      { save: "an edit takes them out and renames the family", run: () => putFamily({ name: "Renamed", memberIds: [PARENT, CHILD] }, 200), nameLeft: "Renamed" },
    ];

    it.each(OFFICER_SAVES)("$save first and the remover waits: both save", async ({ run, nameLeft }) => {
      const remove = await prepare();
      const locked = gates.hold("after", ({ text, values }) => text.includes("FOR NO KEY UPDATE") && values.includes(GROUP));
      const officer = settled(run());
      const officerPid = await locked.reached;

      const removed = settled(remove());
      await waitsBehind(officerPid, removed);
      locked.release();

      expect(await officer).toBe("saved");
      expect(await removed).toBe("saved");
      expect(await inFamily(ADULT)).toBe(false);
      expect(await prisma.familyGroup.findUnique({ where: { id: GROUP }, select: { name: true, billingMembershipId: true } }))
        .toEqual(nameLeft === null ? null : { name: nameLeft, billingMembershipId: null });
    });

    it.each(OFFICER_SAVES)("the remover is first and waited for, then $save: both save", async ({ run, nameLeft }) => {
      const remove = await prepare();
      const removing = gates.hold("after", isRemoval);
      const removed = settled(remove());
      const removerPid = await removing.reached;

      const officer = settled(run());
      await waitsBehind(removerPid, officer);
      removing.release();

      expect(await removed).toBe("saved");
      expect(await officer).toBe("saved");
      expect(await inFamily(ADULT)).toBe(false);
      expect(await prisma.familyGroup.findUnique({ where: { id: GROUP }, select: { name: true, billingMembershipId: true } }))
        .toEqual(nameLeft === null ? null : { name: nameLeft, billingMembershipId: null });
    });

    it("the claim takes the group first and the remover waits: they end up out", async () => {
      const claim = await preparePartnerClaim();
      const joining = gates.hold("after", ({ text, values }) => text.includes("FOR SHARE") && values.includes(GROUP));
      const claimed = claim();
      const claimPid = await joining.reached;

      const remove = await prepare();
      const removed = settled(remove());
      await waitsBehind(claimPid, removed);
      joining.release();

      expect(await claimed).toMatchObject(remover === "an approved archive" ? { ok: false, status: 422 } : { ok: true, alreadyMember: true });
      expect(await removed).toBe("saved");
      expect(await inFamily(ADULT)).toBe(false);
      expect(await billedTo(GROUP)).toBeNull();
    });

    it("the remover is first and their claim of an invitation waits: refuse without consuming it", async () => {
      const claim = await preparePartnerClaim();
      const joining = gates.hold("before", ({ text, values }) => text.includes("FOR SHARE") && values.includes(GROUP));
      const claimed = claim();
      await joining.reached;
      const remove = await prepare();
      const removing = gates.hold("after", isRemoval);
      const removed = settled(remove());
      const removerPid = await removing.reached;

      joining.release();
      await waitsBehind(removerPid, claimed);
      removing.release();

      expect(await removed).toBe("saved");
      expect(await claimed).toEqual({ ok: false, status: 422, error: "Only active adult members with a login can accept a partner invitation." });
      expect(await prisma.partnerInviteToken.count({ where: { familyGroupId: GROUP, confirmedAt: null } })).toBe(1);
      expect(await billedTo(GROUP)).toBeNull();
      expect(await inFamily(ADULT)).toBe(false);
    });

    it("leaves what the foreign key left: that family is billed to nobody, not marked as edited, and no other family changes", async () => {
      await prisma.familyGroup.create({ data: { id: LATER_GROUP, name: "Untouched" }, select: { id: true } });
      await prisma.familyGroupMember.createMany({ data: [ADULT, PARENT].map((memberId) => ({ familyGroupId: LATER_GROUP, memberId })) });
      await billThrough(PARENT, LATER_GROUP);
      const rows = () => prisma.familyGroup.findMany({ where: { id: owned }, orderBy: { id: "asc" } });
      const [billed, other] = await rows();

      await (await prepare())();

      expect(await rows()).toEqual([{ ...billed, billingMembershipId: null }, other]);
      expect(await prisma.familyGroupMember.count({ where: { memberId: ADULT } })).toBe(0);
      expect(await prisma.familyGroupMember.count({ where: { memberId: PARENT } })).toBe(2);
      // Nor does it leave an entry of its own: clearing the pointer was never audited.
      expect(await auditRows({ OR: [{ entityType: "FamilyGroup" }, { targetId: { in: [GROUP, LATER_GROUP] } }], createdAt: { gte: billed!.createdAt } })).toBe(0);
    });
  });

  /**
   * A remover that takes a `Member` row before the family's own, and a save that
   * joins the family and then needs that same `Member` row. `takes` is the
   * remover's statement that takes it, on `row`.
   */
  const MEMBER_ROW_FIRST = {
    // Moves the child off the departing adult's email address.
    "an approved membership cancellation": { takes: 'UPDATE "public"."Member"', row: CHILD },
    // Both fence the adult's row in full before they take them out.
    "a bulk deactivation": { takes: "FOR UPDATE NOWAIT", row: ADULT },
    "an approved account deletion": { takes: "FOR UPDATE NOWAIT", row: ADULT },
  };
  /** The child is the adult's dependant and gets their email, so taking the adult out writes the child's `Member` row too. */
  const childOnTheAdultsEmail = () => prisma.member.update({
    where: { id: CHILD },
    data: { email: `${ADULT}@example.invalid`, parentMemberId: ADULT, inheritParentEmail: true, inheritEmailFromId: ADULT, inheritEmailChoiceId: ADULT },
    select: { id: true },
  });
  const JOINS = {
    "a link of their dependant to a second parent": async () => async () =>
      expect(await linkToParent(CHILD, { inheritEmail: false })).toBeLessThan(300),
    // The other parent asks; the officer keeps the child's email going to the adult.
    "an approved request for their child": async () => {
      await prisma.member.update({ where: { id: CHILD }, data: { inheritEmailChoiceId: null }, select: { id: true } });
      await requestToFamily({ type: "CHILD_REQUEST", childFirstName: "Family", childLastName: "child" });
      return () => approveRequest(CHILD, ADULT);
    },
    // The claim records who sent the invitation (ALP-1280).
    "a claim of an invitation they sent": async () => {
      await prisma.familyGroupMember.deleteMany({ where: { familyGroupId: GROUP, memberId: PARENT } });
      const claim = await preparePartnerClaim({ from: ADULT, to: PARENT });
      return async () => expect(await claim()).toMatchObject({ ok: true });
    },
  };
  // A cancelled or erased adult cannot be the child's email contact, so the
  // later approval is refused with that answer. A deactivated one still can.
  const NO_CONTACT = "This parent has no email address the club can send to";
  const CROSSINGS: Array<{ remover: keyof typeof MEMBER_ROW_FIRST; join: keyof typeof JOINS; refusedAfter?: string }> = [
    { remover: "an approved membership cancellation", join: "a link of their dependant to a second parent" },
    { remover: "an approved membership cancellation", join: "an approved request for their child", refusedAfter: NO_CONTACT },
    { remover: "a bulk deactivation", join: "an approved request for their child" },
    { remover: "an approved account deletion", join: "an approved request for their child", refusedAfter: NO_CONTACT },
    { remover: "a bulk deactivation", join: "a claim of an invitation they sent" },
    { remover: "an approved account deletion", join: "a claim of an invitation they sent" },
  ];

  describe.each(CROSSINGS)("$remover of the member the family is billed to, against $join", ({ remover, join, refusedAfter }) => {
    let remove: () => Promise<unknown>;
    let add: () => Promise<unknown>;

    beforeEach(async () => {
      await childOnTheAdultsEmail();
      await billThrough(ADULT);
      add = await JOINS[join]();
      remove = await REMOVERS.find((candidate) => candidate.remover === remover)!.prepare();
    });

    const expectOut = async (removed: Promise<unknown>) => {
      expect(await removed).toBe("saved");
      expect(await inFamily(ADULT)).toBe(false);
      expect(await billedTo(GROUP)).toBeNull();
    };

    it("the join has the family first and the remover waits: both save", async () => {
      const joining = gates.hold("after", ({ text, values }) => text.includes("FOR SHARE") && values.includes(GROUP));
      const joined = settled(add());
      const joinPid = await joining.reached;

      const removed = settled(remove());
      await waitsBehind(joinPid, removed);
      joining.release();
      expect(await joined).toBe("saved");
      await expectOut(removed);
    });

    it("the remover has the member row first and the join waits: neither is lost to a conflict", async () => {
      const { takes, row } = MEMBER_ROW_FIRST[remover];
      const taking = gates.hold("after", ({ text, values }) => text.includes(takes) && values.includes(row));
      const removed = settled(remove());
      const removerPid = await taking.reached;

      const joined = settled(add());
      await waitsBehind(removerPid, joined);
      taking.release();
      await expectOut(removed);
      expect(String(await joined)).toContain(refusedAfter ?? "saved");
    });
  });

  it("a child is linked to a member as their cancellation is approved: it waits, then declares that child too", async () => {
    const cancel = await REMOVERS.find(({ remover }) => remover === "an approved membership cancellation")!.prepare();
    const linking = gates.hold("after", ({ text, values }) => text.includes("FOR SHARE") && values.includes(GROUP));
    const linked = linkToParent(CHILD, { inheritEmail: false, parentId: ADULT });
    const linkPid = await linking.reached;

    const cancelled = cancel();
    await waitsBehind(linkPid, settled(cancelled));
    linking.release();

    expect(await linked).toBeLessThan(300);
    expect(await cancelled).toMatchObject({ orphanedLinks: { dependants: [{ id: CHILD }] } });
    expect(await prisma.member.findUniqueOrThrow({ where: { id: CHILD }, select: { parentMemberId: true } })).toEqual({ parentMemberId: null });
    const { metadata } = await prisma.auditLog.findFirstOrThrow({
      where: { action: "membership_cancellation.participant_cancelled", subjectMemberId: ADULT }, orderBy: { createdAt: "desc" }, select: { metadata: true },
    });
    expect(metadata).toMatchObject({ detachedDependantIds: [CHILD] });
  });

  /** Another officer's saves that take the family's row and then need a `Member` row a remover already holds. */
  const FAMILY_SAVES = {
    ...JOINS,
    "a delete of the family": async () => () => deleteFamily(),
    "an edit that takes them out": async () => () => saveFamily([PARENT]),
    "an approved request to take them out": async () => {
      await requestToFamily({ type: "REMOVAL_REQUEST", subjectMemberId: ADULT });
      return () => approveRequest();
    },
  };
  type FamilySave = { save: keyof typeof FAMILY_SAVES; by: Array<keyof typeof MEMBER_ROW_FIRST>; refusedAfter?: string };
  const ALL_THREE = Object.keys(MEMBER_ROW_FIRST) as FamilySave["by"];
  const eachBy = (saves: FamilySave[]) => saves.flatMap(({ save, by, refusedAfter }) => by.map((remover) => ({ save, remover, refusedAfter })));
  const prepareRemover = (name: string, memberId?: string) => REMOVERS.find(({ remover }) => remover === name)!.prepare(memberId);
  const removerHasMemberRow = (remover: FamilySave["by"][number], row = MEMBER_ROW_FIRST[remover].row) =>
    gates.hold("after", ({ text, values }) => text.includes(MEMBER_ROW_FIRST[remover].takes) && values.includes(row));

  // The family is billed to nobody when the removal starts, so its early lock has
  // to cover every family they are in: the fee screen can bill one to them later.
  describe.each(eachBy([
    { save: "a link of their dependant to a second parent", by: ["an approved membership cancellation"] },
    { save: "an approved request for their child", by: ["an approved membership cancellation", "an approved account deletion"], refusedAfter: NO_CONTACT },
    { save: "an approved request for their child", by: ["a bulk deactivation"] },
    { save: "a delete of the family", by: ALL_THREE },
    { save: "an edit that takes them out", by: ALL_THREE },
  ]))("the fee screen bills the family to a member during $remover, then $save", ({ save, remover, refusedAfter }) => {
    it("the removal and the other save are not lost to a conflict, and the fee screen says who can be billed", async () => {
      await childOnTheAdultsEmail();
      const change = await FAMILY_SAVES[save]();
      const remove = await prepareRemover(remover);
      const taking = removerHasMemberRow(remover);
      const removed = settled(remove());
      const removerPid = await taking.reached;

      const billed = settled(billOnFeeScreen(ADULT, 422));
      const waiting = (await settledOrBlockedBy(prisma, billed, removerPid, "the fee screen")) === "waiting"
        ? await untilBlockedBy(prisma, [removerPid]) : [];
      const changed = settled(change());
      await untilBlockedBy(prisma, [removerPid, ...waiting], waiting.length + 1);
      taking.release();

      expect(await removed).toBe("saved");
      expect(String(await changed)).toContain(refusedAfter ?? "saved");
      expect(await billed).toBe("saved");
      expect(await inFamily(ADULT)).toBe(false);
      expect(await prisma.familyGroup.count({ where: { id: GROUP, billingMembershipId: { not: null } } })).toBe(0);
    });
  });

  // Not an archive: only a cancelled member is archived, and the fee screen bills only an active one.
  it.each(ALL_THREE)("the fee screen bills the family to a member first and %s waits: both save, and it is billed to nobody", async (remover) => {
    const remove = await prepareRemover(remover);
    const billing = gates.hold("after", ({ text }) => text.startsWith("UPDATE") && text.includes('"FamilyGroup"'));
    const billed = settled(billOnFeeScreen(ADULT));
    const billPid = await billing.reached;

    const removed = settled(remove());
    await waitsBehind(billPid, removed);
    billing.release();

    expect(await billed).toBe("saved");
    expect(await removed).toBe("saved");
    expect(await inFamily(ADULT)).toBe(false);
    expect(await billedTo(GROUP)).toBeNull();
  });

  // Billed to nobody, but each of them chose it for their own billing: the save
  // removes the memberships and then clears that choice on their `Member` rows.
  describe.each(eachBy([
    { save: "a delete of the family", by: ALL_THREE },
    { save: "an edit that takes them out", by: ALL_THREE },
    { save: "an approved request to take them out", by: ["an approved membership cancellation"] },
  ]))("$remover of a member who chose the family for their billing, against $save", ({ save, remover }) => {
    let change: () => Promise<unknown>;
    let remove: () => Promise<unknown>;

    beforeEach(async () => {
      await childOnTheAdultsEmail();
      change = await FAMILY_SAVES[save]();
      remove = await prepareRemover(remover);
    });

    const expectBothSaved = async (...saves: Array<Promise<unknown>>) => {
      expect(await Promise.all(saves)).toEqual(["saved", "saved"]);
      expect(await inFamily(ADULT)).toBe(false);
      expect(await billingFamily(ADULT)).toBeNull();
    };

    it("the family save is first and the remover waits: both save", async () => {
      const taken = gates.hold("after", ({ text }) => text.startsWith("DELETE") && text.includes('"FamilyGroupMember"'));
      const changed = settled(change());
      const changePid = await taken.reached;

      const removed = settled(remove());
      await waitsBehind(changePid, removed);
      taken.release();
      await expectBothSaved(changed, removed);
    });

    it("the remover has the member row first and the family save waits: both save", async () => {
      const taking = removerHasMemberRow(remover, ADULT);
      const removed = settled(remove());
      const removerPid = await taking.reached;

      const changed = settled(change());
      await waitsBehind(removerPid, changed);
      taking.release();
      await expectBothSaved(removed, changed);
    });
  });

  it("a bulk deactivation of members billed for two families, a dependant link to both in the other order: both save", async () => {
    // The later id is stored first, so taking the rows as they lie is the wrong order.
    await prisma.familyGroup.delete({ where: { id: GROUP } });
    await prisma.member.updateMany({ where: { id: { in: [ADULT, CHILD] } }, data: { billingFamilyGroupId: null } });
    for (const [id, memberId] of [[LATER_GROUP, ADULT], [GROUP, CHILD]] as const) {
      await prisma.familyGroup.create({ data: { id, name: id }, select: { id: true } });
      await prisma.familyGroupMember.createMany({ data: [memberId, PARENT].map((member) => ({ familyGroupId: id, memberId: member })) });
      await billThrough(memberId, id);
    }
    const LINKED = `${PREFIX}linked`;
    await prisma.member.create({
      data: { id: LINKED, email: `${LINKED}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Family", lastName: "linked", ageTier: "CHILD", active: true, canLogin: false },
      select: { id: true },
    });
    const first = gates.hold("after", ({ text, values }) => text.startsWith("INSERT") && text.includes('"FamilyGroupMember"') && values.includes(LINKED));
    const linked = settled(linkToParent(LINKED, { inheritEmail: false, groups: [LATER_GROUP, GROUP] }).then((status) => expect(status).toBeLessThan(300)));
    const linkPid = await first.reached;

    const removed = settled(deactivate([ADULT, CHILD]));
    await waitsBehind(linkPid, removed);
    first.release();

    expect(await linked).toBe("saved");
    expect(await removed).toBe("saved");
    expect([await billedTo(GROUP), await billedTo(LATER_GROUP)]).toEqual([null, null]);
    expect(await prisma.familyGroupMember.count({ where: { memberId: LINKED } })).toBe(2);
    expect(await prisma.familyGroupMember.count({ where: { memberId: { in: [ADULT, CHILD] } } })).toBe(0);
  });

  // The survivor gets their email from the duplicate, with no parent link between
  // them. The merge clears that link and the cancellation retires the address, so
  // both write the survivor's `Member` row and both need the family's own row.
  describe("a merge of a member whose email the survivor gets", () => {
    let merge: () => Promise<unknown>;
    let cancel: () => Promise<unknown>;

    beforeEach(async () => {
      await prisma.member.update({
        where: { id: PARENT },
        data: { email: `${ADULT}@example.invalid`, canLogin: false, inheritEmailFromId: ADULT, inheritEmailChoiceId: ADULT },
        select: { id: true },
      });
      await billThrough(ADULT);
      cancel = await REMOVERS.find(({ remover }) => remover === "an approved membership cancellation")!.prepare();
      merge = await previewMerge(PARENT, ADULT, OFFICER);
    });

    const survivorWritten = ({ text, values }: { text: string; values: readonly unknown[] }) =>
      text.startsWith('UPDATE "public"."Member"') && values.includes(PARENT);

    it("the merge is first and an approved cancellation of the member the family is billed to waits: the merge saves, and there is nobody left to cancel", async () => {
      const merging = gates.hold("after", survivorWritten);
      const merged = settled(merge());
      const mergePid = await merging.reached;

      const cancelled = settled(cancel());
      await waitsBehind(mergePid, cancelled);
      merging.release();

      expect(await merged).toBe("saved");
      // The merge deleted the duplicate, so there is nobody left to cancel.
      expect(await cancelled).toMatchObject({ code: "P2025" });
    });

    // The merge writes the survivor's own row first, and the family save clears their choice of it last.
    it.each([
      { save: "a delete of the family", run: () => deleteFamily() },
      { save: "an edit that takes everybody else out", run: () => saveFamily([CHILD]) },
    ])("the merge is first and $save waits: both save", async ({ run }) => {
      await prisma.familyGroup.update({ where: { id: GROUP }, data: { billingMembershipId: null }, select: { id: true } });
      await prisma.member.update({ where: { id: PARENT }, data: { billingFamilyGroupId: GROUP }, select: { id: true } });
      merge = await previewMerge(PARENT, ADULT, OFFICER);
      const merging = gates.hold("after", survivorWritten);
      const merged = settled(merge());
      const mergePid = await merging.reached;

      const saved = settled(run());
      await waitsBehind(mergePid, saved);
      merging.release();

      expect(await merged).toBe("saved");
      expect(await saved).toBe("saved");
      expect(await inFamily(PARENT)).toBe(false);
      expect(await billingFamily(PARENT)).toBeNull();
    });

    it("that cancellation is first and the merge waits: the cancellation saves, and the merge asks for a new preview", async () => {
      const cancelling = gates.hold("after", survivorWritten);
      const cancelled = settled(cancel());
      const cancelPid = await cancelling.reached;

      const merged = settled(merge());
      await waitsBehind(cancelPid, merged);
      cancelling.release();

      expect(await cancelled).toBe("saved");
      // The link the preview showed is gone, so the merge says to look again.
      expect(await merged).toMatchObject({ statusCode: 409, code: "merge_drift_in_transaction" });
    });
  });

  it("two officers delete the family at once: one deletes it, the other is told it is gone", async () => {
    const deleting = gates.hold("after", ({ text }) => text.startsWith("DELETE") && text.includes('"FamilyGroupMember"'));
    const first = settled(deleteFamily());
    const firstPid = await deleting.reached;
    const second = settled(deleteFamily(404));
    await waitsBehind(firstPid, second);
    deleting.release();

    expect(await first).toBe("saved");
    expect(await second).toBe("saved");
    expect(await auditRows({ action: "FAMILY_GROUP_DELETED", targetId: GROUP })).toBe(1);
  });

  it("the family is deleted as another officer renames it: the rename is told it is gone", async () => {
    const deleting = gates.hold("after", ({ text }) => text.startsWith("DELETE") && text.includes('"FamilyGroupMember"'));
    const deleted = settled(deleteFamily());
    const deletePid = await deleting.reached;
    const renamed = settled(putFamily({ name: "Renamed" }, 404));
    await waitsBehind(deletePid, renamed);
    deleting.release();

    expect(await deleted).toBe("saved");
    expect(await renamed).toBe("saved");
    expect(await auditRows({ action: "FAMILY_GROUP_UPDATED", targetId: GROUP })).toBe(0);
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

  // One write of the child's row is what keeps these apart (ALP-1267). A second
  // one checks its foreign keys again, so it needs the family's row and the
  // parent's while the other save holds them and waits for the child's.
  const takesMembership = ({ text }: { text: string }) => text.startsWith("DELETE") && text.includes('"FamilyGroupMember"');
  const fencesParent = ({ text, values }: { text: string; values: readonly unknown[] }) => text.includes("FOR UPDATE NOWAIT") && values.includes(PARENT);
  const removalOfTheChild = async () => {
    await prisma.familyGroupJoinRequest.create({
      data: { id: REQUEST, familyGroupId: GROUP, requesterId: ADULT, type: "REMOVAL_REQUEST", subjectMemberId: CHILD }, select: { id: true },
    });
    return () => approveRequest();
  };
  const AGAINST: Record<string, { billed?: string; prepare: () => Promise<() => Promise<unknown>>; has: Parameters<typeof gates.hold>[1]; stays: boolean }> = {
    "a delete of the family": { billed: PARENT, prepare: async () => () => deleteFamily(), has: takesMembership, stays: false },
    "an edit that takes out the parent and the child": { billed: PARENT, prepare: async () => () => saveFamily([ADULT]), has: takesMembership, stays: false },
    "an approved archive of the parent": { billed: PARENT, prepare: () => prepareRemover("an approved archive", PARENT), has: takesMembership, stays: true },
    "an approved cancellation of the parent": { billed: PARENT, prepare: () => prepareRemover("an approved membership cancellation", PARENT), has: takesMembership, stays: true },
    "a deletion of the parent's account": { billed: PARENT, prepare: () => prepareRemover("an approved account deletion", PARENT), has: fencesParent, stays: true },
    "a deletion of the account of a parent billed for nothing": { prepare: () => prepareRemover("an approved account deletion", PARENT), has: fencesParent, stays: true },
    "an approved request to take out the child": { billed: CHILD, prepare: removalOfTheChild, has: takesMembership, stays: false },
    "an approved archive of the child": { billed: CHILD, prepare: () => prepareRemover("an approved archive", CHILD), has: takesMembership, stays: false },
  };
  const TAKES_THE_CHILDS_CHOICE = ["an approved archive of the parent", "an approved cancellation of the parent", "a deletion of the parent's account", "a deletion of the account of a parent billed for nothing"];
  /** The officer's saves that write the child's row, with the parent and email the child is left with when nobody else is about. */
  const CHILD_WRITERS: Record<string, { prepare: () => Promise<() => Promise<unknown>>; leaves: string[]; choice?: string; moves?: number; against: string[] }> = {
    "an unlink from the parent": {
      prepare: async () => async () => expect(await unlinkFromParent(CHILD)).toBe(200),
      leaves: [],
      against: Object.keys(AGAINST),
    },
    "a link to a second parent that gives the child their own email": {
      prepare: async () => async () =>
        expect(await linkToParent(CHILD, { inheritEmail: false, inheritEmailFromId: "", groups: [], parentId: ADULT })).toBeLessThan(300),
      leaves: [PARENT, ADULT],
      against: ["a delete of the family", "an approved archive of the parent", "a deletion of the account of a parent billed for nothing"],
    },
    // The first parent can no longer be the child's email contact, so the link settles that too (ALP-1306).
    "a link to a second parent with no choice about email": {
      prepare: async () => {
        await noAddressLeft(PARENT);
        return async () => expect(await secondParentWithNoChoice()).toBeLessThan(300);
      },
      leaves: [PARENT, ADULT],
      choice: PARENT,
      moves: 1,
      against: Object.keys(AGAINST).filter((other) => other !== "an approved archive of the child"),
    },
    // The usual state once the club has no address for the first parent: the child is off their email already, and the link
    // names nobody new, so it must not hold that parent's row. A removal of them would be refused.
    "a link to a second parent, the child already off the first one's email": {
      prepare: async () => {
        await noAddressLeft(PARENT);
        await prisma.member.update({ where: { id: CHILD }, data: { inheritEmailFromId: null }, select: { id: true } });
        return async () => expect(await secondParentWithNoChoice()).toBeLessThan(300);
      },
      leaves: [PARENT, ADULT],
      choice: PARENT,
      against: TAKES_THE_CHILDS_CHOICE,
    },
    "an approved request for the child that gives them their own email": {
      prepare: async () => {
        await prisma.familyGroup.create({ data: { id: LATER_GROUP, name: "The other parent's" }, select: { id: true } });
        await prisma.familyGroupMember.create({ data: { familyGroupId: LATER_GROUP, memberId: ADULT } });
        await prisma.familyGroupJoinRequest.create({
          data: { id: `${REQUEST}-child`, familyGroupId: LATER_GROUP, requesterId: ADULT, type: "CHILD_REQUEST", childFirstName: "Family", childLastName: "child" },
          select: { id: true },
        });
        return () => approveRequest(CHILD, "", `${REQUEST}-child`);
      },
      leaves: [PARENT, ADULT],
      against: ["a delete of the family", "an approved archive of the parent", "a deletion of the account of a parent billed for nothing"],
    },
  };
  const emailMoves = () => auditRows({ action: "member.email-inheritance-source.changed", subjectMemberId: CHILD });
  const secondParentWithNoChoice = () => linkToParent(CHILD, { inheritEmail: false, groups: [], parentId: ADULT });
  /** The club has no address for this member any more, so nobody can get their email. */
  const noAddressLeft = (id: string) => prisma.member.update({ where: { id }, data: { email: `${id}@no-email.invalid` }, select: { id: true } });
  /** The officer edits a member's record: the real admin edit. */
  const editMember = async (id: string, data: Record<string, unknown>) => {
    const { PUT } = await import("@/app/api/admin/members/[id]/route");
    raceSession.current = OFFICER_SESSION;
    const response = await PUT(new NextRequest(`http://localhost/api/admin/members/${id}`, {
      method: "PUT", body: JSON.stringify(data), headers: { "content-type": "application/json" },
    }), { params: Promise.resolve({ id }) });
    expect(response.status, await response.clone().text()).toBe(200);
  };
  /** The child is the parent's dependant and gets their email, on an address of their own. */
  const childOnTheParentsEmail = (secondaryParentId: string | null = null) => prisma.member.update({
    where: { id: CHILD },
    data: { parentMemberId: PARENT, secondaryParentId, inheritParentEmail: true, inheritEmailFromId: PARENT, inheritEmailChoiceId: PARENT },
    select: { id: true },
  });
  const childLinks = () => prisma.member.findUniqueOrThrow({
    where: { id: CHILD },
    select: { parentMemberId: true, secondaryParentId: true, inheritParentEmail: true, inheritEmailFromId: true, inheritEmailChoiceId: true, billingFamilyGroupId: true },
  });
  const writesMember = ({ text }: { text: string }) => text.startsWith('UPDATE "public"."Member"');

  describe.each(Object.entries(CHILD_WRITERS).flatMap(([writer, { against }]) => against.map((other) => ({ writer, other }))))("$writer, against $other", ({ writer, other }) => {
    const { billed, has, stays } = AGAINST[other]!;
    let write: () => Promise<unknown>;
    let change: () => Promise<unknown>;

    beforeEach(async () => {
      await childOnTheParentsEmail();
      if (billed) await billThrough(billed);
      write = await CHILD_WRITERS[writer]!.prepare();
      change = await AGAINST[other]!.prepare();
    });

    const expectBothSaved = async (...saves: Array<Promise<unknown>>) => {
      expect(await Promise.all(saves)).toEqual(["saved", "saved"]);
      const child = await childLinks();
      const { leaves, choice, moves = 0 } = CHILD_WRITERS[writer]!;
      expect(child).toMatchObject({
        inheritEmailFromId: null, inheritEmailChoiceId: choice && !TAKES_THE_CHILDS_CHOICE.includes(other) ? choice : null,
        billingFamilyGroupId: stays ? GROUP : null,
      });
      expect(await emailMoves()).toBe(moves);
      // An archive or a cancellation also drops the parent; the link to the other one must be there either way.
      const parents = [child.parentMemberId, child.secondaryParentId].filter((id) => id !== null);
      expect(parents).toEqual(["an approved archive of the parent", "an approved cancellation of the parent"].includes(other) ? leaves.filter((id) => id !== PARENT) : leaves);
    };

    it("the child's row is written first: both save", async () => {
      const writing = gates.hold("after", writesMember);
      const written = settled(write());
      const writerPid = await writing.reached;
      const changed = settled(change());
      await waitsBehind(writerPid, changed);
      writing.release();
      await expectBothSaved(written, changed);
    });

    it("the other save is first: both save", async () => {
      const changing = gates.hold("after", has);
      const changed = settled(change());
      const changePid = await changing.reached;
      const written = settled(write());
      await settledOrBlockedBy(prisma, written, changePid, writer);
      changing.release();
      await expectBothSaved(changed, written);
    });
  });

  it.each([null, PARENT])("a parent is deactivated as their dependant is unlinked, with the family billed to %s: both save", async (billed) => {
    await childOnTheParentsEmail();
    if (billed) await billThrough(billed);
    const remove = await prepareRemover("a bulk deactivation", PARENT);
    const recording = gates.hold("after", ({ text }) => text.startsWith("INSERT") && text.includes('"AuditLog"'));
    const unlinked = unlinkFromParent(CHILD);
    await recording.reached;
    // Nothing of the parent's or the family's is held, so the officer is not told to try again.
    await remove();
    recording.release();
    expect(await unlinked).toBe(200);
    expect(await childLinks()).toMatchObject({ parentMemberId: null, inheritEmailFromId: null });
  });

  it("an unlink clears the parent, the email they gave and the choice of them in one write, and leaves the billing family alone", async () => {
    await childOnTheParentsEmail();
    await billThrough(PARENT);
    const writes: string[] = [];
    gates.hold("before", (statement) => {
      if (writesMember(statement)) writes.push(statement.text);
      return false;
    });
    expect(await unlinkFromParent(CHILD)).toBe(200);
    expect(writes).toHaveLength(1);
    expect(await childLinks()).toEqual({
      parentMemberId: null, secondaryParentId: null, inheritParentEmail: false, inheritEmailFromId: null, inheritEmailChoiceId: null, billingFamilyGroupId: GROUP,
    });
    expect(await prisma.auditLog.count({ where: { action: "member.dependent.unlink", targetId: CHILD } })).toBe(1);
  });

  it("a link with no choice about email settles whose email the child gets in one write", async () => {
    await childOnTheParentsEmail();
    await billThrough(PARENT);
    await noAddressLeft(PARENT);
    const writes: string[] = [];
    gates.hold("before", (statement) => {
      if (writesMember(statement)) writes.push(statement.text);
      return false;
    });
    expect(await secondParentWithNoChoice()).toBeLessThan(300);
    expect(writes).toHaveLength(1);
    expect(await childLinks()).toEqual({
      parentMemberId: PARENT, secondaryParentId: ADULT, inheritParentEmail: true, inheritEmailFromId: null, inheritEmailChoiceId: PARENT, billingFamilyGroupId: GROUP,
    });
    expect(await emailMoves()).toBe(1);
  });

  it("the chosen parent's account is being deleted as a link would put the child back on their email: both save, on nobody's email", async () => {
    await childOnTheParentsEmail();
    // Their choice stood while the club had no address for the parent, and now it has one.
    await prisma.member.update({ where: { id: CHILD }, data: { inheritEmailFromId: null }, select: { id: true } });
    const remove = await prepareRemover("an approved account deletion", PARENT);
    const removing = gates.hold("after", fencesParent);
    const removed = settled(remove());
    const removerPid = await removing.reached;
    const linked = secondParentWithNoChoice();
    await waitsBehind(removerPid, linked);
    removing.release();

    expect(await removed).toBe("saved");
    expect(await linked).toBeLessThan(300);
    expect(await childLinks()).toMatchObject({ secondaryParentId: ADULT, inheritEmailFromId: null, inheritEmailChoiceId: null });
  });

  it("the child is given their own email as they are linked: the link waits, and the move is recorded once", async () => {
    await childOnTheParentsEmail();
    await noAddressLeft(PARENT);
    const editing = gates.hold("after", writesMember);
    const edited = settled(editMember(CHILD, { inheritEmailFromId: "" }));
    const editPid = await editing.reached;
    const linked = secondParentWithNoChoice();
    await waitsBehind(editPid, linked);
    editing.release();

    expect(await edited).toBe("saved");
    expect(await linked).toBeLessThan(300);
    expect(await childLinks()).toMatchObject({ secondaryParentId: ADULT, inheritEmailFromId: null, inheritEmailChoiceId: null });
    expect(await emailMoves()).toBe(0);
  });

  describe("an unlink that leaves the child with their other parent, who is leaving the club", () => {
    beforeEach(() => childOnTheParentsEmail(ADULT));

    // What the child is left with is what an unlink after the removal gives. The
    // cancellation and the archive took that link off, so the unlink must not put
    // it back. A deactivated parent can still be the email contact (#2716).
    const LEAVING = [
      { remover: "an approved account deletion", leaves: ADULT, email: null },
      { remover: "an approved membership cancellation", leaves: null, email: null },
      { remover: "a bulk deactivation", leaves: ADULT, email: ADULT },
      { remover: "an approved archive", leaves: null, email: null },
    ];

    it.each(LEAVING)("$remover is first and the unlink waits: both save, and the child is left with parent $leaves and email from $email", async ({ remover, leaves, email }) => {
      const remove = await prepareRemover(remover);
      const removing = gates.hold("after", ({ text, values }) => text.includes("FOR UPDATE NOWAIT") && values.includes(ADULT));
      const removed = settled(remove());
      const removerPid = await removing.reached;
      const unlinked = unlinkFromParent(CHILD);
      await waitsBehind(removerPid, unlinked);
      removing.release();

      expect(await removed).toBe("saved");
      expect(await unlinked).toBe(200);
      expect(await childLinks()).toMatchObject({ parentMemberId: leaves, secondaryParentId: null, inheritEmailFromId: email, inheritEmailChoiceId: email });
    });

    // Not the cancellation or the archive: each clears its member from the two
    // parent columns in two statements, which an unlink can still slip between (ALP-1307).
    it.each(LEAVING.filter(({ leaves }) => leaves))("the unlink is first: $remover waits or is told to try again, and once saved leaves the child with parent $leaves and email from $email", async ({ remover, leaves, email }) => {
      const remove = await prepareRemover(remover);
      const unlinking = gates.hold("after", writesMember);
      const unlinked = unlinkFromParent(CHILD);
      const unlinkPid = await unlinking.reached;
      const removed = settled(remove());
      await settledOrBlockedBy(prisma, removed, unlinkPid, remover);
      unlinking.release();

      expect(await unlinked).toBe(200);
      const answer = await removed;
      if (answer !== "saved") {
        expect(String(answer)).toContain("HOSTING_COVERAGE_PARTICIPANT_RETRY");
        await remove();
      }
      expect(await childLinks()).toMatchObject({ parentMemberId: leaves, secondaryParentId: null, inheritEmailFromId: email, inheritEmailChoiceId: email });
    });
  });

  it.each([
    { first: PARENT, second: ADULT },
    { first: ADULT, second: PARENT },
  ])("two officers unlink the child from both parents, $first first: both save, and neither link is put back", async ({ first, second }) => {
    await childOnTheParentsEmail(ADULT);
    const unlinking = gates.hold("before", writesMember);
    const unlinked = unlinkFromParent(CHILD, first);
    const firstPid = await unlinking.reached;
    const alsoUnlinked = unlinkFromParent(CHILD, second);
    await settledOrBlockedBy(prisma, alsoUnlinked, firstPid, "the second unlink");
    unlinking.release();

    expect(await unlinked).toBe(200);
    expect(await alsoUnlinked).toBe(200);
    expect(await childLinks()).toMatchObject({ parentMemberId: null, secondaryParentId: null, inheritEmailFromId: null, inheritEmailChoiceId: null });
  });

  it("a second parent is linked first: the unlink waits, saves nothing and says to try again, and then leaves the child with them", async () => {
    await childOnTheParentsEmail();
    const linking = gates.hold("after", writesMember);
    const linked = linkToParent(CHILD, { parentId: ADULT, inheritEmail: false, groups: [] });
    const linkPid = await linking.reached;
    const unlinked = unlinkFromParent(CHILD);
    await waitsBehind(linkPid, unlinked);
    linking.release();

    expect(await linked).toBeLessThan(300);
    expect(await unlinked).toBe(409);
    expect(await childLinks()).toMatchObject({ parentMemberId: PARENT, secondaryParentId: ADULT });
    expect(await unlinkFromParent(CHILD)).toBe(200);
    expect(await childLinks()).toMatchObject({ parentMemberId: ADULT, secondaryParentId: null });
  });
});
