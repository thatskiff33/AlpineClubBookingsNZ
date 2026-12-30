/**
 * A cancellation's credit restore stays a restore whatever its date (#3879), against real PostgreSQL.
 *
 * The cancellation door (`restoreCreditFromBooking` -> `postMemberCreditRestore`) posts a partial
 * restore dated by the frozen clock, before the 8 Jul 2026 `restoredFromBookingId` marker date, as a
 * `CREDIT_RESTORE` of the restored cents only, linked to the application it gives back. A cash
 * cancellation credit the same day is a grant. A restore row written before the marker existed is
 * classed as a restore by the unjournaled-credit census the later back-post reads (M9), never as a grant,
 * while a pre-marker cash credit on the same booking stays a grant, and a pre-marker restore whose
 * booking had nothing applied is found through its source booking and reported unrestorable.
 * Ordinary Vitest runs skip the file. It uses the guarded race database.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { storedShortBookingId } from "@/lib/booking-reference";
import { cancellationCreditDescription } from "@/lib/cancellation-settled-money";
import { RESTORED_CREDIT_PREFIX } from "@/lib/member-credit-booking-rows";
import { CREDIT_RESTORE_LINK_VERSION } from "@/lib/member-money/internal/credit-plan";
import { releaseBookingJournalForTeardown, releaseMemberJournalsForTeardown } from "./support/booking-financial-history-teardown";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { MEMBER_MONEY_TEST_TAX_ANCHOR, memberMoneyTestContext } from "./support/member-money-fixtures";
import { assertSafeRaceDbUrl } from "./support/race-db-url";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const MEMBER_ID = "race-3879-member";
const LODGE_ID = "race-3879-lodge";
const BOOKING_ID = "race-3879-booking";
/** A second booking with no credit applied, so a restore naming it has nothing to link. */
const BARE_BOOKING_ID = "race-3879-bare-booking";
const PAYMENT_ID = "race-3879-payment";
/** Dated by the frozen clock, 1 Jul 2026. */
const journal = memberMoneyTestContext();
/** The restore marker (`restoredFromBookingId`) arrived on 8 Jul 2026 (#1636). */
const MARKER_DAY = "2026-07-08";

let prisma: PrismaClient;
let credit: typeof import("@/lib/member-credit");
let memberMoney: typeof import("@/lib/member-money");
let planBookingChargeEvent: typeof import("@/lib/member-money/internal/booking-charges").planBookingChargeEvent;

async function postCharge(cents: number): Promise<void> {
  const lineId = "race-3879-line";
  const postingKey = "race-3879-charge";
  await prisma.bookingLedgerLine.create({
    data: {
      id: lineId, bookingId: BOOKING_ID, lodgeId: LODGE_ID, side: "CHARGE", kind: "CHANGE_FEE",
      sign: 1, quantity: 1, unitCents: cents, amountCents: cents, guestNames: [],
      anchorKind: "CONFIRMATION", anchorId: BOOKING_ID, narration: "#3879 charge", postingKey,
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
    await memberMoney.postMemberMoneyEvent(tx, journal, plan);
  });
}

/** A posted cash cancellation credit (the lot), then 1,000c of it applied to the booking. */
async function grantAndApply(): Promise<{ grantId: string; appliedId: string }> {
  await postCharge(20_000);
  const grantId = await prisma.$transaction(async (tx) => {
    await credit.lockMemberCreditLedger(MEMBER_ID, tx);
    const id = await credit.createCancellationCredit(tx, MEMBER_ID, 2_000, BOOKING_ID, undefined, journal);
    await credit.applyCreditToBooking(MEMBER_ID, 1_000, BOOKING_ID, tx, CLUB_FORMAT_TEST, { journal });
    return id;
  });
  const applied = await prisma.memberCredit.findFirstOrThrow({
    where: { memberId: MEMBER_ID, appliedToBookingId: BOOKING_ID, amountCents: { lt: 0 } }, select: { id: true },
  });
  return { grantId, appliedId: applied.id };
}

async function creditEvent(eventKey: string) {
  return prisma.memberMoneyEvent.findUnique({
    where: { eventKey },
    select: {
      kind: true, effectiveDate: true,
      journal: { select: {
        id: true, reversedBy: { select: { id: true } },
        sources: { select: { sourceKind: true, sourceId: true, sourceVersion: true } },
        lines: { where: { account: "MEMBER_CREDIT" }, select: { side: true, amountCents: true, creditLotId: true } },
      } },
    },
  });
}

async function clean(): Promise<void> {
  await releaseBookingJournalForTeardown(prisma, [BOOKING_ID, BARE_BOOKING_ID]);
  await releaseMemberJournalsForTeardown(prisma, [MEMBER_ID]);
  await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: BOOKING_ID } });
  await prisma.memberCredit.deleteMany({
    where: { OR: [{ memberId: MEMBER_ID }, { sourceBookingId: { in: [BOOKING_ID, BARE_BOOKING_ID] } }, { appliedToBookingId: BOOKING_ID }] },
  });
  await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID } });
}

