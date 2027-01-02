/**
 * The app's credit writers against real PostgreSQL (#4517, Ledger M5b and M5c). Each writer posts one
 * journal event when the engine can take the whole row, a restore links the application it
 * gives back, a second connection blocks on that member's credit key, and a row the engine
 * cannot take still commits with no event. M5c adds an officer's approved grant and deduction,
 * the deduction's cancellation, a Xero applied-credit repair, and a real member merge whose
 * credit transfer lets the survivor's later application and give-back post, raced against a
 * holder of the merged-away member's credit key. Every case ends with the credit conservation report (#4517
 * section 5), read in a READ ONLY snapshot: whatever the writers did, it must find no difference. Ordinary Vitest runs skip the file. It uses the
 * guarded race database, like `booking-ledger-credit-sync.realdb.test.ts`.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { releaseBookingJournalForTeardown, releaseMemberJournalsForTeardown } from "./support/booking-financial-history-teardown";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { MEMBER_MONEY_TEST_TAX_ANCHOR, memberMoneyTestContext } from "./support/member-money-fixtures";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const MEMBER_ID = "m5b-member";
/** The member a merge keeps. `MEMBER_ID` is the one merged away. */
const WINNER_ID = "m5b-winner";
const OFFICER_ID = "m5b-officer";
/** M5c: the second officer an adjustment's approval needs, and the admin who runs a merge. */
const APPROVER_ID = "m5c-approver";
/** M5c: members and bookings a case creates and a real merge may delete, all under this prefix. */
const M5C_PREFIX = "m5c-";
const LODGE_ID = "m5b-lodge";
const BOOKING_ID = "m5b-booking";
const NIGHT = new Date("2026-08-01T00:00:00.000Z");
const CHECK_OUT = new Date("2026-08-02T00:00:00.000Z");
const journal = memberMoneyTestContext();

