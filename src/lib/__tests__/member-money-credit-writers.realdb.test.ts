/**
 * The app's credit writers against real PostgreSQL (#4517, Ledger M5b). Each writer posts one
 * journal event when the engine can take the whole row, a restore links the application it
 * gives back, a second connection blocks on that member's credit key, and a row the engine
 * cannot take still commits with no event. Ordinary Vitest runs skip the file. It uses the
 * guarded race database, like `booking-ledger-credit-sync.realdb.test.ts`.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { MEMBER_MONEY_TEST_TAX_ANCHOR, memberMoneyTestContext } from "./support/member-money-fixtures";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const MEMBER_ID = "m5b-member";
/** The member a merge keeps. `MEMBER_ID` is the one merged away. */
const WINNER_ID = "m5b-winner";
const OFFICER_ID = "m5b-officer";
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
    select: { id: true, eventKey: true, kind: true, journal: { select: { sources: { select: { sourceKind: true, sourceId: true, sourceVersion: true } } } } },
  });
}

async function postCharge(cents: number): Promise<void> {
  // The charge's source is the legacy line. A guest-night line must name a guest; a change fee does not.
  const lineId = `m5b-line-${cents}`;
  const postingKey = `m5b-charge-${cents}`;
  await prisma.bookingLedgerLine.create({
    data: {
      id: lineId, bookingId: BOOKING_ID, lodgeId: LODGE_ID, side: "CHARGE", kind: "CHANGE_FEE",
      sign: 1, quantity: 1, unitCents: cents, amountCents: cents, guestNames: [],
      anchorKind: "CONFIRMATION", anchorId: BOOKING_ID, narration: "M5b charge", postingKey,
    },
  });
  await prisma.$transaction(async (tx) => {
    const plan = planBookingChargeEvent({
      bookingId: BOOKING_ID, lodgeId: LODGE_ID, event: { kind: "confirmation" },
      debtor: { kind: "MEMBER", memberId: MEMBER_ID },
      lines: [{
        id: lineId, bookingId: BOOKING_ID, lodgeId: LODGE_ID, side: "CHARGE", kind: "CHANGE_FEE",
        amountCents: cents, quantity: 1, unitCents: cents, postingKey, reversesLineId: null,
        reversedPostingKey: null, bookingGuestId: null, night: null,
      }],
      liveComponents: [], taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR,
    });
    if (!plan) throw new Error("the charge plan was empty");
    await postMemberMoneyEvent(tx, journal, plan);
  });
}

async function releaseMemberJournals(): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ journalId: string; eventId: string }[]>`
      SELECT DISTINCT l."journalId", j."eventId" FROM "MemberMoneyLine" l
      JOIN "MemberMoneyJournal" j ON j.id = l."journalId" WHERE l."memberId" IN (${MEMBER_ID}, ${WINNER_ID})`;
    if (rows.length === 0) return;
    const journals = rows.map((row) => row.journalId);
    const events = rows.map((row) => row.eventId);
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
    await tx.$executeRaw`DELETE FROM "MemberMoneyApplication" WHERE "journalId" = ANY(${journals}::text[]) OR "obligationId" IN (SELECT id FROM "MemberMoneyObligation" WHERE "journalId" = ANY(${journals}::text[]))`;
    await tx.$executeRaw`DELETE FROM "MemberMoneySourcePosting" WHERE "journalId" = ANY(${journals}::text[])`;
    await tx.$executeRaw`DELETE FROM "MemberMoneyLine" WHERE "journalId" = ANY(${journals}::text[])`;
    await tx.$executeRaw`DELETE FROM "MemberMoneyObligation" WHERE "journalId" = ANY(${journals}::text[])`;
    await tx.$executeRaw`DELETE FROM "MemberMoneySourceLink" WHERE "journalId" = ANY(${journals}::text[])`;
    await tx.$executeRaw`DELETE FROM "MemberMoneyJournal" WHERE id = ANY(${journals}::text[])`;
    await tx.$executeRaw`DELETE FROM "MemberMoneyEvent" WHERE id = ANY(${events}::text[])`;
    await tx.$executeRaw`SET LOCAL session_replication_role = origin`;
  });
}

async function clean(): Promise<void> {
  await releaseBookingJournalForTeardown(prisma, [BOOKING_ID]);
  await releaseMemberJournals();
  await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: BOOKING_ID } });
  const credits: Prisma.MemberCreditWhereInput = { OR: [{ memberId: { in: [MEMBER_ID, WINNER_ID] } }, { sourceBookingId: BOOKING_ID }, { appliedToBookingId: BOOKING_ID }] };
  // #4234: the age-up grant queues its Xero credit note; a later suite's outbox processor refuses a leaked row.
  const creditIds = (await prisma.memberCredit.findMany({ where: credits, select: { id: true } })).map((row) => row.id);
  await prisma.xeroSyncOperation.deleteMany({ where: { localModel: "MemberCredit", localId: { in: creditIds } } });
  await prisma.memberCredit.deleteMany({ where: credits });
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
    await prisma.member.deleteMany({ where: { id: { in: [MEMBER_ID, OFFICER_ID, WINNER_ID] } } }).catch(() => undefined);
    for (const id of [MEMBER_ID, OFFICER_ID, WINNER_ID]) {
      await prisma.member.create({
        data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Credit", lastName: "Writer", ageTier: "ADULT" },
      });
    }
    await prisma.lodge.create({ data: { id: LODGE_ID, name: "M5b Lodge", slug: "m5b-lodge" } }).catch(() => undefined);
    await prisma.booking.create({
      data: { id: BOOKING_ID, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: NIGHT, checkOut: CHECK_OUT, status: "CONFIRMED", totalPriceCents: 20_000, finalPriceCents: 20_000 },
    }).catch(() => undefined);
    // An application locks the booking's one payment row. A grant does not.
    await prisma.payment.create({ data: { id: "m5b-payment", bookingId: BOOKING_ID, amountCents: 20_000, status: "PENDING" } }).catch(() => undefined);
  });

  beforeEach(clean);

  afterAll(async () => {
    if (!prisma) return;
    await clean();
    await prisma.payment.deleteMany({ where: { bookingId: BOOKING_ID } });
    await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
    await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
    await prisma.member.deleteMany({ where: { id: { in: [MEMBER_ID, OFFICER_ID, WINNER_ID] } } });
  });

  /**
   * Hold the member's credit key on one connection; start `run` on another only once the key is held,
   * then prove it waits on that advisory key (an ungranted advisory lock in `pg_locks`), and finishes
   * only after the holder lets go.
   */
  async function expectBlockedByCreditKey(run: (tx: Prisma.TransactionClient) => Promise<unknown>): Promise<void> {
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
    for (let attempt = 0; attempt < 100 && waiting === 0; attempt += 1) {
      const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
      waiting = row?.waiting ?? 0;
      if (waiting === 0) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(waiting, "the second connection waits on an advisory key").toBeGreaterThan(0);
    expect(finished).toBe(false);
    release();
    await Promise.all([holder, waiter]);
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
});