(RUN ? describe : describe.skip)("a credit restore stays a restore whatever its date (#3879)", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "#3879 credit restore");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    credit = await import("@/lib/member-credit");
    memberMoney = await import("@/lib/member-money");
    ({ planBookingChargeEvent } = await import("@/lib/member-money/internal/booking-charges"));
    await prisma.member.deleteMany({ where: { id: MEMBER_ID } }).catch(() => undefined);
    await prisma.member.create({
      data: { id: MEMBER_ID, email: `${MEMBER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Credit", lastName: "Restore", ageTier: "ADULT" },
    });
    await prisma.lodge.create({ data: { id: LODGE_ID, name: "#3879 Lodge", slug: LODGE_ID } }).catch(() => undefined);
    for (const id of [BOOKING_ID, BARE_BOOKING_ID]) {
      await prisma.booking.create({
        data: {
          id, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: new Date("2026-08-01T00:00:00.000Z"),
          checkOut: new Date("2026-08-02T00:00:00.000Z"), status: "CONFIRMED", totalPriceCents: 20_000, finalPriceCents: 20_000,
        },
      }).catch(() => undefined);
    }
    // An application locks the booking's one payment row.
    await prisma.payment.create({ data: { id: PAYMENT_ID, bookingId: BOOKING_ID, amountCents: 20_000, status: "PENDING" } }).catch(() => undefined);
  });

  beforeEach(clean);

  afterAll(async () => {
    if (!prisma) return;
    await clean();
    await prisma.payment.deleteMany({ where: { bookingId: BOOKING_ID } });
    await prisma.booking.deleteMany({ where: { id: { in: [BOOKING_ID, BARE_BOOKING_ID] } } });
    await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
    await prisma.member.deleteMany({ where: { id: MEMBER_ID } });
  });

  it("posts a partial restore before 8 Jul as a CREDIT_RESTORE of the restored cents, linked to the application; the cash credit that day is a grant", async () => {
    const { grantId, appliedId } = await grantAndApply();

    // The cancellation tier keeps 400c of the 1,000c applied: 600c is restored.
    const restored = await prisma.$transaction((tx) => credit.restoreCreditFromBooking(MEMBER_ID, BOOKING_ID, tx, 600, undefined, journal));
    expect(restored).toBe(600);
    const row = await prisma.memberCredit.findUniqueOrThrow({ where: { restoredFromBookingId: BOOKING_ID }, select: { id: true } });

    const restore = await creditEvent(memberMoney.memberMoneyEventKeys.creditRestore(row.id));
    // Posted as a restore only: no grant event for the same row.
    expect(await creditEvent(memberMoney.memberMoneyEventKeys.credit(row.id))).toBeNull();
    expect(restore?.kind).toBe("CREDIT_RESTORE");
    expect(restore!.effectiveDate.toISOString().slice(0, 10) < MARKER_DAY).toBe(true);
    // Member credit for the restored cents only, on the restore's own new lot.
    expect(restore?.journal?.lines).toEqual([{ side: "CREDIT", amountCents: 600, creditLotId: row.id }]);
    expect(restore?.journal?.sources.filter((source) => source.sourceVersion === CREDIT_RESTORE_LINK_VERSION))
      .toEqual([{ sourceKind: "CREDIT", sourceId: appliedId, sourceVersion: CREDIT_RESTORE_LINK_VERSION }]);
    // A partial restore does not reverse the application it links.
    expect((await creditEvent(memberMoney.memberMoneyEventKeys.credit(appliedId)))?.journal?.reversedBy).toBeNull();

    const grant = await creditEvent(memberMoney.memberMoneyEventKeys.credit(grantId));
    expect(grant?.kind).toBe("CREDIT_GRANT");
    expect(grant?.effectiveDate.toISOString()).toBe(restore?.effectiveDate.toISOString());
    expect(await creditEvent(memberMoney.memberMoneyEventKeys.creditRestore(grantId))).toBeNull();
  });

  it("the census classes a restore row written before the marker as a restore, apart from a cash credit the same day", async () => {
    await grantAndApply();
    const preMarkerRow = (bookingId: string, description: string) => prisma.memberCredit.create({
      data: {
        memberId: MEMBER_ID, amountCents: 600, type: "CANCELLATION_REFUND", sourceBookingId: bookingId,
        description, createdAt: new Date("2026-06-20T00:00:00.000Z"),
      },
      select: { id: true },
    });
    // As `restoreCreditFromBooking` wrote it before 8 Jul 2026: no `restoredFromBookingId`.
    const restore = await preMarkerRow(BOOKING_ID, `${RESTORED_CREDIT_PREFIX} ${storedShortBookingId(BOOKING_ID)}`);
    // As `createCancellationCredit` wrote a cash cancellation credit for the same booking that day.
    const cash = await preMarkerRow(BOOKING_ID, cancellationCreditDescription(BOOKING_ID));
    // A pre-marker restore on a booking with nothing applied: found through its source booking, it has no link.
    const bare = await preMarkerRow(BARE_BOOKING_ID, `${RESTORED_CREDIT_PREFIX} ${storedShortBookingId(BARE_BOOKING_ID)}`);

    const findings = await prisma.$transaction((tx) => memberMoney.listUnjournaledCreditRows(tx));
    const byId = (id: string) => findings.find((finding) => finding.creditId === id);
    expect(findings.filter((finding) => finding.memberId === MEMBER_ID)).toHaveLength(3);
    expect(byId(restore.id)).toEqual({ creditId: restore.id, memberId: MEMBER_ID, amountCents: 600, createdAt: expect.any(Date), class: "restore", reason: "unposted grant" });
    expect(byId(cash.id)).toEqual({ creditId: cash.id, memberId: MEMBER_ID, amountCents: 600, createdAt: expect.any(Date), class: "grant", reason: "unposted grant" });
    expect(byId(bare.id)).toEqual({ creditId: bare.id, memberId: MEMBER_ID, amountCents: 600, createdAt: expect.any(Date), class: "restore", reason: "unrestorable link" });
  });
});