function assertSafeM5bRaceDbUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("M5b credit-writer proofs need a valid CONCURRENCY_RACE_DATABASE_URL.");
  }
  const port = Number.parseInt(parsed.port, 10);
  if (!Number.isFinite(port) || port === 5432 || port < 55442) {
    throw new Error(`Refusing to run M5b credit-writer proofs against port ${parsed.port || "(none)"}: use a throwaway PostgreSQL on 55442+ (never 5432).`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) throw new Error("M5b credit-writer proof DB must be loopback-only.");
  if (!decodeURIComponent(parsed.pathname.replace(/^\//, "")).includes("concurrency_race_1881")) {
    throw new Error("M5b credit-writer proof DB name must contain 'concurrency_race_1881'.");
  }
}

let prisma: PrismaClient;
let credit: typeof import("@/lib/member-credit");
let ageUp: typeof import("@/lib/member-credit-age-up");
let lockMemberCreditLedger: typeof import("@/lib/member-credit-ledger-lock").lockMemberCreditLedger;
let postMemberMoneyEvent: typeof import("@/lib/member-money").postMemberMoneyEvent;
let memberMoneyEventKeys: typeof import("@/lib/member-money").memberMoneyEventKeys;
let planBookingChargeEvent: typeof import("@/lib/member-money/internal/booking-charges").planBookingChargeEvent;
let planCreditApplication: typeof import("@/lib/member-money/internal/credit-plan").planCreditApplication;
let postUnjournaledBookingCreditApplications: typeof import("@/lib/member-money/doors").postUnjournaledBookingCreditApplications;
let postMemberMergeTransfer: typeof import("@/lib/member-money/doors").postMemberMergeTransfer;

async function creditEvents(id: string) {
  return prisma.memberMoneyEvent.findMany({
    where: { eventKey: { in: [memberMoneyEventKeys.credit(id), memberMoneyEventKeys.creditRestore(id)] } },
    select: { id: true, eventKey: true, kind: true, origin: true, journal: { select: { sources: { select: { sourceKind: true, sourceId: true, sourceVersion: true } } } } },
  });
}

async function postCharge(cents: number, bookingId = BOOKING_ID, memberId = MEMBER_ID): Promise<void> {
  // The charge's source is the legacy line. A guest-night line must name a guest; a change fee does not.
  const lineId = `${bookingId}-line-${cents}`;
  const postingKey = `${bookingId}-charge-${cents}`;
  await prisma.bookingLedgerLine.create({
    data: {
      id: lineId, bookingId, lodgeId: LODGE_ID, side: "CHARGE", kind: "CHANGE_FEE",
      sign: 1, quantity: 1, unitCents: cents, amountCents: cents, guestNames: [],
      anchorKind: "CONFIRMATION", anchorId: bookingId, narration: "M5b charge", postingKey,
    },
  });
  await prisma.$transaction(async (tx) => {
    const plan = planBookingChargeEvent({
      bookingId, lodgeId: LODGE_ID, event: { kind: "confirmation" },
      debtor: { kind: "MEMBER", memberId },
      lines: [{
        id: lineId, bookingId, lodgeId: LODGE_ID, side: "CHARGE", kind: "CHANGE_FEE",
        amountCents: cents, quantity: 1, unitCents: cents, postingKey, reversesLineId: null,
        reversedPostingKey: null, bookingGuestId: null, night: null,
      }],
      liveComponents: [], taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR,
    });
    if (!plan) throw new Error("the charge plan was empty");
    await postMemberMoneyEvent(tx, journal, plan);
  });
}

async function clean(): Promise<void> {
  const m5cBookings = (await prisma.booking.findMany({ where: { id: { startsWith: M5C_PREFIX } }, select: { id: true } })).map((row) => row.id);
  await releaseBookingJournalForTeardown(prisma, [BOOKING_ID, ...m5cBookings]);
  const participants = await prisma.memberMoneyLine.findMany({ where: { memberId: { startsWith: M5C_PREFIX } }, distinct: ["memberId"], select: { memberId: true } });
  await releaseMemberJournalsForTeardown(prisma, [MEMBER_ID, WINNER_ID, ...participants.flatMap(({ memberId }) => memberId ? [memberId] : [])]);
  await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: { in: [BOOKING_ID, ...m5cBookings] } } });
  const credits: Prisma.MemberCreditWhereInput = { OR: [
    { memberId: { in: [MEMBER_ID, WINNER_ID] } }, { memberId: { startsWith: M5C_PREFIX } },
    { sourceBookingId: BOOKING_ID }, { appliedToBookingId: { in: [BOOKING_ID, ...m5cBookings] } },
  ] };
  // #4234: the age-up grant queues its Xero credit note; a later suite's outbox processor refuses a leaked row.
  const creditIds = (await prisma.memberCredit.findMany({ where: credits, select: { id: true } })).map((row) => row.id);
  await prisma.xeroSyncOperation.deleteMany({ where: { localModel: "MemberCredit", localId: { in: creditIds } } });
  const corrections = (await prisma.adminCreditDeductionCorrection.findMany({ where: { memberId: { in: [MEMBER_ID, WINNER_ID] } }, select: { id: true } })).map((row) => row.id);
  await prisma.xeroSyncOperation.deleteMany({ where: { localModel: "AdminCreditDeductionCorrection", localId: { in: corrections } } });
  await prisma.adminCreditDeductionCorrectionLine.deleteMany({ where: { correctionId: { in: corrections } } });
  await prisma.adminCreditDeductionCorrection.deleteMany({ where: { id: { in: corrections } } });
  await prisma.memberCreditNoteAllocation.deleteMany({ where: { appliedToBookingId: { in: [BOOKING_ID, ...m5cBookings] } } });
  // ALP-1430: an allocation record a case ended would make a later case's allocation of the same note a put-back.
  await prisma.xeroObjectLink.deleteMany({ where: { xeroObjectType: "ALLOCATION", metadata: { path: ["creditNoteId"], equals: "m5c-note" } } });
  await prisma.memberCredit.deleteMany({ where: credits });
  await prisma.adminCreditAdjustmentRequest.deleteMany({ where: { memberId: { in: [MEMBER_ID, WINNER_ID] } } });
  await prisma.xeroSyncCursor.deleteMany({ where: { resourceType: "CREDIT_NOTE_OUTSIDE_SPEND_MIRROR", scope: { contains: "m5c-note" } } });
  await prisma.payment.updateMany({ where: { bookingId: BOOKING_ID }, data: { xeroInvoiceId: null, creditAppliedCents: 0 } });
  await prisma.payment.deleteMany({ where: { bookingId: { in: m5cBookings } } });
  await prisma.booking.deleteMany({ where: { id: { in: m5cBookings } } });
  const m5cMembers = { startsWith: M5C_PREFIX };
  await prisma.auditLog.deleteMany({ where: { OR: [{ memberId: m5cMembers }, { actorMemberId: m5cMembers }, { targetId: m5cMembers }] } });
  await prisma.memberAccessRole.deleteMany({ where: { memberId: m5cMembers, NOT: { memberId: APPROVER_ID } } });
  await prisma.member.deleteMany({ where: { id: m5cMembers, NOT: { id: APPROVER_ID } } });
  await prisma.booking.updateMany({ where: { id: BOOKING_ID }, data: { memberId: MEMBER_ID } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.bookingModification.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.openingCreditBatch.deleteMany({ where: { batchKey: "m5b-opening" } });
}

(RUN ? describe : describe.skip)("the app's credit writers post through the engine (#4517)", () => {
  beforeAll(async () => {
    assertSafeM5bRaceDbUrl(RACE_DB_URL);
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    credit = await import("@/lib/member-credit");
    ageUp = await import("@/lib/member-credit-age-up");
    ({ lockMemberCreditLedger } = await import("@/lib/member-credit-ledger-lock"));
    ({ postMemberMoneyEvent, memberMoneyEventKeys } = await import("@/lib/member-money"));
    ({ planBookingChargeEvent } = await import("@/lib/member-money/internal/booking-charges"));
    ({ planCreditApplication } = await import("@/lib/member-money/internal/credit-plan"));
    ({ postUnjournaledBookingCreditApplications, postMemberMergeTransfer } = await import("@/lib/member-money/doors"));
    await prisma.member.deleteMany({ where: { id: { in: [MEMBER_ID, OFFICER_ID, WINNER_ID, APPROVER_ID] } } }).catch(() => undefined);
    for (const id of [MEMBER_ID, OFFICER_ID, WINNER_ID, APPROVER_ID]) {
      await prisma.member.create({
        data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Credit", lastName: "Writer", ageTier: "ADULT" },
      });
    }
    // M5c: the approver also runs the real merges, which need an admin.
    await prisma.member.update({ where: { id: APPROVER_ID }, data: { role: "ADMIN", canLogin: true, accessRoles: { create: { role: "ADMIN" } } } });
    await prisma.lodge.create({ data: { id: LODGE_ID, name: "M5b Lodge", slug: "m5b-lodge" } }).catch(() => undefined);
    await prisma.booking.create({
      data: { id: BOOKING_ID, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: NIGHT, checkOut: CHECK_OUT, status: "CONFIRMED", totalPriceCents: 20_000, finalPriceCents: 20_000 },
    }).catch(() => undefined);
    // An application locks the booking's one payment row. A grant does not.
    await prisma.payment.create({ data: { id: "m5b-payment", bookingId: BOOKING_ID, amountCents: 20_000, status: "PENDING" } }).catch(() => undefined);
  });

  /** What the closing conservation report must find, by class. Only a case that breaks the books on purpose sets it. */
  let expectedDifferences: string[] = [];

  beforeEach(async () => {
    expectedDifferences = [];
    await clean();
  });

  /** The report as `booking-ledger:census` runs it: PostgreSQL refuses any write inside this snapshot. */
  async function creditBalanceDifferences() {
    const { listUnjournaledCreditRows, readCreditBalanceCensus } = await import("@/lib/member-money");
    const { withReadOnlySnapshot } = await import("@/lib/read-only-snapshot");
    const census = await withReadOnlySnapshot(prisma, async (tx) => readCreditBalanceCensus(tx, await listUnjournaledCreditRows(tx)));
    return census.differences.filter(({ memberId }) => memberId === MEMBER_ID || memberId === WINNER_ID || memberId?.startsWith(M5C_PREFIX));
  }

  // MUTATION: post any writer's event at other cents than its row, or drop the unjournaled subtraction, and the cases fail here.
  afterEach(async () => {
    expect((await creditBalanceDifferences()).map((difference) => difference.class).sort()).toEqual(expectedDifferences);
  });

  afterAll(async () => {
    if (!prisma) return;
    await clean();
    await prisma.payment.deleteMany({ where: { bookingId: BOOKING_ID } });
    await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
    await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
    await prisma.auditLog.deleteMany({ where: { OR: [{ memberId: { in: [OFFICER_ID, APPROVER_ID] } }, { actorMemberId: { in: [OFFICER_ID, APPROVER_ID] } }] } });
    await prisma.memberAccessRole.deleteMany({ where: { memberId: APPROVER_ID } });
    await prisma.member.deleteMany({ where: { id: { in: [MEMBER_ID, OFFICER_ID, WINNER_ID, APPROVER_ID] } } });
  });

  /**
   * Hold the member's credit key on one connection; start `run` on another only once the key is held,
   * then prove it waits on that advisory key (an ungranted advisory lock in `pg_locks`), and finishes
   * only after the holder lets go.
   */
  async function expectBlockedByCreditKey(run: (tx: Prisma.TransactionClient) => Promise<unknown>, writers = 1): Promise<void> {
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let signalHeld: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { signalHeld = resolve; });
    const holder = prisma.$transaction(async (tx) => {
      await lockMemberCreditLedger(MEMBER_ID, tx);
      signalHeld();
      await hold;
    }, { timeout: 20_000 });
    await held;
    let finished = false;
    const waiter = prisma.$transaction(async (tx) => {
      await run(tx);
      finished = true;
    }, { timeout: 20_000 });
    let waiting = 0;
    for (let attempt = 0; attempt < 100 && waiting < writers; attempt += 1) {
      const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
          AND classid = hashtext('member-credit-ledger')::oid AND objid = hashtext(${MEMBER_ID})::oid`;
      waiting = row?.waiting ?? 0;
      if (waiting < writers) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const finishedBeforeRelease = finished;
    release();
    await Promise.all([holder, waiter]);
    expect(waiting).toBe(writers);
    expect(finishedBeforeRelease).toBe(false);
    expect(finished).toBe(true);
  }

  it("posts a reduction grant once, and a later call with a new effectiveAt does not post it again", async () => {
    await postCharge(20_000);
    await prisma.bookingModification.create({ data: { id: "m5b-mod", bookingId: BOOKING_ID, memberId: OFFICER_ID, modificationType: "GUEST_REMOVE", previousData: {}, newData: {} } });
    await prisma.$transaction((tx) => credit.createBookingModificationCredit(MEMBER_ID, 1_500, BOOKING_ID, "m5b-mod", undefined, tx, undefined, journal));
    const later = memberMoneyTestContext({ effectiveAt: "2026-07-02T00:00:00.000Z" });
    await prisma.$transaction((tx) => credit.createBookingModificationCredit(MEMBER_ID, 1_500, BOOKING_ID, "m5b-mod", undefined, tx, undefined, later));
    const row = await prisma.memberCredit.findUniqueOrThrow({ where: { sourceBookingModificationId: "m5b-mod" }, select: { id: true } });
    const events = await creditEvents(row.id);
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe("CREDIT_GRANT");
  });

  it("posts an application once the charge exists, and a later pass does not post it again", async () => {
    await prisma.openingCreditBatch.create({ data: { batchKey: "m5b-opening", totalCents: 4_000, rowCount: 1, negativeCreditCountAtPost: 0, postedById: OFFICER_ID } });
    const batch = await prisma.openingCreditBatch.findUniqueOrThrow({ where: { batchKey: "m5b-opening" }, select: { id: true } });
    await prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(MEMBER_ID, tx);
      await credit.postOpeningCreditRows(tx, {
        batchId: batch.id, approvedById: OFFICER_ID, journal,
        credits: [{ memberId: MEMBER_ID, amountCents: 4_000, description: "Opening balance" }],
      });
    });
    await prisma.$transaction((tx) => credit.applyCreditToBooking(MEMBER_ID, 1_000, BOOKING_ID, tx, CLUB_FORMAT_TEST, { journal }));
    const applied = await prisma.memberCredit.findFirstOrThrow({ where: { memberId: MEMBER_ID, appliedToBookingId: BOOKING_ID, amountCents: { lt: 0 } }, select: { id: true } });
    expect(await creditEvents(applied.id)).toHaveLength(0);
    await postCharge(20_000);
    await prisma.$transaction((tx) => postUnjournaledBookingCreditApplications(tx, journal, BOOKING_ID));
    await prisma.$transaction((tx) => postUnjournaledBookingCreditApplications(tx, journal, BOOKING_ID));
    expect(await creditEvents(applied.id)).toHaveLength(1);
  });

  it("posts a give-back of a posted application", async () => {
    await postCharge(20_000);
    await prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(MEMBER_ID, tx);
      await credit.createCancellationCredit(tx, MEMBER_ID, 2_000, BOOKING_ID, undefined, journal);
      await credit.applyCreditToBooking(MEMBER_ID, 1_000, BOOKING_ID, tx, CLUB_FORMAT_TEST, { journal });
    });
    await prisma.$transaction((tx) => credit.giveBackAppliedCredit({
      memberId: MEMBER_ID, bookingId: BOOKING_ID, format: CLUB_FORMAT_TEST, journal,
      description: "Given back", giveBackCentsOf: () => 400,
    }, tx));
    const given = await prisma.memberCredit.findFirstOrThrow({ where: { memberId: MEMBER_ID, appliedToBookingId: BOOKING_ID, amountCents: { gt: 0 } }, select: { id: true } });
    expect(await creditEvents(given.id)).toHaveLength(1);
  });

  it("posts a restore linked to the application it gives back", async () => {
    await postCharge(20_000);
    await prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(MEMBER_ID, tx);
      await credit.createCancellationCredit(tx, MEMBER_ID, 2_000, BOOKING_ID, undefined, journal);
      await credit.applyCreditToBooking(MEMBER_ID, 1_000, BOOKING_ID, tx, CLUB_FORMAT_TEST, { journal });
    });
    const applied = await prisma.memberCredit.findFirstOrThrow({ where: { appliedToBookingId: BOOKING_ID, amountCents: { lt: 0 } }, select: { id: true } });
    const restored = await prisma.$transaction((tx) => credit.restoreCreditFromBooking(MEMBER_ID, BOOKING_ID, tx, undefined, undefined, journal));
    expect(restored).toBe(1_000);
    const row = await prisma.memberCredit.findUniqueOrThrow({ where: { restoredFromBookingId: BOOKING_ID }, select: { id: true } });
    const events = await creditEvents(row.id);
    expect(events.map((event) => event.kind)).toEqual(["CREDIT_RESTORE"]);
    expect(events[0]?.journal?.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKind: "CREDIT", sourceId: applied.id, sourceVersion: "restore" }),
    ]));
  });

  it("posts an opening grant and an age-up grant once each", async () => {
    await prisma.openingCreditBatch.create({ data: { batchKey: "m5b-opening", totalCents: 800, rowCount: 1, negativeCreditCountAtPost: 0, postedById: OFFICER_ID } });
    const batch = await prisma.openingCreditBatch.findUniqueOrThrow({ where: { batchKey: "m5b-opening" }, select: { id: true } });
    const posted = await prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(MEMBER_ID, tx);
      await credit.postOpeningCreditRows(tx, { batchId: batch.id, approvedById: OFFICER_ID, journal, credits: [{ memberId: MEMBER_ID, amountCents: 800, description: "Opening balance" }] });
      const opened = await tx.memberCredit.findFirstOrThrow({ where: { openingCreditBatchId: batch.id }, select: { id: true } });
      const aged = await ageUp.postAgeUpCreditLot(tx, { adjustmentId: "m5b-age", memberId: MEMBER_ID, amountCents: 300, description: "Age-up credit", format: CLUB_FORMAT_TEST, journal });
      return { openedId: opened.id, agedId: aged.id };
    });
    // The journal rows commit with the credit. Another connection cannot see them until then.
    expect(await creditEvents(posted.openedId)).toHaveLength(1);
    expect(await creditEvents(posted.agedId)).toHaveLength(1);
  });

  it("blocks a second connection on the member's credit key while an application posts", async () => {
    await postCharge(20_000);
    await prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(MEMBER_ID, tx);
      await credit.createCancellationCredit(tx, MEMBER_ID, 2_000, BOOKING_ID, undefined, journal);
    });
    await expectBlockedByCreditKey((tx) => credit.applyCreditToBooking(MEMBER_ID, 100, BOOKING_ID, tx, CLUB_FORMAT_TEST, { journal }));
    const applied = await prisma.memberCredit.findFirstOrThrow({ where: { appliedToBookingId: BOOKING_ID, amountCents: { lt: 0 } }, select: { id: true } });
    expect(await creditEvents(applied.id)).toHaveLength(1);
  });

  it("blocks a reduction mint on the member's credit key it now takes, and posts its grant once", async () => {
    await postCharge(20_000);
    await prisma.bookingModification.create({ data: { id: "m5b-mod", bookingId: BOOKING_ID, memberId: OFFICER_ID, modificationType: "GUEST_REMOVE", previousData: {}, newData: {} } });
    await expectBlockedByCreditKey((tx) => credit.createBookingModificationCredit(MEMBER_ID, 1_500, BOOKING_ID, "m5b-mod", undefined, tx, undefined, journal));
    const row = await prisma.memberCredit.findUniqueOrThrow({ where: { sourceBookingModificationId: "m5b-mod" }, select: { id: true } });
    expect(await creditEvents(row.id)).toHaveLength(1);
  });

  it("blocks the after-charge hook on the member's credit key, and posts the pending application once", async () => {
    // An opening lot posts with no charge; the application before the charge is left for the hook.
    await prisma.openingCreditBatch.create({ data: { batchKey: "m5b-opening", totalCents: 4_000, rowCount: 1, negativeCreditCountAtPost: 0, postedById: OFFICER_ID } });
    const batch = await prisma.openingCreditBatch.findUniqueOrThrow({ where: { batchKey: "m5b-opening" }, select: { id: true } });
    await prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(MEMBER_ID, tx);
      await credit.postOpeningCreditRows(tx, {
        batchId: batch.id, approvedById: OFFICER_ID, journal,
        credits: [{ memberId: MEMBER_ID, amountCents: 4_000, description: "Opening balance" }],
      });
    });
    await prisma.$transaction((tx) => credit.applyCreditToBooking(MEMBER_ID, 1_000, BOOKING_ID, tx, CLUB_FORMAT_TEST, { journal }));
    await postCharge(20_000);
    await expectBlockedByCreditKey((tx) => postUnjournaledBookingCreditApplications(tx, journal, BOOKING_ID));
    const applied = await prisma.memberCredit.findFirstOrThrow({ where: { appliedToBookingId: BOOKING_ID, amountCents: { lt: 0 } }, select: { id: true } });
    expect(await creditEvents(applied.id)).toHaveLength(1);
  });

  it("after a member merge, a give-back, an application and a restore still commit and post nothing", async () => {
    await postCharge(20_000);
    await prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(MEMBER_ID, tx);
      await credit.createCancellationCredit(tx, MEMBER_ID, 2_000, BOOKING_ID, undefined, journal);
      await credit.applyCreditToBooking(MEMBER_ID, 1_000, BOOKING_ID, tx, CLUB_FORMAT_TEST, { journal });
    });
    const applied = await prisma.memberCredit.findFirstOrThrow({ where: { appliedToBookingId: BOOKING_ID, amountCents: { lt: 0 } }, select: { id: true } });
    expect(await creditEvents(applied.id)).toHaveLength(1);
    // Without the merge's credit transfer the report names the lot left behind and both members' totals.
    expectedDifferences = ["LOT_ON_ANOTHER_MEMBER", "MEMBER_BALANCE_UNEXPLAINED", "MEMBER_BALANCE_UNEXPLAINED"];
    // The merge as `member-merge.ts` leaves it: D4's receivable transfer, the rows and the booking on the winner,
    // and the credit lines and the root charge still naming the merged-away member.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await postMemberMergeTransfer(tx, journal, { fromMemberId: MEMBER_ID, toMemberId: WINNER_ID, actorMemberId: OFFICER_ID });
      await tx.memberCredit.updateMany({ where: { memberId: MEMBER_ID }, data: { memberId: WINNER_ID } });
      await tx.booking.update({ where: { id: BOOKING_ID }, data: { memberId: WINNER_ID } });
    });
    await prisma.$transaction((tx) => credit.giveBackAppliedCredit({
      memberId: WINNER_ID, bookingId: BOOKING_ID, format: CLUB_FORMAT_TEST, journal,
      description: "Given back", giveBackCentsOf: () => 400,
    }, tx));
    const given = await prisma.memberCredit.findFirstOrThrow({ where: { appliedToBookingId: BOOKING_ID, amountCents: { gt: 0 } }, select: { id: true } });
    expect(await creditEvents(given.id)).toHaveLength(0);
    await prisma.$transaction((tx) => credit.applyCreditToBooking(WINNER_ID, 100, BOOKING_ID, tx, CLUB_FORMAT_TEST, { journal }));
    const second = await prisma.memberCredit.findFirstOrThrow({ where: { appliedToBookingId: BOOKING_ID, amountCents: -100 }, select: { id: true } });
    expect(await creditEvents(second.id)).toHaveLength(0);
    await prisma.$transaction((tx) => credit.restoreCreditFromBooking(WINNER_ID, BOOKING_ID, tx, undefined, undefined, journal));
    const restore = await prisma.memberCredit.findUniqueOrThrow({ where: { restoredFromBookingId: BOOKING_ID }, select: { id: true } });
    expect(await creditEvents(restore.id)).toHaveLength(0);
  });

  it("after a member merge, the keeper's own posted credit applied to the merged booking still commits and posts nothing", async () => {
    // The keeper's lot is posted and its own; only the root charge still names the merged-away member.
    await postCharge(20_000);
    await prisma.openingCreditBatch.create({ data: { batchKey: "m5b-opening", totalCents: 2_000, rowCount: 1, negativeCreditCountAtPost: 0, postedById: OFFICER_ID } });
    const batch = await prisma.openingCreditBatch.findUniqueOrThrow({ where: { batchKey: "m5b-opening" }, select: { id: true } });
    await prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(WINNER_ID, tx);
      await credit.postOpeningCreditRows(tx, {
        batchId: batch.id, approvedById: OFFICER_ID, journal,
        credits: [{ memberId: WINNER_ID, amountCents: 2_000, description: "Opening balance" }],
      });
    });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      await postMemberMergeTransfer(tx, journal, { fromMemberId: MEMBER_ID, toMemberId: WINNER_ID, actorMemberId: OFFICER_ID });
      await tx.booking.update({ where: { id: BOOKING_ID }, data: { memberId: WINNER_ID } });
    });
    await prisma.$transaction((tx) => credit.applyCreditToBooking(WINNER_ID, 500, BOOKING_ID, tx, CLUB_FORMAT_TEST, { journal }));
    const applied = await prisma.memberCredit.findFirstOrThrow({ where: { appliedToBookingId: BOOKING_ID, amountCents: { lt: 0 } }, select: { id: true } });
    expect(await creditEvents(applied.id)).toHaveLength(0);
  });

  it("spends a later posted lot after a give-back, which is not itself a lot", async () => {
    await postCharge(20_000);
    await prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(MEMBER_ID, tx);
      await credit.createCancellationCredit(tx, MEMBER_ID, 1_000, BOOKING_ID, undefined, journal);
      await credit.applyCreditToBooking(MEMBER_ID, 1_000, BOOKING_ID, tx, CLUB_FORMAT_TEST, { journal });
    });
    await prisma.$transaction((tx) => credit.giveBackAppliedCredit({
      memberId: MEMBER_ID, bookingId: BOOKING_ID, format: CLUB_FORMAT_TEST, journal,
      description: "Given back", giveBackCentsOf: () => 1_000,
    }, tx));
    await prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(MEMBER_ID, tx);
      await credit.createCancellationCredit(tx, MEMBER_ID, 1_000, BOOKING_ID, undefined, journal);
    });
    await prisma.$transaction((tx) => credit.applyCreditToBooking(MEMBER_ID, 1_500, BOOKING_ID, tx, CLUB_FORMAT_TEST, { journal }));
    const applied = await prisma.memberCredit.findMany({
      where: { memberId: MEMBER_ID, appliedToBookingId: BOOKING_ID, amountCents: { lt: 0 } },
      select: { id: true },
    });
    expect(applied).toHaveLength(2);
    for (const row of applied) expect(await creditEvents(row.id)).toHaveLength(1);
  });

  it("leaves an application unjournaled when a give-back already reduced it, and still commits", async () => {
    await prisma.openingCreditBatch.create({ data: { batchKey: "m5b-opening", totalCents: 4_000, rowCount: 1, negativeCreditCountAtPost: 0, postedById: OFFICER_ID } });
    const batch = await prisma.openingCreditBatch.findUniqueOrThrow({ where: { batchKey: "m5b-opening" }, select: { id: true } });
    await prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(MEMBER_ID, tx);
      await credit.postOpeningCreditRows(tx, {
        batchId: batch.id, approvedById: OFFICER_ID, journal,
        credits: [{ memberId: MEMBER_ID, amountCents: 4_000, description: "Opening balance" }],
      });
    });
    await prisma.$transaction((tx) => credit.applyCreditToBooking(MEMBER_ID, 1_000, BOOKING_ID, tx, CLUB_FORMAT_TEST, { journal }));
    await prisma.$transaction((tx) => credit.giveBackAppliedCredit({
      memberId: MEMBER_ID, bookingId: BOOKING_ID, format: CLUB_FORMAT_TEST, journal,
      description: "Given back", giveBackCentsOf: () => 400,
    }, tx));
    await postCharge(20_000);
    await expect(prisma.$transaction((tx) => postUnjournaledBookingCreditApplications(tx, journal, BOOKING_ID))).resolves.toBeUndefined();
    const applied = await prisma.memberCredit.findFirstOrThrow({ where: { appliedToBookingId: BOOKING_ID, amountCents: { lt: 0 } }, select: { id: true } });
    expect(await creditEvents(applied.id)).toHaveLength(0);
  });

  it("leaves a grant unjournaled when the booking has no charge", async () => {
    const id = await prisma.$transaction((tx) => credit.createCancellationCredit(tx, MEMBER_ID, 500, BOOKING_ID, undefined, journal));
    expect(await prisma.memberCredit.findUnique({ where: { id }, select: { id: true } })).not.toBeNull();
    expect(await creditEvents(id)).toHaveLength(0);
  });

  it("leaves an application unjournaled when an older lot was never posted", async () => {
    await prisma.$transaction((tx) => credit.createCancellationCredit(tx, MEMBER_ID, 500, BOOKING_ID));
    await postCharge(20_000);
    await prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(MEMBER_ID, tx);
      await credit.createCancellationCredit(tx, MEMBER_ID, 500, BOOKING_ID, undefined, journal);
    });
    await prisma.$transaction((tx) => credit.applyCreditToBooking(MEMBER_ID, 100, BOOKING_ID, tx, CLUB_FORMAT_TEST, { journal }));
    const applied = await prisma.memberCredit.findFirstOrThrow({ where: { appliedToBookingId: BOOKING_ID, amountCents: { lt: 0 } }, select: { id: true } });
    expect(await creditEvents(applied.id)).toHaveLength(0);
  });

  it("leaves an application unjournaled when the journal holds less than the member's balance, and the lot stays non-negative", async () => {
    await postCharge(20_000);
    const grantId = await prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(MEMBER_ID, tx);
      return credit.createCancellationCredit(tx, MEMBER_ID, 2_000, BOOKING_ID, undefined, journal);
    });
    // A spend with no credit row behind it: exactly what the closing report exists to name.
    expectedDifferences = ["MEMBER_BALANCE_UNEXPLAINED"];
    await prisma.$transaction(async (tx) => {
      await lockMemberCreditLedger(MEMBER_ID, tx);
      await postMemberMoneyEvent(tx, journal, planCreditApplication({
        memberId: MEMBER_ID, memberCreditId: "m5b-direct-apply", origin: "APP", reason: "spent in the journal only",
        booking: { bookingId: BOOKING_ID, lodgeId: LODGE_ID }, obligationKey: memberMoneyEventKeys.bookingCharge(BOOKING_ID),
        slices: [{ creditLotId: grantId, cents: 1_500 }],
      }));
    });
    await prisma.$transaction((tx) => credit.applyCreditToBooking(MEMBER_ID, 1_000, BOOKING_ID, tx, CLUB_FORMAT_TEST, { journal }));
    const applied = await prisma.memberCredit.findFirstOrThrow({ where: { appliedToBookingId: BOOKING_ID, amountCents: { lt: 0 } }, select: { id: true } });
    expect(await creditEvents(applied.id)).toHaveLength(0);
    const remaining = await prisma.memberMoneyLine.groupBy({
      by: ["side"], where: { creditLotId: grantId, account: "MEMBER_CREDIT" }, _sum: { amountCents: true },
    });
    const net = remaining.reduce((sum, row) => sum + (row.side === "CREDIT" ? (row._sum.amountCents ?? 0) : -(row._sum.amountCents ?? 0)), 0);
    expect(net).toBe(500);
  });

  it("leaves a give-back unjournaled when no posted application covers it", async () => {
    await prisma.memberCredit.create({ data: { memberId: MEMBER_ID, amountCents: 2_000, type: "ADMIN_ADJUSTMENT", description: "balance" } });
    await prisma.$transaction((tx) => credit.applyCreditToBooking(MEMBER_ID, 1_000, BOOKING_ID, tx, CLUB_FORMAT_TEST));
    await prisma.$transaction((tx) => credit.giveBackAppliedCredit({
      memberId: MEMBER_ID, bookingId: BOOKING_ID, format: CLUB_FORMAT_TEST, journal,
      description: "Given back", giveBackCentsOf: () => 400,
    }, tx));
    const given = await prisma.memberCredit.findFirstOrThrow({ where: { appliedToBookingId: BOOKING_ID, amountCents: { gt: 0 } }, select: { id: true } });
    expect(await creditEvents(given.id)).toHaveLength(0);
  });

  it("leaves a restore unjournaled when the applying row was never posted", async () => {
    await prisma.memberCredit.create({ data: { memberId: MEMBER_ID, amountCents: 2_000, type: "ADMIN_ADJUSTMENT", description: "balance" } });
    await prisma.$transaction((tx) => credit.applyCreditToBooking(MEMBER_ID, 1_000, BOOKING_ID, tx, CLUB_FORMAT_TEST));
    const restored = await prisma.$transaction((tx) => credit.restoreCreditFromBooking(MEMBER_ID, BOOKING_ID, tx, undefined, undefined, journal));
    expect(restored).toBe(1_000);
    const row = await prisma.memberCredit.findUniqueOrThrow({ where: { restoredFromBookingId: BOOKING_ID }, select: { id: true } });
    expect(await creditEvents(row.id)).toHaveLength(0);
  });

  it("leaves an opening reversal unjournaled when the grant was never posted", async () => {
    await prisma.openingCreditBatch.create({ data: { batchKey: "m5b-opening", totalCents: 800, rowCount: 1, negativeCreditCountAtPost: 0, postedById: OFFICER_ID } });
    const batch = await prisma.openingCreditBatch.findUniqueOrThrow({ where: { batchKey: "m5b-opening" }, select: { id: true } });
    await prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(MEMBER_ID, tx);
      await credit.postOpeningCreditRows(tx, { batchId: batch.id, approvedById: OFFICER_ID, credits: [{ memberId: MEMBER_ID, amountCents: 800, description: "Opening balance" }] });
    });
    const grant = await prisma.memberCredit.findFirstOrThrow({ where: { openingCreditBatchId: batch.id, amountCents: { gt: 0 } }, select: { id: true, amountCents: true } });
    await prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(MEMBER_ID, tx);
      await credit.reverseOpeningCreditRows(tx, {
        batchId: batch.id, approvedById: OFFICER_ID, format: CLUB_FORMAT_TEST, journal, reason: "Wrong file",
        credits: [{ id: grant.id, memberId: MEMBER_ID, amountCents: grant.amountCents }],
      });
    });
    expect(await creditEvents(grant.id)).toHaveLength(0);
    expect(await prisma.memberCredit.count({ where: { openingCreditBatchId: batch.id, amountCents: { lt: 0 } } })).toBe(1);
  });

  // ---------------------------------------------------------------------------------------------
  // M5c (#4517): the writers M5b left unwired.
  // ---------------------------------------------------------------------------------------------

  /** What the journal holds on one lot for one member: credits less debits. */
  async function lotRemaining(memberId: string, creditLotId: string): Promise<number> {
    const rows = await prisma.memberMoneyLine.groupBy({ by: ["side"], where: { account: "MEMBER_CREDIT", memberId, creditLotId }, _sum: { amountCents: true } });
    return rows.reduce((sum, row) => sum + (row.side === "CREDIT" ? 1 : -1) * (row._sum.amountCents ?? 0), 0);
  }

  /** A posted R09 lot of `cents` for MEMBER_ID on the charged booking. */
  async function postedLot(cents: number): Promise<string> {
    return prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(MEMBER_ID, tx);
      return credit.createCancellationCredit(tx, MEMBER_ID, cents, BOOKING_ID, undefined, journal);
    });
  }

  async function adjustmentRequest(id: string, amountCents: number, extra: Prisma.AdminCreditAdjustmentRequestUncheckedCreateInput["grantAccount"] = null) {
    await prisma.adminCreditAdjustmentRequest.create({ data: {
      id, memberId: MEMBER_ID, amountCents, description: `M5c ${id}`, grantAccount: extra, idempotencyKey: id, requestedById: OFFICER_ID,
    } });
  }

  it("posts an officer's approved goodwill grant once as R11 from GOODWILL, and a second approval adds nothing", async () => {
    await adjustmentRequest("m5c-grant", 1_200, "GOODWILL");
    const approved = await credit.reviewAdminAdjustmentRequest(MEMBER_ID, "m5c-grant", "APPROVE", APPROVER_ID);
    await expect(credit.reviewAdminAdjustmentRequest(MEMBER_ID, "m5c-grant", "APPROVE", APPROVER_ID)).rejects.toThrow(/already been reviewed/);
    const events = await creditEvents(approved.credit!.id);
    expect(events.map((event) => event.kind)).toEqual(["CREDIT_GRANT"]);
    const debit = await prisma.memberMoneyLine.findFirstOrThrow({ where: { journal: { eventId: events[0]!.id }, side: "DEBIT" }, select: { account: true, amountCents: true } });
    expect(debit).toEqual({ account: "GOODWILL", amountCents: 1_200 });
    expect(await lotRemaining(MEMBER_ID, approved.credit!.id)).toBe(1_200);
  });

  it("commits an approved credit with a blank reason and reports why its journal entry is missing", async () => {
    await adjustmentRequest("m5c-blank", 500, "GOODWILL");
    await prisma.adminCreditAdjustmentRequest.update({ where: { id: "m5c-blank" }, data: { description: "  " } });
    const approved = await credit.reviewAdminAdjustmentRequest(MEMBER_ID, "m5c-blank", "APPROVE", APPROVER_ID);
    const row = await prisma.memberCredit.findUniqueOrThrow({ where: { id: approved.credit!.id } });
    expect(row.amountCents).toBe(500);
    expect(await creditEvents(row.id)).toEqual([]);
    const { listUnjournaledCreditRows } = await import("@/lib/member-money");
    expect(await prisma.$transaction((tx) => listUnjournaledCreditRows(tx))).toContainEqual({
      creditId: row.id, memberId: MEMBER_ID, amountCents: 500, createdAt: expect.any(Date), class: "officer-grant", reason: "incomplete approval",
    });
  });

  it("posts an officer's deduction from the posted lots in use order, never below a lot, and a cancellation reverses it whole", async () => {
    await postCharge(20_000);
    const older = await postedLot(300);
    const newer = await postedLot(1_000);
    await adjustmentRequest("m5c-deduct", -500);
    const approved = await credit.reviewAdminAdjustmentRequest(MEMBER_ID, "m5c-deduct", "APPROVE", APPROVER_ID);
    expect(approved.correctionId).toBeNull();
    const deduction = approved.credit!;
    expect((await creditEvents(deduction.id)).map((event) => event.kind)).toEqual(["ADJUSTMENT"]);
    expect([await lotRemaining(MEMBER_ID, older), await lotRemaining(MEMBER_ID, newer)]).toEqual([0, 800]);

    // The cancellation path with no noted line: only the noteless restore, reversing the request's rows.
    const correction = await prisma.adminCreditDeductionCorrection.create({ data: { requestId: "m5c-deduct", memberId: MEMBER_ID } });
    await prisma.xeroSyncOperation.create({ data: {
      direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "UPDATE", localModel: "AdminCreditDeductionCorrection",
      localId: correction.id, status: "FAILED", queueType: "ADMIN_CREDIT_DEDUCTION_CORRECTION", idempotencyKey: `m5c-${correction.id}`,
    } });
    const { cancelAdminCreditDeductionCorrection } = await import("@/lib/admin-credit-deduction-cancel");
    await cancelAdminCreditDeductionCorrection({ memberId: MEMBER_ID, correctionId: correction.id, adminId: APPROVER_ID });
    expect([await lotRemaining(MEMBER_ID, older), await lotRemaining(MEMBER_ID, newer)]).toEqual([300, 1_000]);
    const restore = await prisma.memberCredit.findFirstOrThrow({ where: { memberId: MEMBER_ID, description: { startsWith: "Credit deduction cancelled" } }, select: { id: true } });
    const { listUnjournaledCreditRows } = await import("@/lib/member-money");
    const findings = await prisma.$transaction((tx) => listUnjournaledCreditRows(tx));
    expect(findings.map((finding) => finding.creditId)).not.toContain(restore.id);
    // The restore row is carried by its reversal, not an unposted lot: an application that needs a newer lot walks past it.
    const latest = await postedLot(500);
    await prisma.$transaction((tx) => credit.applyCreditToBooking(MEMBER_ID, 1_500, BOOKING_ID, tx, CLUB_FORMAT_TEST, { journal }));
    const applied = await prisma.memberCredit.findFirstOrThrow({ where: { appliedToBookingId: BOOKING_ID, amountCents: -1_500 }, select: { id: true } });
    expect(await creditEvents(applied.id)).toHaveLength(1);
    expect(await lotRemaining(MEMBER_ID, latest)).toBe(300);
  });

  it("posts one noted deduction from both reserved lots when they share the note", async () => {
    await postCharge(20_000);
    const first = await postedLot(1_000);
    const second = await postedLot(1_000);
    await prisma.memberCredit.updateMany({ where: { id: { in: [first, second] } }, data: { xeroCreditNoteId: "m5c-shared" } });
    await adjustmentRequest("m5c-shared-deduction", -1_400);
    const approved = await credit.reviewAdminAdjustmentRequest(MEMBER_ID, "m5c-shared-deduction", "APPROVE", APPROVER_ID);
    expect(await creditEvents(approved.credit!.id)).toHaveLength(1);
    expect([await lotRemaining(MEMBER_ID, first), await lotRemaining(MEMBER_ID, second)]).toEqual([0, 600]);
  });

  it("commits a deduction the journal cannot fund, with no event, and leaves every lot non-negative", async () => {
    await postCharge(20_000);
    // An older lot the journal never saw blocks the walk: the deduction skips instead of refusing.
    await prisma.$transaction((tx) => credit.createCancellationCredit(tx, MEMBER_ID, 400, BOOKING_ID));
    const lot = await postedLot(600);
    await adjustmentRequest("m5c-unfunded", -500);
    const approved = await credit.reviewAdminAdjustmentRequest(MEMBER_ID, "m5c-unfunded", "APPROVE", APPROVER_ID);
    expect(await prisma.memberCredit.findUnique({ where: { id: approved.credit!.id }, select: { amountCents: true } })).toEqual({ amountCents: -500 });
    expect(await creditEvents(approved.credit!.id)).toHaveLength(0);
    expect(await lotRemaining(MEMBER_ID, lot)).toBe(600);
    const { listUnjournaledCreditRows } = await import("@/lib/member-money");
    const findings = await prisma.$transaction((tx) => listUnjournaledCreditRows(tx));
    expect(findings.find((finding) => finding.creditId === approved.credit!.id)?.reason).toBe("older unposted lot");
  });

  it("posts a Xero-mirrored applied-credit row as an application from XERO once, and a replay of the repair posts nothing", async () => {
    await postCharge(20_000);
    const lot = await postedLot(1_000);
    await prisma.memberCredit.update({ where: { id: lot }, data: { xeroCreditNoteId: "m5c-note" } });
    await prisma.payment.update({ where: { id: "m5b-payment" }, data: { xeroInvoiceId: "m5c-invoice" } });
    const { repairAccountCreditAllocationBusinessState } = await import("@/lib/xero-inbound/credit-note-repairs");
    await repairAccountCreditAllocationBusinessState("m5c-note", [{ invoiceId: "m5c-invoice", amountCents: 700 }]);
    await repairAccountCreditAllocationBusinessState("m5c-note", [{ invoiceId: "m5c-invoice", amountCents: 700 }]);
    const mirrored = await prisma.memberCredit.findMany({ where: { appliedToBookingId: BOOKING_ID, type: "BOOKING_APPLIED" }, select: { id: true, amountCents: true } });
    expect(mirrored.map((row) => row.amountCents)).toEqual([-700]);
    const events = await prisma.memberMoneyEvent.findMany({ where: { eventKey: memberMoneyEventKeys.credit(mirrored[0]!.id) }, select: { kind: true, origin: true } });
    expect(events).toEqual([{ kind: "CREDIT_APPLICATION", origin: "XERO" }]);
    expect(await lotRemaining(MEMBER_ID, lot)).toBe(300);
    for (let replay = 0; replay < 2; replay++) {
      await repairAccountCreditAllocationBusinessState("m5c-note", [{ invoiceId: "m5c-invoice", amountCents: 400 }]);
    }
    const releases = await prisma.memberCredit.findMany({ where: { appliedToBookingId: BOOKING_ID, amountCents: 300 } });
    expect(releases).toHaveLength(1);
    expect(await creditEvents(releases[0]!.id)).toMatchObject([{ kind: "CREDIT_APPLICATION", origin: "XERO" }]);
    expect(await lotRemaining(MEMBER_ID, lot)).toBe(600);
  });

  it("serialises an approval and a Xero repair queued together on the member's credit key", async () => {
    await postCharge(20_000);
    const lot = await postedLot(1_000);
    await adjustmentRequest("m5c-raced", -600);
    const noted = await postedLot(300);
    await prisma.memberCredit.update({ where: { id: noted }, data: { xeroCreditNoteId: "m5c-note" } });
    await prisma.payment.update({ where: { id: "m5b-payment" }, data: { xeroInvoiceId: "m5c-invoice" } });
    const { repairAccountCreditAllocationBusinessState } = await import("@/lib/xero-inbound/credit-note-repairs");
    await expectBlockedByCreditKey(() => Promise.all([
      credit.reviewAdminAdjustmentRequest(MEMBER_ID, "m5c-raced", "APPROVE", APPROVER_ID),
      repairAccountCreditAllocationBusinessState("m5c-note", [{ invoiceId: "m5c-invoice", amountCents: 300 }]),
    ]), 2);
    const deduction = await prisma.memberCredit.findFirstOrThrow({ where: { approvalRequestId: "m5c-raced" }, select: { id: true } });
    expect(await creditEvents(deduction.id)).toHaveLength(1);
    const mirrored = await prisma.memberCredit.findFirstOrThrow({ where: { appliedToBookingId: BOOKING_ID, amountCents: -300 }, select: { id: true } });
    expect(await creditEvents(mirrored.id)).toHaveLength(1);
    expect(await lotRemaining(MEMBER_ID, lot)).toBe(100);
  });

  it("the conservation report names a row's changed cents, a lot moved to another member and a lot whose row is gone", async () => {
    await postCharge(20_000);
    const changed = await postedLot(300);
    const moved = await postedLot(500);
    const gone = await postedLot(700);
    expect(await creditBalanceDifferences()).toEqual([]);
    await prisma.memberCredit.update({ where: { id: changed }, data: { amountCents: 310 } });
    await prisma.memberCredit.update({ where: { id: moved }, data: { memberId: WINNER_ID } });
    await prisma.memberCredit.delete({ where: { id: gone } });
    expect(await creditBalanceDifferences()).toEqual([
      { class: "JOURNAL_LOT_WITHOUT_ROW", memberId: MEMBER_ID, creditLotId: gone, journalCents: 700 },
      { class: "LOT_ON_ANOTHER_MEMBER", memberId: MEMBER_ID, creditLotId: moved, rowMemberId: WINNER_ID, journalCents: 500 },
      { class: "MEMBER_BALANCE_UNEXPLAINED", memberId: MEMBER_ID, rowCents: 310, waitingCents: 0, journalCents: 1_500, differenceCents: -1_190 },
      { class: "MEMBER_BALANCE_UNEXPLAINED", memberId: WINNER_ID, rowCents: 500, waitingCents: 0, journalCents: 0, differenceCents: 500 },
      { class: "ROW_CENTS_DIFFER", memberId: MEMBER_ID, creditId: changed, rowCents: 310, journalCents: 300 },
    ]);
    expectedDifferences = ["JOURNAL_LOT_WITHOUT_ROW", "LOT_ON_ANOTHER_MEMBER", "MEMBER_BALANCE_UNEXPLAINED", "MEMBER_BALANCE_UNEXPLAINED", "ROW_CENTS_DIFFER"];
  });

  /** Xero's read of note `m5c-note`, `spentCents` of its `totalCents` allocated to an invoice the app has no record of, settled. */
  function noteEvidence(totalCents: number, spentCents: number) {
    return {
      creditNoteId: "m5c-note", status: spentCents >= totalCents ? "PAID" : "AUTHORISED", totalCents, remainingCents: totalCents - spentCents,
      allocations: spentCents > 0 ? [{ invoiceId: "m5c-outside-invoice", cents: spentCents }] : [], payments: [],
      updatedAt: new Date("2026-06-30T23:50:00.000Z"),
    };
  }

  it("writes a mirrored outside spend down as R22 from the note's lot, undoes it as its exact reversal, and skips an undo no whole batch matches", async () => {
    await postCharge(20_000);
    const lot = await postedLot(1_000);
    await prisma.memberCredit.update({ where: { id: lot }, data: { xeroCreditNoteId: "m5c-note" } });
    const { mirrorCreditNoteOutsideSpend } = await import("@/lib/xero-credit-note-mirror");
    const now = new Date("2026-07-01T00:00:00.000Z");
    expect(await mirrorCreditNoteOutsideSpend(noteEvidence(1_000, 1_000), { now })).toMatchObject({ acted: true, action: "written-down", cents: 1_000 });
    const writeDown = await prisma.memberCredit.findFirstOrThrow({ where: { memberId: MEMBER_ID, amountCents: -1_000 }, select: { id: true } });
    expect((await creditEvents(writeDown.id)).map((event) => event.kind)).toEqual(["ADJUSTMENT"]);
    expect(await lotRemaining(MEMBER_ID, lot)).toBe(0);

    // Xero shows 400 still spent: the 600 restore matches no whole batch, so it commits with no reversal.
    expect(await mirrorCreditNoteOutsideSpend(noteEvidence(1_000, 400), { now })).toMatchObject({ acted: true, action: "restored", cents: 600 });
    expect(await lotRemaining(MEMBER_ID, lot)).toBe(0);
    const restore = await prisma.memberCredit.findFirstOrThrow({ where: { memberId: MEMBER_ID, amountCents: 600, type: "ADMIN_ADJUSTMENT" }, select: { id: true } });
    const { listUnjournaledCreditRows } = await import("@/lib/member-money");
    const partial = (await prisma.$transaction((tx) => listUnjournaledCreditRows(tx))).find((finding) => finding.creditId === restore.id);
    expect(partial).toMatchObject({ class: "write-down-reversal", reason: "partial un-spend" });
  });

  it("does not count another lot toward a skipped mirrored write-down in the census", async () => {
    await postCharge(20_000);
    const unrelated = await postedLot(1_000);
    await prisma.$transaction((tx) => credit.createCancellationCredit(tx, MEMBER_ID, 500, BOOKING_ID, "m5c-note"));
    const { mirrorCreditNoteOutsideSpend } = await import("@/lib/xero-credit-note-mirror");
    expect(await mirrorCreditNoteOutsideSpend(noteEvidence(500, 300), { now: new Date("2026-07-01T00:00:00Z") }))
      .toMatchObject({ acted: true, action: "written-down", cents: 300 });
    const row = await prisma.memberCredit.findFirstOrThrow({ where: { memberId: MEMBER_ID, amountCents: -300, xeroCreditNoteId: "m5c-note" } });
    expect(await creditEvents(row.id)).toHaveLength(0);
    const { listUnjournaledCreditRows } = await import("@/lib/member-money");
    const census = await prisma.$transaction((tx) => listUnjournaledCreditRows(tx));
    expect(census.find((finding) => finding.creditId === row.id)?.reason).toBe("over remaining");
    expect(await lotRemaining(MEMBER_ID, unrelated)).toBe(1_000);
  });

  it("restores a whole mirrored write-down as the exact reversal of its batch", async () => {
    await postCharge(20_000);
    const lot = await postedLot(1_000);
    await prisma.memberCredit.update({ where: { id: lot }, data: { xeroCreditNoteId: "m5c-note" } });
    const { mirrorCreditNoteOutsideSpend } = await import("@/lib/xero-credit-note-mirror");
    const now = new Date("2026-07-01T00:00:00.000Z");
    await mirrorCreditNoteOutsideSpend(noteEvidence(1_000, 700), { now });
    expect(await mirrorCreditNoteOutsideSpend(noteEvidence(1_000, 0), { now })).toMatchObject({ acted: true, action: "restored", cents: 700 });
    expect(await lotRemaining(MEMBER_ID, lot)).toBe(1_000);
    const restore = await prisma.memberCredit.findFirstOrThrow({ where: { memberId: MEMBER_ID, amountCents: 700, type: "ADMIN_ADJUSTMENT" }, select: { id: true } });
    const reversals = await prisma.memberMoneyEvent.findMany({ where: { sourceKind: "CREDIT", sourceIdentity: restore.id }, select: { kind: true } });
    expect(reversals).toEqual([{ kind: "REVERSAL" }]);
    // The conservation report holds a row carried by its reversal to that reversal's cents.
    await prisma.memberCredit.update({ where: { id: restore.id }, data: { amountCents: 710 } });
    expect(await creditBalanceDifferences()).toContainEqual({ class: "ROW_CENTS_DIFFER", memberId: MEMBER_ID, creditId: restore.id, rowCents: 710, journalCents: 700 });
    await prisma.memberCredit.update({ where: { id: restore.id }, data: { amountCents: 700 } });
  });

  it.each([true, false])("posts the converge's write-down only after its release (application journaled: %s)", async (journaled) => {
    await postCharge(20_000);
    const lot = await postedLot(1_000);
    await prisma.memberCredit.update({ where: { id: lot }, data: { xeroCreditNoteId: "m5c-note" } });
    await prisma.$transaction((tx) => credit.applyCreditToBooking(MEMBER_ID, 600, BOOKING_ID, tx, CLUB_FORMAT_TEST, journaled ? { journal } : undefined));
    await prisma.memberCreditNoteAllocation.create({ data: { memberCreditId: lot, xeroCreditNoteId: "m5c-note", appliedToBookingId: BOOKING_ID, amountCents: 600 } });
    expect(await lotRemaining(MEMBER_ID, lot)).toBe(journaled ? 400 : 1_000);
    const { convergeCreditNoteSpentOutsideApp } = await import("@/lib/xero-applied-credit-spent-outside-app");
    const result = await convergeCreditNoteSpentOutsideApp({
      bookingId: BOOKING_ID, creditNoteId: "m5c-note", requestedCents: 600,
      xeroAllocations: [{ invoiceId: "m5c-outside-invoice", cents: 600 }], xeroPayments: [], noteTotalCents: 1_000, remainingCents: 400,
    });
    expect(result).toMatchObject({ converged: true, writtenDownCents: 600 });
    const release = await prisma.memberCredit.findFirstOrThrow({ where: { appliedToBookingId: BOOKING_ID, amountCents: 600 }, select: { id: true } });
    const writeDown = await prisma.memberCredit.findFirstOrThrow({ where: { memberId: MEMBER_ID, amountCents: -600, type: "ADMIN_ADJUSTMENT" }, select: { id: true } });
    const posted = async (id: string) => prisma.memberMoneyEvent.findUnique({ where: { eventKey: memberMoneyEventKeys.credit(id) }, select: { kind: true, origin: true } });
    if (!journaled) {
      expect(await posted(release.id)).toBeNull();
      expect(await posted(writeDown.id)).toBeNull();
      const { listUnjournaledCreditRows } = await import("@/lib/member-money");
      const census = await prisma.$transaction((tx) => listUnjournaledCreditRows(tx));
      expect(census.find((finding) => finding.creditId === writeDown.id)?.reason).toBe("unjournaled give-back");
      expect(await lotRemaining(MEMBER_ID, lot)).toBe(1_000);
      return;
    }
    expect(await posted(release.id)).toEqual({ kind: "CREDIT_APPLICATION", origin: "XERO" });
    expect(await posted(writeDown.id)).toEqual({ kind: "ADJUSTMENT", origin: "XERO" });
    // Given back to the lot, then written down from it: what the journal holds is what the member can still spend.
    expect(await lotRemaining(MEMBER_ID, lot)).toBe(400);
  });

  /** A member who can be merged away, with a posted opening lot of `cents`. */
  async function mergeable(tag: string, cents: number): Promise<{ loser: string; keeper: string; lot: string }> {
    const loser = `${M5C_PREFIX}loser-${tag}`;
    const keeper = `${M5C_PREFIX}keeper-${tag}`;
    for (const id of [loser, keeper]) {
      await prisma.member.create({ data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Merge", lastName: id, ageTier: "ADULT" } });
    }
    await prisma.openingCreditBatch.create({ data: { batchKey: "m5b-opening", totalCents: cents, rowCount: 1, negativeCreditCountAtPost: 0, postedById: OFFICER_ID } });
    const batch = await prisma.openingCreditBatch.findUniqueOrThrow({ where: { batchKey: "m5b-opening" }, select: { id: true } });
    await prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(loser, tx);
      await credit.postOpeningCreditRows(tx, { batchId: batch.id, approvedById: OFFICER_ID, journal, credits: [{ memberId: loser, amountCents: cents, description: "Opening balance" }] });
    });
    const lot = await prisma.memberCredit.findFirstOrThrow({ where: { memberId: loser, openingCreditBatchId: batch.id }, select: { id: true } });
    return { loser, keeper, lot: lot.id };
  }

  /** The approver's preview of merging `loser` into `keeper`, which must show no blockers; returns the merge it confirms. */
  async function previewMerge(keeper: string, loser: string): Promise<() => Promise<unknown>> {
    const merging = await import("@/lib/member-merge");
    const preview = await merging.buildMemberMergePreview({ masterId: keeper, loserId: loser, actorMemberId: APPROVER_ID });
    expect(preview.blockers).toEqual([]);
    return () => merging.executeMemberMerge({ masterId: keeper, loserId: loser, actorMemberId: APPROVER_ID, previewToken: preview.previewToken, confirmationText: preview.confirmationPhrase });
  }

  async function merge(keeper: string, loser: string): Promise<unknown> {
    return (await previewMerge(keeper, loser))();
  }

  /** A confirmed booking owned by the keeper, its charge naming the keeper. */
  async function keepersBooking(keeper: string, tag: string): Promise<string> {
    const id = `${M5C_PREFIX}booking-${tag}`;
    await prisma.booking.create({ data: { id, memberId: keeper, lodgeId: LODGE_ID, checkIn: NIGHT, checkOut: CHECK_OUT, status: "CONFIRMED", totalPriceCents: 20_000, finalPriceCents: 20_000 } });
    await prisma.payment.create({ data: { id: `${id}-payment`, bookingId: id, amountCents: 20_000, status: "PENDING" } });
    await postCharge(20_000, id, keeper);
    return id;
  }

  it("moves the merged-away member's lot to the survivor in the journal, so the survivor's application and give-back now post within both caps", async () => {
    const { loser, keeper } = await mergeable("transfer", 2_000);
    const originalBooking = await keepersBooking(loser, "restore");
    await prisma.$transaction((tx) => credit.applyCreditToBooking(loser, 2_000, originalBooking, tx, CLUB_FORMAT_TEST, { journal }));
    expect(await prisma.$transaction((tx) => credit.restoreCreditFromBooking(loser, originalBooking, tx, undefined, undefined, journal))).toBe(2_000);
    const { id: lot } = await prisma.memberCredit.findUniqueOrThrow({ where: { restoredFromBookingId: originalBooking }, select: { id: true } });
    await merge(keeper, loser);
    expect(await prisma.member.findUnique({ where: { id: loser }, select: { id: true } })).toBeNull();
    const transfer = await prisma.memberMoneyEvent.findUniqueOrThrow({ where: { eventKey: memberMoneyEventKeys.mergeCredit(loser, keeper) }, select: { kind: true } });
    expect(transfer.kind).toBe("TRANSFER");
    expect([await lotRemaining(loser, lot), await lotRemaining(keeper, lot)]).toEqual([0, 2_000]);

    const bookingId = await keepersBooking(keeper, "transfer");
    await prisma.$transaction((tx) => credit.applyCreditToBooking(keeper, 1_500, bookingId, tx, CLUB_FORMAT_TEST, { journal }));
    const applied = await prisma.memberCredit.findFirstOrThrow({ where: { appliedToBookingId: bookingId, amountCents: -1_500 }, select: { id: true } });
    expect(await creditEvents(applied.id)).toHaveLength(1);
    await prisma.$transaction((tx) => credit.giveBackAppliedCredit({
      memberId: keeper, bookingId, format: CLUB_FORMAT_TEST, journal, description: "Given back", giveBackCentsOf: () => 600,
    }, tx));
    const given = await prisma.memberCredit.findFirstOrThrow({ where: { appliedToBookingId: bookingId, amountCents: 600 }, select: { id: true } });
    expect(await creditEvents(given.id)).toHaveLength(1);
    // Lot cap: the survivor's lot holds what is left; booking cap: the booking nets what is still applied.
    expect(await lotRemaining(keeper, lot)).toBe(1_100);
    const booking = await prisma.memberMoneyLine.groupBy({ by: ["side"], where: { account: "MEMBER_CREDIT", memberId: keeper, bookingId }, _sum: { amountCents: true } });
    expect(booking.reduce((sum, row) => sum + (row.side === "CREDIT" ? 1 : -1) * (row._sum.amountCents ?? 0), 0)).toBe(-900);
  });

  /** Reverse a whole opening batch as `reverseOpeningCreditBatch` does: every grant row, on whoever now holds it. */
  async function reverseBatch(batchId: string): Promise<void> {
    // Largest first, so the reversal rows are not in the grants' own order and only a pairing by cents matches them.
    const grants = await prisma.memberCredit.findMany({ where: { openingCreditBatchId: batchId, amountCents: { gt: 0 } }, orderBy: { amountCents: "desc" }, select: { id: true, memberId: true, amountCents: true } });
    await prisma.$transaction(async (tx) => {
      for (const memberId of [...new Set(grants.map((grant) => grant.memberId))].sort()) await credit.lockMemberCreditLedger(memberId, tx);
      await credit.reverseOpeningCreditRows(tx, { batchId, approvedById: OFFICER_ID, credits: grants, format: CLUB_FORMAT_TEST, journal });
    });
  }

  it("a posted opening batch reversed whole leaves its negative row neither waiting nor a difference", async () => {
    const { loser, lot } = await mergeable("reversed", 800);
    const { openingCreditBatchId } = await prisma.memberCredit.findUniqueOrThrow({ where: { id: lot }, select: { openingCreditBatchId: true } });
    await reverseBatch(openingCreditBatchId!);
    expect(await lotRemaining(loser, lot)).toBe(0);
    const { listUnjournaledCreditRows } = await import("@/lib/member-money");
    expect((await prisma.$transaction((tx) => listUnjournaledCreditRows(tx))).filter((finding) => finding.memberId === loser)).toEqual([]);
  });

  // MUTATION: pair every negative opening row with the member's first grant of the batch, and the closing report finds a difference.
  it.each([[1_000, 300], [300, 1_000], [500, 500]])("a batch reversed after two of its members merged leaves only the merged-away member's grant waiting (%i and %i)", async (loserCents, keeperCents) => {
    const { loser, keeper, lot } = await mergeable("batch", loserCents);
    const { openingCreditBatchId } = await prisma.memberCredit.findUniqueOrThrow({ where: { id: lot }, select: { openingCreditBatchId: true } });
    await prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(keeper, tx);
      // The batch's other credit. Written and posted alone: the batch writer posts every grant of the batch it is given.
      const other = await tx.memberCredit.create({ data: { memberId: keeper, amountCents: keeperCents, type: "ADMIN_ADJUSTMENT", description: "Opening balance", approvedById: OFFICER_ID, openingCreditBatchId } });
      const { postMemberCreditGrant } = await import("@/lib/member-money/doors");
      await postMemberCreditGrant(tx, journal, {
        rule: "R11", memberId: keeper, memberCreditId: other.id, cents: keeperCents, reason: "Opening balance", classification: "opening",
        approval: { requestId: openingCreditBatchId!, requesterId: OFFICER_ID, approverId: OFFICER_ID, reason: "Opening balance" },
      });
    });
    await merge(keeper, loser);
    await reverseBatch(openingCreditBatchId!);
    const { listUnjournaledCreditRows } = await import("@/lib/member-money");
    const waiting = (await prisma.$transaction((tx) => listUnjournaledCreditRows(tx))).filter((finding) => finding.memberId === keeper);
    expect(waiting.map(({ amountCents, reason }) => ({ amountCents, reason }))).toEqual([{ amountCents: -loserCents, reason: "merged member" }]);
  });

  it("never waits on a held credit key: the merge rolls each attempt back whole, retries, and completes once the holder lets go", async () => {
    const { loser, keeper, lot } = await mergeable("race", 900);
    const runMerge = await previewMerge(keeper, loser);
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let signalHeld: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { signalHeld = resolve; });
    const holder = prisma.$transaction(async (tx) => {
      await lockMemberCreditLedger(loser, tx);
      signalHeld();
      await hold;
      // Still holding the key: the lot row the merge re-points in each attempt is free, so no attempt kept it.
      await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
      await tx.memberCredit.update({ where: { id: lot }, data: { description: "Opening balance (checked)" } });
    }, { timeout: 20_000 });
    await held;
    // The keeper's key sorts first, so each attempt takes it before it finds the loser's key busy.
    const { compareOrdinal } = await import("@/lib/ordinal-order");
    const { tryLockMemberCreditLedgers, MemberCreditLedgerBusyError } = await import("@/lib/member-credit-ledger-lock");
    expect(compareOrdinal(keeper, loser)).toBeLessThan(0);
    const merging = runMerge();
    // Count only probes taken after the merge has rolled back an attempt. Before that the merge is still in its
    // opening phase, holds no credit key, and a free key would prove nothing. Its backend's last statement shows it.
    let rolledBack = false;
    for (let poll = 0; poll < 100 && !rolledBack; poll += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const [seen] = await prisma.$queryRaw<{ backends: number }[]>`
        SELECT count(*)::int AS backends FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND query IN ('ROLLBACK TO SAVEPOINT member_merge_participants_attempt', 'RELEASE SAVEPOINT member_merge_participants_attempt')`;
      rolledBack = (seen?.backends ?? 0) > 0;
    }
    expect(rolledBack, "the merge rolled back an attempt on the busy credit key").toBe(true);
    let advisoryWaits = 0;
    let keeperKeyFree = 0;
    for (let sample = 0; sample < 25; sample += 1) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
      advisoryWaits += row?.waiting ?? 0;
      // A third session tries the keeper's key and lets it go at once: every probe here follows a rolled-back
      // attempt, so a free key means the rollback released it rather than keeping it across retries.
      keeperKeyFree += await prisma.$transaction(async (tx) => {
        try { await tryLockMemberCreditLedgers([keeper], tx); return 1; } catch (error) { if (error instanceof MemberCreditLedgerBusyError) return 0; throw error; }
      });
    }
    expect(advisoryWaits, "the merge tries the credit key and never queues on it").toBe(0);
    expect(keeperKeyFree, "the first sorted key is released between attempts, not kept across retries").toBeGreaterThan(0);
    expect(await prisma.member.findUnique({ where: { id: loser }, select: { id: true } })).not.toBeNull();
    release();
    await holder;
    await merging;
    expect(await prisma.memberCredit.findUniqueOrThrow({ where: { id: lot }, select: { memberId: true, description: true } }))
      .toEqual({ memberId: keeper, description: "Opening balance (checked)" });
    expect([await lotRemaining(loser, lot), await lotRemaining(keeper, lot)]).toEqual([0, 900]);
  });
});
