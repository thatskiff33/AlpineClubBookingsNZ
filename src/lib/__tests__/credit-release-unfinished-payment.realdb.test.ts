/**
 * Real-PostgreSQL proof for ALP-1271 (`INV-ADDPAY-046`, `INV-INT-058`): a
 * credit-release card payment whose worker died after Xero took it is never sent
 * again. The sweep waits while the row could still be a live send, then holds it
 * and tells an officer, and Xero ends with exactly one payment of the card's money.
 *
 * REAL: the sweep, `createXeroPaymentForInvoice`, the invoice read, and the
 * officer's Mark failed and Resolve routes. FAKED: Xero itself (`XeroFake`), which
 * forgets its idempotency keys as Xero does after six minutes.
 * SEEDED: the booking, its card payment, and the dead worker's RUNNING row.
 *
 * Ordinary Vitest runs skip the file. CI's `realdb-all` job runs it. It owns and
 * cleans its own `race-1271-` fixtures.
 */
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { frozenTestNow } from "@/lib/__tests__/helpers/clock";
import type { SuiteEnvironmentRoleDeclaration } from "@/lib/__tests__/helpers/environment-role";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { XeroFake } from "@/test/providers/xero-fake";
import { afterResponseWorkEnded } from "./support/after-response-double";
import { releaseBookingJournalForTeardown } from "./support/booking-financial-history-teardown";
import { raceSession } from "./support/race-session-double";

