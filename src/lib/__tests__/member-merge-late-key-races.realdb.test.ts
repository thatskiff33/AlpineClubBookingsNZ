/**
 * Real-PostgreSQL proof of ALP-1299 for a member merge: a row the kept member
 * gains, under the same key as one of the duplicate's, after the merge has read
 * both members' rows and before it moves the duplicate's.
 *
 * The first case is a notice both members have opened. The merge saw no receipt
 * for the kept member, so its move broke the unique key and came back as a raw
 * P2002 (a 500). It is now the merge's own 409, and nothing is saved.
 *
 * The second is the one keyed row the merge moves later, on its own: the
 * duplicate's joining-fee invoice link, while the Xero worker finishes the kept
 * member's own invoice. A member may have only one active link.
 *
 * The third is the other side of one: a school request being approved for a
 * contact who, in the same moment, takes over the duplicate's place on that
 * school's contact list. The approval's empty-update `upsert` is a read and then
 * a separate insert in Prisma, so the whole approval was undone (P2002).
 *
 * The fourth is that request approved for the duplicate instead, who is already
 * on the list. An insert without a read first would wait for the merge and then
 * fail, because the merge deletes the member it names.
 *
 * The last three are ALP-1313, that school list again. The duplicate is on it as
 * a former teacher, whose row the approval clears out and the merge moves: once
 * with each side first. Then the approval names a duplicate who is not listed,
 * and the merge deletes them.
 *
 * Owns and cleans its `race-1299-` rows on the guarded, disposable loopback
 * PostgreSQL (#1881).
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import logger from "@/lib/logger";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";
import { createRaceMember, expectFulfilled, previewMerge } from "./support/member-merge-race";
import { untilBlockedChain } from "./support/race-lock-waits";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { gateStatements } from "./support/race-statement-gate";

vi.mock("@/lib/email", async (importOriginal) => ({
  ...await importOriginal() as typeof import("@/lib/email"),
  sendAdminSchoolManualInvoiceEmail: vi.fn(async () => {}),
  sendBookingConfirmedEmail: vi.fn(async () => {}),
  sendHutLeaderAssignmentEmail: vi.fn(async () => {}),
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "race-1299-";
const owned = { startsWith: PREFIX };
const ADMIN = `${PREFIX}admin`;
const MASTER = `${PREFIX}x1-master`;
const LOSER = `${PREFIX}x2-loser`;
const NOTICE = `${PREFIX}notice`;
const LODGE = `${PREFIX}lodge`;
const SCHOOL = `${PREFIX}school`;
const REQUEST = `${PREFIX}request`;
const FIRST = new Date("2026-07-01T00:00:00.000Z");
const LATER = new Date("2026-07-01T00:05:00.000Z");

let prisma: PrismaClient;
let upsertXeroObjectLink: typeof import("@/lib/xero-sync")["upsertXeroObjectLink"];
let ensureNoticeReceipt: typeof import("@/lib/notice-receipts")["ensureNoticeReceipt"];
let approve: typeof import("@/lib/school-booking-request")["approveSchoolBookingRequest"];

(RUN ? describe : describe.skip)("a member merge and a row added under the same key, on real PostgreSQL (ALP-1299)", () => {
  let gates: ReturnType<typeof gateStatements>;

  async function deleteFixtures() {
    const bookings = await prisma.booking.findMany({ where: { lodgeId: LODGE }, select: { id: true } });
    const bookingIds = bookings.map(({ id }) => id);
    await prisma.notice.deleteMany({ where: { id: owned } });
    await prisma.xeroObjectLink.deleteMany({ where: { xeroObjectId: owned } });
    await prisma.bookingRequest.deleteMany({ where: { id: owned } });
    await releaseBookingJournalForTeardown(prisma, bookingIds);
    await prisma.payment.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await prisma.booking.deleteMany({ where: { id: { in: bookingIds } } });
    await prisma.organisation.deleteMany({ where: { id: owned } });
    await prisma.member.deleteMany({ where: { id: owned } });
    await prisma.member.deleteMany({ where: { email: owned } });
    await prisma.lodgeSettings.deleteMany({ where: { id: owned } });
    await prisma.lodge.deleteMany({ where: { id: owned } });
  }

  const receipts = () => prisma.noticeReadReceipt.findMany({
    where: { noticeId: NOTICE }, select: { memberId: true, readAt: true }, orderBy: { memberId: "asc" },
  });

  /** A school request ready to approve, at a school whose contact list holds only `listed`. */
  async function requestForSchoolListing(listed: string, role: "TEACHER" | "CONTACT" = "CONTACT") {
    const contact = { role: "SCHOOL", canLogin: false };
    await createRaceMember(prisma, MASTER, contact);
    await createRaceMember(prisma, LOSER, contact);
    await prisma.lodge.create({ data: { id: LODGE, name: LODGE, slug: LODGE } });
    await prisma.lodgeSettings.create({ data: { id: LODGE, lodgeId: LODGE, capacity: 20 } });
    await prisma.organisation.create({ data: { id: SCHOOL, name: SCHOOL, contacts: { create: { memberId: listed, role } } } });
    await prisma.bookingRequest.create({
      data: {
        id: REQUEST, lodgeId: LODGE, type: "SCHOOL", status: "VERIFIED", schoolName: SCHOOL, priceCents: 600,
        contactFirstName: "Ann", contactLastName: "Teacher", contactEmail: `${PREFIX}teacher@example.invalid`,
        checkIn: new Date("2026-08-01T00:00:00.000Z"), checkOut: new Date("2026-08-02T00:00:00.000Z"),
        guests: [{ firstName: "Ann", lastName: "Teacher", ageTier: "ADULT" }],
        teachers: [{ firstName: "Ann", lastName: "Teacher", email: null }],
      },
    });
  }

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Member merge late key race");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    ({ upsertXeroObjectLink } = await import("@/lib/xero-sync"));
    ({ ensureNoticeReceipt } = await import("@/lib/notice-receipts"));
    ({ approveSchoolBookingRequest: approve } = await import("@/lib/school-booking-request"));
  });

  beforeEach(async () => {
    await deleteFixtures();
    await createRaceMember(prisma, ADMIN, { role: "ADMIN", canLogin: true, accessRoles: { create: { role: "ADMIN" } } });
    gates = gateStatements();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    gates.restore();
  });

  afterAll(async () => {
    if (prisma) await deleteFixtures();
  });

  it("the kept member opens a notice the duplicate had opened: the merge is refused with its 409, and works when run again", async () => {
    await createRaceMember(prisma, MASTER);
    await createRaceMember(prisma, LOSER);
    await prisma.notice.create({
      data: { id: NOTICE, title: "Hut closed", bodyHtml: "<p>Closed</p>", readReceipts: { create: { memberId: LOSER, readAt: FIRST } } },
      select: { id: true },
    });
    const merge = await previewMerge(MASTER, LOSER, ADMIN);
    const moving = gates.hold("before", ({ text }) => text.startsWith("UPDATE") && text.includes('"NoticeReadReceipt"'));
    const logged = vi.spyOn(logger, "error");
    const merging = merge().catch((error: unknown) => error);
    await Promise.race([moving.reached, merging.then((r) => { throw new Error(`the merge never moved the receipt: ${String(r)}`); })]);
    await ensureNoticeReceipt({ noticeId: NOTICE, memberId: MASTER, readAt: LATER });
    moving.release();

    expect(await merging).toMatchObject({
      statusCode: 409, code: "merge_drift_in_transaction", details: { driftFields: ["NoticeReadReceipt"] },
    });
    // The refusal says "try again"; only the log names the key, for a clash that trying again would not clear.
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.objectContaining({ code: "P2002" }), constraint: expect.stringContaining("noticeid") }),
      expect.any(String),
    );
    expect(await receipts()).toEqual([{ memberId: MASTER, readAt: LATER }, { memberId: LOSER, readAt: FIRST }]);
    expect(await prisma.member.count({ where: { id: LOSER } })).toBe(1);

    await (await previewMerge(MASTER, LOSER, ADMIN))();
    expect(await receipts()).toEqual([{ memberId: MASTER, readAt: LATER }]);
  });

  it("the kept member's joining-fee invoice is finished while the merge moves the duplicate's: the merge is refused with its 409, and works when run again", async () => {
    await createRaceMember(prisma, MASTER);
    await createRaceMember(prisma, LOSER);
    const finishInvoice = (localId: string) => upsertXeroObjectLink({
      localModel: "Member", localId, xeroObjectType: "INVOICE", xeroObjectId: `${localId}-invoice`, role: "ENTRANCE_FEE_INVOICE",
    });
    const activeLinks = () => prisma.xeroObjectLink.findMany({
      where: { xeroObjectId: owned, active: true }, select: { localId: true, xeroObjectId: true }, orderBy: { localId: "asc" },
    });
    const mastersLink = { localId: MASTER, xeroObjectId: `${MASTER}-invoice` };
    await finishInvoice(LOSER);
    const merge = await previewMerge(MASTER, LOSER, ADMIN);
    const moving = gates.hold("before", ({ text }) => text.startsWith("UPDATE") && text.includes('"XeroObjectLink"'));
    const merging = merge().catch((error: unknown) => error);
    await Promise.race([moving.reached, merging.then((r) => { throw new Error(`the merge never moved the invoice link: ${String(r)}`); })]);
    await finishInvoice(MASTER);
    moving.release();

    expect(await merging).toMatchObject({
      statusCode: 409, code: "merge_drift_in_transaction", details: { driftFields: ["XeroObjectLink"] },
    });
    expect(await activeLinks()).toEqual([mastersLink, { localId: LOSER, xeroObjectId: `${LOSER}-invoice` }]);
    expect(await prisma.member.count({ where: { id: LOSER } })).toBe(1);

    await (await previewMerge(MASTER, LOSER, ADMIN))();
    expect(await activeLinks()).toEqual([mastersLink]);
  });

  it("a school request approved for the kept member while the merge gives them the duplicate's place on that school's list: both are saved", async () => {
    await requestForSchoolListing(LOSER);
    const merge = await previewMerge(MASTER, LOSER, ADMIN);
    const adding = gates.hold("before", ({ text }) => text.startsWith("INSERT") && text.includes('"OrganisationContact"'));
    const approving = approve({ requestId: REQUEST, adminMemberId: ADMIN, ownerContactMemberId: MASTER });
    await Promise.race([adding.reached, approving.then((r) => { throw new Error(`the approval never added a contact: ${JSON.stringify(r)}`); })]);
    await merge();
    adding.release();

    const approved = await approving;
    if (approved.type !== "approved") throw new Error(`the school request was not approved: ${approved.type}`);
    expect(await prisma.booking.findUniqueOrThrow({ where: { id: approved.bookingId }, select: { status: true, organisationId: true } }))
      .toEqual({ status: "CONFIRMED", organisationId: SCHOOL });
    expect(await prisma.organisationContact.findMany({ where: { organisationId: SCHOOL, role: "CONTACT" }, select: { memberId: true } }))
      .toEqual([{ memberId: MASTER }]);
  });

  it("a school request approved for the duplicate while a merge moves their place on that school's list: the approval does not wait", async () => {
    await requestForSchoolListing(LOSER);
    const merge = await previewMerge(MASTER, LOSER, ADMIN);
    const moved = gates.hold("after", ({ text }) => text.startsWith("UPDATE") && text.includes('"OrganisationContact"'));
    const merging = merge().catch((error: unknown) => error);
    await Promise.race([moved.reached, merging.then((r) => { throw new Error(`the merge never moved the contact: ${String(r)}`); })]);

    const approving = approve({ requestId: REQUEST, adminMemberId: ADMIN, ownerContactMemberId: LOSER });
    const first = await Promise.race([approving, new Promise((resolve) => setTimeout(resolve, 5_000, "still waiting"))]);
    moved.release();
    await Promise.allSettled([merging, approving]);
    expect(first).toMatchObject({ bookingId: expect.any(String) });
  });

  it("removes a former teacher while a merge moves them to the new contact without deadlocking", async () => {
    await requestForSchoolListing(LOSER, "TEACHER");
    const merge = await previewMerge(MASTER, LOSER, ADMIN);
    const added = gates.hold("after", ({ text }) => text.startsWith("INSERT") && text.includes('"OrganisationContact"'));
    const approving = approve({ requestId: REQUEST, adminMemberId: ADMIN, ownerContactMemberId: MASTER });
    const pid = await added.reached;
    const merging = merge();
    try {
      await untilBlockedChain(prisma, pid);
    } finally {
      added.release();
    }
    const [approved, merged] = await Promise.allSettled([approving, merging]);
    expectFulfilled(approved);
    expectFulfilled(merged);
    expect(await prisma.organisationContact.findMany({ where: { organisationId: SCHOOL, memberId: { in: [MASTER, LOSER] } } }))
      .toMatchObject([{ memberId: MASTER, role: "CONTACT" }]);
  });

  it("keeps the selected contact when a merge gives them a teacher's row before clean-up", async () => {
    await requestForSchoolListing(LOSER, "TEACHER");
    const merge = await previewMerge(MASTER, LOSER, ADMIN);
    const moved = gates.hold("after", ({ text }) => text.startsWith("UPDATE") && text.includes('"OrganisationContact"'));
    const merging = merge();
    const pid = await moved.reached;
    const approving = approve({ requestId: REQUEST, adminMemberId: ADMIN, ownerContactMemberId: MASTER });
    try {
      await untilBlockedChain(prisma, pid);
    } finally {
      moved.release();
    }
    const [merged, approved] = await Promise.allSettled([merging, approving]);
    expectFulfilled(merged);
    expectFulfilled(approved);
    expect(await prisma.organisationContact.findMany({ where: { organisationId: SCHOOL, memberId: MASTER } }))
      .toMatchObject([{ role: "CONTACT" }]);
  });

  it("reports a missing contact on the first approval when a merge deletes the unlisted member", async () => {
    await requestForSchoolListing(MASTER);
    const merge = await previewMerge(MASTER, LOSER, ADMIN);
    const deleted = gates.hold("after", ({ text }) => text.startsWith("DELETE") && text.includes('"Member" '));
    const merging = merge();
    const pid = await deleted.reached;
    const approving = approve({ requestId: REQUEST, adminMemberId: ADMIN, ownerContactMemberId: LOSER });
    try {
      await untilBlockedChain(prisma, pid);
    } finally {
      deleted.release();
    }
    const [merged, approved] = await Promise.allSettled([merging, approving]);
    expectFulfilled(merged);
    expect(approved).toMatchObject({ status: "rejected", reason: { status: 404, message: "The selected contact could not be found" } });
    expect(await prisma.booking.count({ where: { lodgeId: LODGE } })).toBe(0);
  });
});
