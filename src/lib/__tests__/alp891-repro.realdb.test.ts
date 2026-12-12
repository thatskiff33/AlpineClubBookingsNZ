/** ALP-891 throwaway reproduction (not for commit): an unmarked (pre-8-Jul) restore plus a pre-#3611 snapshot.
 * Run: place at src/lib/__tests__/, then the disposable-postgres wrapper in run.sh. */
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanHistories, createHistoryBooking, historyNames, seedHistoryFixtures, settleHistoryByCard, stripAllLines } from "@/lib/__tests__/support/booking-ledger-history";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";

const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "race-alp891-";
const NAMES = historyNames(PREFIX);
let prisma: PrismaClient;
let backPost: typeof import("@/lib/booking-ledger-back-post");

async function build(id: string, unmark: boolean) {
  const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
  await createHistoryBooking(prisma, NAMES, id, { payment: { amountCents: 15_000, source: "STRIPE", intent: `pi_${id}` } });
  await prisma.payment.update({ where: { id: `${id}-payment` }, data: { creditAppliedCents: 5_000 } });
  await prisma.memberCredit.create({ data: { memberId: NAMES.memberId, amountCents: 5_000, type: "ADMIN_ADJUSTMENT", description: `${PREFIX} opening ${id}` } });
  const credit = await import("@/lib/member-credit");
  await prisma.$transaction((tx) => credit.applyCreditToBooking(NAMES.memberId, 5_000, id, tx, CLUB_FORMAT_TEST));
  await settleHistoryByCard(id, 15_000);
  const { cancelBooking } = await import("@/lib/booking-cancel");
  expect((await cancelBooking(id, NAMES.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "credit")).status).toBe(200);
  const event = await prisma.bookingEvent.findFirstOrThrow({ where: { bookingId: id, type: "CANCELLED" }, select: { id: true, snapshot: true } });
  const before3611 = { ...(event.snapshot as Record<string, unknown>) };
  delete before3611.ledger;
  await prisma.bookingEvent.update({ where: { id: event.id }, data: { snapshot: before3611 as never } });
  if (unmark) await prisma.memberCredit.updateMany({ where: { restoredFromBookingId: id }, data: { restoredFromBookingId: null } });
  await stripAllLines(prisma, id);
  const run = await backPost.runBookingLedgerBackPost({ client: prisma, apply: true, bookingIds: [id] });
  const lines = await prisma.bookingLedgerLine.findMany({ where: { bookingId: id }, select: { kind: true, amountCents: true }, orderBy: { id: "asc" } });
  return { outcome: run.outcomes[0], lines };
}

describe("ALP-891 repro", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "ALP-891");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    backPost = await import("@/lib/booking-ledger-back-post");
    await cleanHistories(prisma, PREFIX);
    await seedHistoryFixtures(prisma, PREFIX);
  }, 300_000);
  afterAll(async () => { if (prisma) await cleanHistories(prisma, PREFIX); }, 120_000);

  it("an unmarked restore posts the same kept figure as a marked one", async () => {
    const marked = await build(`${PREFIX}marked`, false);
    const unmarked = await build(`${PREFIX}unmarked`, true);
    console.log("REPRO", JSON.stringify({ marked, unmarked }, null, 1));
    const fee = (r: typeof marked) => r.lines.filter((l) => l.kind === "CANCELLATION_FEE").map((l) => l.amountCents);
    expect(fee(unmarked)).toEqual(fee(marked)); // main: [] vs [10000]; CANNOT_POST CENSUS_WOULD_NOT_PASS
  }, 300_000);
});
