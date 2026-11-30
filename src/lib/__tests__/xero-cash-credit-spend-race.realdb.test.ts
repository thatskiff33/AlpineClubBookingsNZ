/**
 * #5204 (`INV-PAY-164`, `INV-LOCK-001`): two bookings' allocation workers spend
 * one overpayment-backed credit lot at the same moment, against real
 * PostgreSQL and the stateful Xero fake. The member's credit-ledger lock orders
 * their plans, so the second sees the first's slice: the slices never add up to
 * more than the lot, each booking gets one allocation, and no credit note is
 * ever minted for backed cents, even for the booking the lot cannot cover.
 *
 * Ordinary Vitest runs skip the whole file. It needs the guarded, disposable
 * loopback PostgreSQL the race harness uses, and owns its `race-5204-spend-`
 * fixtures.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { XeroClient } from "xero-node";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { releaseBookingFinancialHistoryForTeardown, releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { XeroFake } from "@/test/providers/xero-fake";
import { xeroTransport } from "@/test/providers/xero-transport";

vi.mock("@/lib/xero-api-usage", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-usage")),
  recordXeroApiUsage: async () => undefined,
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const P = "race-5204-spend";
const MEMBER_ID = `${P}-member`;
const LODGE_ID = `${P}-lodge`;
const BOOKINGS = [`${P}-a`, `${P}-b`] as const;
const CASH_ROW_ID = `${P}-document`;
const LOT_ID = `${P}-lot`;
const LOT_CENTS = 10_000;
const PRICE_CENTS = 15_000;

let db: (typeof import("@/lib/prisma"))["prisma"];
let override: typeof import("@/lib/xero-test-client-override");
let engine: typeof import("@/lib/xero-applied-credit-allocation");
let role: SuiteEnvironmentRoleDeclaration | undefined;

(RUN ? describe : describe.skip)("two spends of one overpayment-backed lot - real PostgreSQL (#5204)", { timeout: 60_000 }, () => {
  let fake: XeroFake;
  let overpaymentId: string;
  const invoices = new Map<string, string>();

  async function clean() {
    await db.xeroSyncOperation.deleteMany({ where: { localId: { in: BOOKINGS.map((id) => `${id}-payment`) } } });
    await db.memberCreditCashAllocation.deleteMany({ where: { appliedToBookingId: { in: [...BOOKINGS] } } });
    await db.memberCreditNoteAllocation.deleteMany({ where: { appliedToBookingId: { in: [...BOOKINGS] } } });
    await releaseBookingJournalForTeardown(db, [...BOOKINGS]);
    await releaseBookingFinancialHistoryForTeardown(db, [...BOOKINGS]);
    await db.memberCredit.deleteMany({ where: { memberId: MEMBER_ID } });
    await db.payment.deleteMany({ where: { bookingId: { in: [...BOOKINGS] } } });
    await db.booking.deleteMany({ where: { id: { in: [...BOOKINGS] } } });
    await db.xeroCashCredit.deleteMany({ where: { id: CASH_ROW_ID } });
  }

  /** A 100.00 backed lot, and two unpaid bookings that applied `applied[i]` of it. */
  async function seed(applied: readonly [number, number]) {
    const session = xeroTransport(fake);
    override.setXeroClientForTests({ tenantId: session.tenantId, xero: session.xero as XeroClient });
    const contactId = fake.createContact(`${P}-contact`, MEMBER_ID).contactID;
    overpaymentId = fake.createCashCredit(`${P}-overpayment`, "OVERPAYMENT", contactId, LOT_CENTS, "2026-06-01").cashCreditID;
    await db.xeroCashCredit.create({
      data: { id: CASH_ROW_ID, kind: "OVERPAYMENT", xeroDocumentId: overpaymentId, xeroContactId: contactId, currencyCode: "NZD", totalCents: LOT_CENTS, remainingCents: LOT_CENTS, syncedAt: new Date("2026-07-01T00:00:00.000Z") },
    });
    await db.memberCredit.create({
      data: { id: LOT_ID, memberId: MEMBER_ID, amountCents: LOT_CENTS, type: "ADMIN_ADJUSTMENT", description: "Overpayment converted to credit", xeroCashCreditId: CASH_ROW_ID },
    });
    for (const [index, bookingId] of BOOKINGS.entries()) {
      const invoiceId = fake.createInvoice(`${bookingId}-invoice`, contactId, PRICE_CENTS).invoiceID;
      invoices.set(bookingId, invoiceId);
      await db.booking.create({
        data: { id: bookingId, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: new Date("2026-09-10T00:00:00.000Z"), checkOut: new Date("2026-09-12T00:00:00.000Z"), status: "PAYMENT_PENDING", totalPriceCents: PRICE_CENTS, finalPriceCents: PRICE_CENTS },
      });
      await db.payment.create({
        data: { id: `${bookingId}-payment`, bookingId, amountCents: PRICE_CENTS - applied[index]!, creditAppliedCents: applied[index]!, source: "INTERNET_BANKING", status: "PENDING", xeroInvoiceId: invoiceId },
      });
      // Written directly: the over-applied case is one a ledger fault, not the app, would make.
      await db.memberCredit.create({
        data: { memberId: MEMBER_ID, amountCents: -applied[index]!, type: "BOOKING_APPLIED", description: "Applied to booking", appliedToBookingId: bookingId },
      });
    }
  }

  /** Both workers released together, as two outbox runners claiming at once would be. */
  async function race() {
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const runs = BOOKINGS.map(async (bookingId) => {
      await barrier;
      return engine.allocateAppliedCreditForBooking(bookingId);
    });
    release();
    return Promise.allSettled(runs);
  }

  const held = async () => (await db.memberCreditCashAllocation.findMany({ where: { memberCreditId: LOT_ID } }))
    .reduce((sum, row) => sum + row.heldCents, 0);
  const allocatedPerInvoice = () => BOOKINGS.map((bookingId) =>
    fake.snapshot().cashAllocations.filter((allocation) => allocation.invoiceID === invoices.get(bookingId)).map((allocation) => allocation.amountCents));

  beforeAll(async () => {
    assertSafeRaceDbUrl(DB_URL, "Xero cash-credit spend race");
    process.env.DATABASE_URL = DB_URL;
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    ({ prisma: db } = await import("@/lib/prisma"));
    override = await import("@/lib/xero-test-client-override");
    engine = await import("@/lib/xero-applied-credit-allocation");
    await clean();
    await db.member.deleteMany({ where: { id: MEMBER_ID } });
    await db.lodgeSettings.deleteMany({ where: { lodgeId: LODGE_ID } });
    await db.lodge.deleteMany({ where: { id: LODGE_ID } });
    await db.member.create({ data: { id: MEMBER_ID, email: `${MEMBER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Spend", lastName: "Race", ageTier: "ADULT" } });
    await db.lodge.create({ data: { id: LODGE_ID, name: "Race 5204 Spend Lodge", slug: P } });
    await db.lodgeSettings.create({ data: { id: LODGE_ID, lodgeId: LODGE_ID, capacity: 10 } });
  });

  beforeEach(async () => {
    await clean();
    invoices.clear();
    fake = new XeroFake(`${P}-`);
  });

  afterAll(async () => {
    try {
      if (!db) return;
      await clean();
      await db.member.deleteMany({ where: { id: MEMBER_ID } });
      await db.lodgeSettings.deleteMany({ where: { lodgeId: LODGE_ID } });
      await db.lodge.deleteMany({ where: { id: LODGE_ID } });
    } finally {
      override?.resetXeroClientForTests();
      role?.restore();
    }
  });

  it("covers both bookings from the one lot when it holds enough, one allocation each", async () => {
    await seed([6_000, 4_000]);

    const results = await race();

    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await held()).toBe(LOT_CENTS);
    expect(allocatedPerInvoice()).toEqual([[6_000], [4_000]]);
    expect(fake.snapshot().cashCredits[0]!.remainingCents).toBe(0);
    expect(fake.snapshot().creditNotes).toEqual([]);
  });

  it("never draws the lot twice: the second spend finds it used and fails, minting nothing", async () => {
    await seed([6_000, 6_000]);

    const results = await race();

    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await held()).toBeLessThanOrEqual(LOT_CENTS);
    expect(allocatedPerInvoice().flat()).toEqual([6_000]);
    expect(fake.snapshot().cashCredits[0]!.remainingCents).toBe(LOT_CENTS - 6_000);
    expect(fake.snapshot().creditNotes).toEqual([]);
  });
});