const alerts = vi.hoisted(() => [] as Array<{ operation: string; errorMessage: string }>);
vi.mock("@/lib/email", async (original) => ({
  ...((await original()) as typeof import("@/lib/email")),
  sendAdminXeroSyncErrorAlert: async (alert: { operation: string; errorMessage: string }) => {
    alerts.push(alert);
  },
}));
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("@/lib/schedule-after-response", async () => (await import("./support/after-response-double")).afterResponseDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const P = "race-1271";
const MEMBER_ID = `${P}-member`;
const OFFICER_ID = `${P}-officer`;
const LODGE_ID = `${P}-lodge`;
const BOOKING_ID = `${P}-booking`;
const PAYMENT_ID = `${P}-payment`;
const ASK_ID = `${P}-ask`;

const INVOICE_CENTS = 20_000;
const CARD_CENTS = 4_000;
const MINUTE_MS = 60_000;

const NOTHING = { recorded: 0, held: 0, failed: 0, waiting: 0, refunded: 0, clearedAtCancel: 0 };

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let xeroOverride: typeof import("@/lib/xero-test-client-override");
let role: SuiteEnvironmentRoleDeclaration | undefined;
let fake: XeroFake;
let invoiceId = "";

(RUN ? describe : describe.skip)(
  "a credit-release payment whose worker died is never sent to Xero again — real PostgreSQL (ALP-1271)",
  { timeout: 90_000 },
  () => {
    async function clearRun() {
      await prisma.alertCooldown.deleteMany({ where: { key: { contains: P } } });
      await releaseBookingJournalForTeardown(prisma, [BOOKING_ID]);
      await prisma.bookingLedgerLine.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: BOOKING_ID } });
      await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: BOOKING_ID }, { memberId: OFFICER_ID }] } });
      await prisma.xeroObjectLink.deleteMany({ where: { localId: { startsWith: P } } });
      await prisma.xeroSyncOperation.deleteMany({ where: { localId: { startsWith: P } } });
      await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT_ID } });
      await prisma.payment.deleteMany({ where: { id: PAYMENT_ID } });
    }

    async function deleteFixtures() {
      await clearRun();
      await prisma.booking.deleteMany({ where: { id: BOOKING_ID } });
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: { in: [MEMBER_ID, OFFICER_ID] } } });
    }

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "Credit-release unfinished payment (ALP-1271)");
      process.env.DATABASE_URL = RACE_DB_URL;
      role = (await import("@/lib/__tests__/helpers/environment-role")).declareEnvironmentRoleForSuite("non-production");
      ({ prisma } = await import("@/lib/prisma"));
      xeroOverride = await import("@/lib/xero-test-client-override");
      await deleteFixtures();
      const person = { passwordHash: "not-a-real-password", ageTier: "ADULT" as const };
      await prisma.member.create({ data: { ...person, id: MEMBER_ID, email: `${MEMBER_ID}@example.invalid`, firstName: "Una", lastName: "Finished" } });
      await prisma.member.create({
        data: {
          ...person, id: OFFICER_ID, email: `${OFFICER_ID}@example.invalid`, firstName: "Finn", lastName: "Ance", role: "ADMIN", canLogin: true,
          accessRoles: { create: { role: "ADMIN" } },
        },
      });
      await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race 1271 Lodge", slug: P } });
      await prisma.booking.create({
        data: {
          id: BOOKING_ID, memberId: MEMBER_ID, lodgeId: LODGE_ID, status: "CONFIRMED",
          totalPriceCents: INVOICE_CENTS, finalPriceCents: INVOICE_CENTS,
          checkIn: new Date("2026-08-01T00:00:00.000Z"), checkOut: new Date("2026-08-03T00:00:00.000Z"),
        },
      });
    }, 120_000);

    beforeEach(async () => {
      vi.setSystemTime(frozenTestNow());
      await clearRun();
      alerts.length = 0;
      raceSession.current = { user: { id: OFFICER_ID, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } };
    });

    afterAll(async () => {
      try {
        vi.setSystemTime(frozenTestNow());
        raceSession.current = null;
        if (prisma) await deleteFixtures();
      } finally {
        xeroOverride?.resetXeroClientForTests();
        role?.restore();
      }
    }, 60_000);

    /** A $200 booking invoice with `owingCents` left on it, and a captured $40 card payment for released credit. */
    async function cardPaymentOwedToXero(owingCents: number) {
      const { xeroTransport } = await import("@/test/providers/xero-transport");
      const { CREDIT_RELEASE_ASK_REASON } = await import("@/lib/credit-release-ask-keys");
      fake = new XeroFake(`${P}-`);
      xeroOverride.setXeroClientForTests(xeroTransport(fake));
      invoiceId = fake.createInvoice("invoice", fake.createContact("contact", MEMBER_ID).contactID, INVOICE_CENTS).invoiceID;
      fake.payInvoice("earlier", invoiceId, INVOICE_CENTS - owingCents, "earlier");
      await prisma.payment.create({
        data: { id: PAYMENT_ID, bookingId: BOOKING_ID, amountCents: INVOICE_CENTS, source: "STRIPE", status: "SUCCEEDED", xeroInvoiceId: invoiceId },
      });
      await prisma.paymentTransaction.create({
        data: {
          id: ASK_ID, paymentId: PAYMENT_ID, kind: "ADDITIONAL", source: "STRIPE", stripePaymentIntentId: "pi_race_1271",
          amountCents: CARD_CENTS, status: "SUCCEEDED", reason: CREDIT_RELEASE_ASK_REASON, createdAt: new Date("2026-06-30T00:00:00.000Z"),
        },
      });
    }

    /** The worker died after Xero took the payment, `minutesAgo`: its row is still RUNNING and nothing links the payment. */
    async function workerDiedAfterXeroTookIt(minutesAgo: number, { startedAtKnown = true } = {}) {
      const { creditReleasePaymentIdempotencyKey } = await import("@/lib/credit-release-xero-payment");
      const { XERO_KEY_REPLAY_MINUTES } = await import("@/lib/xero-supplementary-invoice-attempts");
      const { startXeroSyncOperation } = await import("@/lib/xero-sync");
      const key = creditReleasePaymentIdempotencyKey(ASK_ID, invoiceId);
      const { id } = await startXeroSyncOperation({
        direction: "OUTBOUND", entityType: "PAYMENT", operationType: "CREATE", localModel: "PaymentTransaction", localId: ASK_ID,
        idempotencyKey: key, correlationKey: key, requestPayload: {},
      });
      const at = new Date(Date.now() - minutesAgo * MINUTE_MS);
      await prisma.xeroSyncOperation.update({ where: { id }, data: { createdAt: at, startedAt: startedAtKnown ? at : null } });
      fake.payInvoice(key, invoiceId, CARD_CENTS, "Stripe pi_race_1271");
      if (minutesAgo > XERO_KEY_REPLAY_MINUTES) fake.expireIdempotencyKeys();
      return id;
    }

    async function sweep() {
      const { recordCreditReleasePayments } = await import("@/lib/credit-release-xero-payment");
      return recordCreditReleasePayments({ now: new Date(), deps: { captureDate: async () => "2026-06-30" } });
    }

    /** Every payment Xero holds for the card, in cents. */
    const cardPaymentsInXero = () =>
      fake.snapshot().payments.filter((payment) => payment.reference === "Stripe pi_race_1271").map((payment) => payment.amountCents);

    async function press(button: "mark-failed" | "resolve", id: string) {
      const { POST } =
        button === "resolve"
          ? await import("@/app/api/admin/xero/operations/[id]/resolve/route")
          : await import("@/app/api/admin/xero/operations/[id]/mark-failed/route");
      const response = await POST(
        new NextRequest(`http://localhost/api/admin/xero/operations/${id}/${button}`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "Checked the invoice in Xero." }),
        }),
        { params: Promise.resolve({ id }) },
      );
      await afterResponseWorkEnded();
      return response.status;
    }

    /** A day later, so the once-a-day alert may go out again. */
    function theNextDay() {
      alerts.length = 0;
      vi.setSystemTime(new Date(Date.now() + 25 * 60 * MINUTE_MS));
    }

    describe.each([
      ["$120", 12_000],
      ["$40", 4_000],
    ])("with %s owing before the card payment", (_owing, owingCents) => {
      it("MUTATION: at 3 minutes it waits: nothing is sent and nobody is told", async () => {
        await cardPaymentOwedToXero(owingCents);
        await workerDiedAfterXeroTookIt(3);
        expect(await sweep()).toEqual({ ...NOTHING, waiting: 1 });
        expect(cardPaymentsInXero()).toEqual([CARD_CENTS]);
        expect(alerts).toEqual([]);
      });

      it.each([
        ["1 hour", 60],
        ["13 hours", 13 * 60],
      ])("MUTATION: at %s it is held, one officer alert goes out, and Xero keeps one payment", async (_age, minutes) => {
        await cardPaymentOwedToXero(owingCents);
        await workerDiedAfterXeroTookIt(minutes);
        expect(await sweep()).toEqual({ ...NOTHING, held: 1 });
        expect(await sweep()).toEqual({ ...NOTHING, held: 1 });
        expect(cardPaymentsInXero()).toEqual([CARD_CENTS]);
        expect(alerts).toHaveLength(1);
        expect(alerts[0]!.errorMessage).toContain("may already be there");
      });

      it("MUTATION: Mark failed does not send it again, and Resolve ends it", async () => {
        await cardPaymentOwedToXero(owingCents);
        const id = await workerDiedAfterXeroTookIt(13 * 60);
        expect(await press("resolve", id)).toBe(409);
        expect(await press("mark-failed", id)).toBe(200);
        expect(await sweep()).toEqual({ ...NOTHING, held: 1 });
        expect(cardPaymentsInXero()).toEqual([CARD_CENTS]);
        expect(alerts).toHaveLength(1);
        // The invoice owes less because the payment is there: never read as the member paying twice.
        expect(alerts[0]!.errorMessage).not.toContain("refund the card payment");
        expect(alerts[0]!.errorMessage).toContain("may already be there");

        expect(await press("resolve", id)).toBe(200);
        theNextDay();
        expect(await sweep()).toEqual({ ...NOTHING, held: 1 });
        expect(cardPaymentsInXero()).toEqual([CARD_CENTS]);
        expect(alerts).toEqual([]);
      });
    });

    it.each([
      ["its start time", true],
      ["only its creation time", false],
    ])("MUTATION: a row the sweep waited for, known by %s, is held once 15 minutes pass with nobody touching it", async (_name, startedAtKnown) => {
      await cardPaymentOwedToXero(12_000);
      const id = await workerDiedAfterXeroTookIt(3, { startedAtKnown });
      const read = () => prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id } });
      const before = await read();
      expect(await sweep()).toEqual({ ...NOTHING, waiting: 1 });
      expect(alerts).toEqual([]);
      expect(await read()).toEqual(before);

      fake.expireIdempotencyKeys();
      vi.setSystemTime(new Date(Date.now() + 13 * MINUTE_MS));
      expect(await sweep()).toEqual({ ...NOTHING, held: 1 });
      expect(alerts).toHaveLength(1);
      expect(cardPaymentsInXero()).toEqual([CARD_CENTS]);
    });

    it("control: with no earlier attempt the sweep records the payment once", async () => {
      await cardPaymentOwedToXero(12_000);
      expect(await sweep()).toEqual({ ...NOTHING, recorded: 1 });
      expect(await sweep()).toEqual(NOTHING);
      expect(cardPaymentsInXero()).toEqual([CARD_CENTS]);
    });
  },
);
