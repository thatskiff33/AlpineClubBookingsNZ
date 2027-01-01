/**
 * Real-PostgreSQL proof of #5233 (owner decision 18 Nov 2026): an operator
 * retires an active refund-note link whose note the connected Xero
 * organisation does not hold, and the payment's refunded total, refund-note
 * cover and pointer then match what a voided note leaves.
 *
 * Xero is the stateful fake (`src/test/providers/xero-transport.ts`) reached
 * through `setXeroClientForTests`, so the real reader, `callXeroApi` and the
 * link funnel run unchanged. Only the connected-organisation read (stubbed
 * from before the fake modelled `getOrganisations`, #4997, and kept so this
 * proof does not depend on the fake's organisation fields) and the usage meter
 * are stubbed. Ordinary Vitest runs skip the file;
 * `scripts/ci/kept-change-realdb.sh` runs it on a disposable loopback database.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { XeroClient } from "xero-node";
import { IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON } from "@/lib/manual-settlement-reversal-event";
import { XeroFake } from "@/test/providers/xero-fake";
import { xeroTransport } from "@/test/providers/xero-transport";
import { assertSafeRaceDbUrl } from "./support/race-db-url";

/** Set to run once after the retirement's first status write: a concurrent writer acting between its two link passes. */
const afterStatusWrite = vi.hoisted(() => ({ once: null as null | (() => Promise<void>) }));
/** Set to run once before the retirement's first status write, after everything it read beforehand. */
const beforeStatusWrite = vi.hoisted(() => ({ once: null as null | (() => Promise<void>) }));
vi.mock("@/lib/xero-inbound/modification-note-status-write", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/xero-inbound/modification-note-status-write");
  return {
    ...real,
    writeCreditNoteLinks: async (...args: Parameters<typeof real.writeCreditNoteLinks>) => {
      const before = beforeStatusWrite.once;
      beforeStatusWrite.once = null;
      if (before) await before();
      await real.writeCreditNoteLinks(...args);
      const hook = afterStatusWrite.once;
      afterStatusWrite.once = null;
      if (hook) await hook();
    },
  };
});

/** Runs once after the recount, just before the retirement's closing write. */
const beforeClosingWrite = vi.hoisted(() => ({ once: null as null | (() => Promise<void>) }));
vi.mock("@/lib/xero-inbound/credit-note-reading-recount", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/xero-inbound/credit-note-reading-recount");
  return {
    ...real,
    recountAfterCreditNoteReading: async (...args: Parameters<typeof real.recountAfterCreditNoteReading>) => {
      const result = await real.recountAfterCreditNoteReading(...args);
      const hook = beforeClosingWrite.once;
      beforeClosingWrite.once = null;
      if (hook) await hook();
      return result;
    },
  };
});

/** Set to make the shared Xero client answer as after a lost connection. */
const lostConnection = vi.hoisted(() => ({ now: false }));
vi.mock("@/lib/xero-api-client", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/xero-api-client");
  return {
    ...real,
    getAuthenticatedXeroClient: (...args: Parameters<typeof real.getAuthenticatedXeroClient>) => {
      if (lostConnection.now) throw new real.XeroReconnectRequiredError("Xero is not connected. Please connect via admin panel.");
      return real.getAuthenticatedXeroClient(...args);
    },
  };
});
vi.mock("@/lib/xero-api-usage", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-api-usage")),
  recordXeroApiUsage: async () => undefined,
  // The suites before this one on the shard's database share its Xero day, and can use up the app's share of it (ALP-1461).
  xeroDailyBudgetAllowsDeferrableCall: async () => true,
}));
vi.mock("@/lib/xero-organisation", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-organisation")),
  getXeroConnectedOrganisation: async () => ({ name: "Test Club", financialYearEndMonth: null, shortCode: null, baseCurrency: "NZD", readFailure: null }),
}));
vi.mock("@/lib/admin-modules", async (importOriginal) => {
  const real = (await importOriginal()) as typeof import("@/lib/admin-modules");
  return { ...real, isEffectiveModuleEnabled: async (module: Parameters<typeof real.isEffectiveModuleEnabled>[0]) => module === "xeroIntegration" || real.isEffectiveModuleEnabled(module) };
});

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const P = "race-5233-";
const MEMBER_ID = `${P}member`;
const OFFICER_ID = `${P}officer`;
const LODGE_ID = `${P}lodge`;
const BOOKING_ID = `${P}booking`;
const PAYMENT_ID = `${P}payment`;
/** A second booking's bank-transfer payment whose invoice the modification note is allocated to. */
const OTHER_BOOKING_ID = `${P}other-booking`;
const OTHER_PAYMENT_ID = `${P}other-payment`;
/** A third booking's payment the reading reaches (its mirror of the note was cancelled before) whose figures stay the same. */
const UNCHANGED_BOOKING_ID = `${P}unchanged-booking`;
const UNCHANGED_PAYMENT_ID = `${P}unchanged-payment`;
const MISSING_ID = `${P}missing`;
const MODIFICATION_ID = `${P}modification`;
const PAID_CENTS = 60_000;
const SIBLING_CENTS = 10_000;
const MISSING_CENTS = 20_000;
const ROLES = ["REFUND_CREDIT_NOTE", "REFUND_REQUEST_CREDIT_NOTE"] as const;
type Role = (typeof ROLES)[number];

let db: (typeof import("@/lib/prisma"))["prisma"];
let override: typeof import("@/lib/xero-test-client-override");
let fences: typeof import("@/lib/xero-resolved-in-xero-fences");
let retirement: typeof import("@/lib/xero-refund-note-not-found");
let savedConnection: { tenantId: string | null; expiresAt: Date } | null = null;

(RUN ? describe : describe.skip)("Retiring a refund-note link Xero cannot find - real PostgreSQL (#5233)", { timeout: 90_000 }, () => {
  let fake: XeroFake;
  let session: ReturnType<typeof xeroTransport>;
  let invoiceId: string;
  let contactId: string;

  function install() {
    session = xeroTransport(fake);
    override.setXeroClientForTests({ tenantId: session.tenantId, xero: session.xero as unknown as XeroClient });
  }

  async function clearRun() {
    // A note that stops counting can leave an officer marker on the booking (#5561).
    await db.bookingEvent.deleteMany({ where: { bookingId: { in: [BOOKING_ID, OTHER_BOOKING_ID, UNCHANGED_BOOKING_ID] } } });
    await db.xeroObjectLink.deleteMany({ where: { localId: { in: [PAYMENT_ID, OTHER_PAYMENT_ID, UNCHANGED_PAYMENT_ID, MODIFICATION_ID] } } });
    await db.xeroSyncOperation.deleteMany({ where: { localId: MODIFICATION_ID } });
    await db.payment.deleteMany({ where: { id: { in: [PAYMENT_ID, OTHER_PAYMENT_ID, UNCHANGED_PAYMENT_ID] } } });
  }

  /**
   * The payment's two live notes of one role: an older sibling Xero holds and a
   * newer note, which the payment's pointer names. `missingId` is either a note
   * Xero never held, or one the fake holds (the void twin).
   */
  async function fixture(role: Role, missingId: string) {
    const sibling = fake.createCreditNote(`${P}sibling`, contactId, SIBLING_CENTS).creditNoteID;
    await db.payment.create({
      data: {
        id: PAYMENT_ID, bookingId: BOOKING_ID, amountCents: PAID_CENTS, source: "INTERNET_BANKING", status: "PARTIALLY_REFUNDED",
        refundedAmountCents: SIBLING_CENTS + MISSING_CENTS, xeroInvoiceId: invoiceId, xeroRefundCreditNoteId: role === "REFUND_CREDIT_NOTE" ? missingId : null,
      },
    });
    const link = (id: string, cents: number, createdAt: string) => db.xeroObjectLink.create({
      data: {
        localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: id, xeroObjectNumber: `CN-${id}`, role, active: true,
        createdAt: new Date(createdAt), metadata: { amountCents: cents, status: "AUTHORISED", total: cents / 100, appliedAmount: 0, remainingCredit: cents / 100 },
      },
    });
    await link(sibling, SIBLING_CENTS, "2026-06-01T00:00:00.000Z");
    await link(missingId, MISSING_CENTS, "2026-06-02T00:00:00.000Z");
    return { sibling };
  }

  /** The money and records a void or a retirement leaves, with note ids named by part. */
  async function books(role: Role, ids: { sibling: string; missing: string }) {
    const name = (id: string | null) => (id === ids.sibling ? "sibling" : id === ids.missing ? "missing" : id);
    const payment = await db.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { refundedAmountCents: true, status: true, xeroRefundCreditNoteId: true } });
    const links = await db.xeroObjectLink.findMany({ where: { localId: PAYMENT_ID, role }, orderBy: { createdAt: "asc" }, select: { xeroObjectId: true, active: true, metadata: true } });
    return {
      refundedAmountCents: payment.refundedAmountCents,
      status: payment.status,
      coverageCents: await fences.sumRefundCreditNoteCoverageCents(PAYMENT_ID, await fences.readResolvedRefundCreditNoteCoverage(PAYMENT_ID)),
      pointer: name(payment.xeroRefundCreditNoteId),
      links: links.map((link) => {
        const metadata = link.metadata as Record<string, unknown>;
        return { note: name(link.xeroObjectId), active: link.active, cancelled: metadata.status !== "AUTHORISED" };
      }),
    };
  }

  const retire = (role: Role, confirmedTenantId = session.tenantId) => retirement.retireRefundNoteXeroCannotFind({
    bookingId: BOOKING_ID, paymentId: PAYMENT_ID, creditNoteId: MISSING_ID, role, confirmedTenantId, actorId: OFFICER_ID,
  });

  /** The refusal the operator sees, unwrapped from the retirement's audit carrier. */
  async function refusal(run: Promise<unknown>) {
    const caught = await run.then(() => null, (error: unknown) => error);
    expect(caught).toBeInstanceOf(retirement.RefundNoteRetirementError);
    const original = (caught as InstanceType<typeof retirement.RefundNoteRetirementError>).original as { message: string; status?: number };
    return { message: original.message, status: original.status };
  }

  beforeAll(async () => {
    assertSafeRaceDbUrl(DB_URL, "Retiring a refund-note link Xero cannot find");
    process.env.DATABASE_URL = DB_URL;
    ({ prisma: db } = await import("@/lib/prisma"));
    override = await import("@/lib/xero-test-client-override");
    fences = await import("@/lib/xero-resolved-in-xero-fences");
    retirement = await import("@/lib/xero-refund-note-not-found");
    await clearRun();
    await db.booking.deleteMany({ where: { id: { in: [BOOKING_ID, OTHER_BOOKING_ID, UNCHANGED_BOOKING_ID] } } });
    await db.lodge.deleteMany({ where: { id: LODGE_ID } });
    await db.member.deleteMany({ where: { id: { in: [MEMBER_ID, OFFICER_ID] } } });
    savedConnection = await db.xeroConnection.findUnique({ where: { id: "default" }, select: { tenantId: true, expiresAt: true } });
    for (const id of [MEMBER_ID, OFFICER_ID]) {
      await db.member.create({ data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Missing", lastName: "Note", role: "USER", ageTier: "ADULT", canLogin: true } });
    }
    await db.lodge.create({ data: { id: LODGE_ID, name: "Race 5233 Lodge", slug: "race-5233" } });
    await db.booking.create({
      data: {
        id: OTHER_BOOKING_ID, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: new Date("2026-09-01T00:00:00.000Z"), checkOut: new Date("2026-09-03T00:00:00.000Z"),
        status: "CONFIRMED", totalPriceCents: PAID_CENTS, finalPriceCents: PAID_CENTS,
      },
    });
    await db.booking.create({
      data: {
        id: UNCHANGED_BOOKING_ID, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: new Date("2026-10-01T00:00:00.000Z"), checkOut: new Date("2026-10-03T00:00:00.000Z"),
        status: "CONFIRMED", totalPriceCents: PAID_CENTS, finalPriceCents: PAID_CENTS,
      },
    });
    await db.booking.create({
      data: {
        id: BOOKING_ID, memberId: MEMBER_ID, lodgeId: LODGE_ID, checkIn: new Date("2026-08-01T00:00:00.000Z"), checkOut: new Date("2026-08-03T00:00:00.000Z"),
        status: "CANCELLED", totalPriceCents: PAID_CENTS, finalPriceCents: PAID_CENTS,
      },
    });
  }, 120_000);

  beforeEach(async () => {
    await clearRun();
    fake = new XeroFake(P);
    contactId = fake.createContact(`${P}contact`, "Missing Note").contactID;
    invoiceId = fake.createInvoice(`${P}invoice`, contactId, PAID_CENTS).invoiceID;
    install();
    await db.xeroConnection.upsert({
      where: { id: "default" },
      create: { id: "default", tenantId: session.tenantId, expiresAt: new Date("2099-01-01T00:00:00.000Z") },
      update: { tenantId: session.tenantId },
    });
  });

  afterEach(() => {
    afterStatusWrite.once = null;
    beforeStatusWrite.once = null;
    beforeClosingWrite.once = null;
    override.resetXeroClientForTests();
  });

  /** A fresh fake for the retirement half of a twin test: the same contact and invoice, but no note. */
  async function freshXero() {
    await clearRun();
    fake = new XeroFake(P);
    contactId = fake.createContact(`${P}contact`, "Missing Note").contactID;
    invoiceId = fake.createInvoice(`${P}invoice`, contactId, PAID_CENTS).invoiceID;
    install();
    await db.xeroConnection.update({ where: { id: "default" }, data: { tenantId: session.tenantId } });
  }

  afterAll(async () => {
    if (!db) return;
    await clearRun();
    await db.booking.deleteMany({ where: { id: { in: [BOOKING_ID, OTHER_BOOKING_ID, UNCHANGED_BOOKING_ID] } } });
    await db.lodge.deleteMany({ where: { id: LODGE_ID } });
    await db.member.deleteMany({ where: { id: { in: [MEMBER_ID, OFFICER_ID] } } });
    if (savedConnection) await db.xeroConnection.update({ where: { id: "default" }, data: savedConnection });
    else await db.xeroConnection.deleteMany({ where: { id: "default" } });
  }, 90_000);

  it.each(ROLES)("MUTATION (%s): retiring leaves the books a voided note leaves", async (role) => {
    // The void twin: Xero voids the newer note and the real inbound sync records it.
    const voidedId = fake.createCreditNote(`${P}voided`, contactId, MISSING_CENTS).creditNoteID;
    const twin = await fixture(role, voidedId);
    fake.voidCreditNote(voidedId);
    const { reconcileXeroCreditNote } = await import("@/lib/xero-inbound/credit-note");
    await reconcileXeroCreditNote(voidedId);
    const voided = await books(role, { sibling: twin.sibling, missing: voidedId });

    // The retirement: the same books, but Xero never held the newer note.
    await clearRun();
    fake = new XeroFake(P);
    contactId = fake.createContact(`${P}contact`, "Missing Note").contactID;
    install();
    const own = await fixture(role, MISSING_ID);
    const before = await books(role, { sibling: own.sibling, missing: MISSING_ID });
    // A refund request's notes are counted by its own request, not the payment's cover.
    const covered = (cents: number) => (role === "REFUND_CREDIT_NOTE" ? cents : 0);
    expect(before.coverageCents).toBe(covered(SIBLING_CENTS + MISSING_CENTS));
    const result = await retire(role);
    const retired = await books(role, { sibling: own.sibling, missing: MISSING_ID });

    expect(retired).toEqual(voided);
    expect(retired.coverageCents).toBe(covered(SIBLING_CENTS));
    expect(retired.links).toEqual([{ note: "sibling", active: true, cancelled: false }, { note: "missing", active: false, cancelled: true }]);
    // The pointer moves to the newest live sibling, as the void's does.
    expect(retired.pointer).toBe(role === "REFUND_CREDIT_NOTE" ? "sibling" : null);
    expect(result).toMatchObject({
      number: `CN-${MISSING_ID}`, countedCents: MISSING_CENTS, organisationName: "Test Club", tenantId: session.tenantId,
      before: { refundedAmountCents: before.refundedAmountCents, coverageCents: before.coverageCents },
      after: { refundedAmountCents: retired.refundedAmountCents, coverageCents: retired.coverageCents },
    });
    const link = await db.xeroObjectLink.findFirstOrThrow({ where: { localId: PAYMENT_ID, xeroObjectId: MISSING_ID, role }, select: { metadata: true } });
    expect(link.metadata).toMatchObject({
      status: "DELETED", total: MISSING_CENTS / 100, retiredNotFoundInXero: { tenantId: session.tenantId, organisationName: "Test Club", actorId: OFFICER_ID },
    });
  });

  it.each(ROLES)("MUTATION (%s): Xero answering 404 is not-found too", async (role) => {
    await fixture(role, MISSING_ID);
    session.failNext({ statusCode: 404, body: { Message: "The resource you're looking for cannot be found" } });
    await retire(role);
    expect((await books(role, { sibling: "", missing: MISSING_ID })).links.find((link) => link.note === "missing")).toMatchObject({ active: false, cancelled: true });
  });

  /**
   * #4444's shape: the newer note is also the booking change's modification
   * note, allocated to the payment's invoice. What a later recount triggered by
   * the sibling then counts for the payment, after the note is voided or retired.
   */
  async function laterRecountWithModificationNote(noteId: string, settle: () => Promise<unknown>) {
    const { sibling } = await fixture("REFUND_CREDIT_NOTE", noteId);
    await db.xeroObjectLink.create({
      data: {
        localModel: "BookingModification", localId: MODIFICATION_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, xeroObjectNumber: `CN-${noteId}`,
        role: "MODIFICATION_CREDIT_NOTE", active: true, metadata: { status: "AUTHORISED", total: MISSING_CENTS / 100, appliedAmount: MISSING_CENTS / 100, remainingCredit: 0 },
      },
    });
    await db.xeroObjectLink.create({
      data: {
        localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "ALLOCATION", xeroObjectId: `${noteId}:${invoiceId}`, role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
        active: true, metadata: { creditNoteId: noteId, invoiceId, amountCents: MISSING_CENTS },
      },
    });
    await settle();
    const { decideLinkedRefundedTotalCents } = await import("@/lib/xero-inbound/linked-refunded-total");
    const payment = await db.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { id: true, bookingId: true, refundedAmountCents: true, source: true, xeroInvoiceId: true } });
    const modification = await db.xeroObjectLink.findFirstOrThrow({ where: { localId: MODIFICATION_ID }, select: { active: true, metadata: true } });
    // #5289 A: a void turns the modification note's allocation link off, and so must the retirement.
    const allocation = await db.xeroObjectLink.findFirstOrThrow({ where: { localId: PAYMENT_ID, xeroObjectType: "ALLOCATION" }, select: { active: true } });
    // #5561: this note is the payment's own refund note, which may record money an officer really sent, so neither way asks.
    const officerAsks = await db.bookingEvent.count({ where: { bookingId: BOOKING_ID, reason: IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON } });
    return {
      officerAsks,
      allocationActive: allocation.active,
      refundedAmountCents: payment.refundedAmountCents,
      linkedCents: (await decideLinkedRefundedTotalCents(db, [payment], { excludeCreditNoteId: sibling })).get(PAYMENT_ID)?.cents ?? 0,
      modificationCounts: modification.active && (modification.metadata as Record<string, unknown>).status === "AUTHORISED",
    };
  }

  it("MUTATION: a note that is also a modification note stops counting on a later recount, as after a void", async () => {
    const voidedId = fake.createCreditNote(`${P}voided`, contactId, MISSING_CENTS).creditNoteID;
    const voided = await laterRecountWithModificationNote(voidedId, async () => {
      fake.voidCreditNote(voidedId);
      const { reconcileXeroCreditNote } = await import("@/lib/xero-inbound/credit-note");
      await reconcileXeroCreditNote(voidedId);
    });
    await clearRun();
    fake = new XeroFake(P);
    contactId = fake.createContact(`${P}contact`, "Missing Note").contactID;
    install();
    const retired = await laterRecountWithModificationNote(MISSING_ID, () => retire("REFUND_CREDIT_NOTE"));
    expect(retired).toEqual(voided);
    // The sibling is the note being recounted, so only the retired note could count here: it does not.
    expect(retired).toMatchObject({ linkedCents: 0, modificationCounts: false, allocationActive: false, officerAsks: 0 });
  });

  it("refuses when the confirmed organisation is not the one connected now", async () => {
    await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
    expect(await refusal(retire("REFUND_CREDIT_NOTE", "another-tenant"))).toEqual({ message: expect.stringContaining("connection changed"), status: 409 });
    expect(await db.xeroObjectLink.findFirstOrThrow({ where: { xeroObjectId: MISSING_ID }, select: { active: true } })).toEqual({ active: true });
  });

  it("refuses when Xero holds the note, and leaves the link counting", async () => {
    const { sibling } = await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
    const result = await refusal(retirement.retireRefundNoteXeroCannotFind({
      bookingId: BOOKING_ID, paymentId: PAYMENT_ID, creditNoteId: sibling, role: "REFUND_CREDIT_NOTE", confirmedTenantId: session.tenantId, actorId: OFFICER_ID,
    }));
    expect(result).toEqual({ message: expect.stringContaining("Xero has this note"), status: 409 });
    expect((await books("REFUND_CREDIT_NOTE", { sibling, missing: MISSING_ID })).coverageCents).toBe(SIBLING_CENTS + MISSING_CENTS);
  });

  it("refuses a link that is already inactive for another reason", async () => {
    await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
    await db.xeroObjectLink.updateMany({ where: { xeroObjectId: MISSING_ID }, data: { active: false } });
    expect(await refusal(retire("REFUND_CREDIT_NOTE"))).toEqual({ message: expect.stringContaining("already inactive"), status: 409 });
  });

  it("a later live reading of the note cannot revive the retired link", async () => {
    await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
    await retire("REFUND_CREDIT_NOTE");
    const { upsertXeroObjectLink } = await import("@/lib/xero-sync");
    const { xeroCreditNoteSnapshotMetadata } = await import("@/lib/xero-refund-note-status");
    await upsertXeroObjectLink({
      localModel: "Payment", localId: PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: MISSING_ID, role: "REFUND_CREDIT_NOTE", mergeMetadata: true,
      metadata: xeroCreditNoteSnapshotMetadata({ status: "AUTHORISED", total: 200, appliedAmount: 0, remainingCredit: 200, updatedDateUTC: "2026-07-01T00:00:00Z" }),
    });
    const link = await db.xeroObjectLink.findFirstOrThrow({ where: { xeroObjectId: MISSING_ID }, select: { metadata: true } });
    expect((link.metadata as Record<string, unknown>).status).toBe("DELETED");
    expect((await books("REFUND_CREDIT_NOTE", { sibling: "", missing: MISSING_ID })).coverageCents).toBe(SIBLING_CENTS);
  });

  it("a retry after the retirement committed leaves the link as the first one recorded it", async () => {
    await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
    await retire("REFUND_CREDIT_NOTE");
    const first = await db.xeroObjectLink.findFirstOrThrow({ where: { xeroObjectId: MISSING_ID }, select: { metadata: true } });
    await retire("REFUND_CREDIT_NOTE");
    expect(await db.xeroObjectLink.findFirstOrThrow({ where: { xeroObjectId: MISSING_ID }, select: { metadata: true } })).toEqual(first);
  });

  it("Sync from Xero now lists the note Xero cannot find instead of failing", async () => {
    await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
    const { syncBookingFromXeroNow } = await import("@/lib/xero-sync-now");
    const result = await syncBookingFromXeroNow(BOOKING_ID);
    expect(result.missingRefundNotes).toEqual([
      { creditNoteId: MISSING_ID, number: `CN-${MISSING_ID}`, role: "REFUND_CREDIT_NOTE", paymentId: PAYMENT_ID, countedCents: MISSING_CENTS, recountOwed: false },
    ]);
    expect(result.message).toContain("Xero has no such note");
  });
  /**
   * The review's two-payment shape: the note is this payment's refund note and
   * also a modification note allocated to another booking's bank-transfer
   * invoice, whose stored refunded total counts it. A void decides that payment
   * under its row (#5251) and turns its allocation off (#5289 A); so must the
   * retirement. A third payment's mirror of the note was cancelled before, so
   * the reading reaches it but leaves its figures as they were.
   */
  async function twoPayments(noteId: string, settle: () => Promise<unknown>) {
    await fixture("REFUND_CREDIT_NOTE", noteId);
    const otherInvoiceId = fake.createInvoice(`${P}other-invoice`, contactId, PAID_CENTS).invoiceID;
    await db.payment.create({
      data: {
        id: OTHER_PAYMENT_ID, bookingId: OTHER_BOOKING_ID, amountCents: PAID_CENTS, source: "INTERNET_BANKING", status: "PARTIALLY_REFUNDED",
        refundedAmountCents: MISSING_CENTS, xeroInvoiceId: otherInvoiceId,
      },
    });
    await db.xeroObjectLink.create({
      data: {
        localModel: "BookingModification", localId: MODIFICATION_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, xeroObjectNumber: `CN-${noteId}`,
        role: "MODIFICATION_CREDIT_NOTE", active: true, metadata: { status: "AUTHORISED", total: MISSING_CENTS / 100, appliedAmount: MISSING_CENTS / 100, remainingCredit: 0 },
      },
    });
    await db.xeroObjectLink.create({
      data: {
        localModel: "Payment", localId: OTHER_PAYMENT_ID, xeroObjectType: "ALLOCATION", xeroObjectId: `${noteId}:${otherInvoiceId}`, role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
        active: true, metadata: { creditNoteId: noteId, invoiceId: otherInvoiceId, amountCents: MISSING_CENTS },
      },
    });
    await db.payment.create({
      data: { id: UNCHANGED_PAYMENT_ID, bookingId: UNCHANGED_BOOKING_ID, amountCents: PAID_CENTS, source: "INTERNET_BANKING", status: "SUCCEEDED", refundedAmountCents: 0 },
    });
    await db.xeroObjectLink.create({
      data: {
        localModel: "Payment", localId: UNCHANGED_PAYMENT_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, xeroObjectNumber: `CN-${noteId}`, role: "REFUND_CREDIT_NOTE",
        active: false, metadata: { amountCents: MISSING_CENTS, status: "DELETED", total: MISSING_CENTS / 100 },
      },
    });
    await settle();
    const payments = await db.payment.findMany({ where: { id: { in: [PAYMENT_ID, OTHER_PAYMENT_ID] } }, orderBy: { id: "asc" }, select: { id: true, refundedAmountCents: true, status: true } });
    const allocation = await db.xeroObjectLink.findFirstOrThrow({ where: { localId: OTHER_PAYMENT_ID, xeroObjectType: "ALLOCATION" }, select: { active: true } });
    const modification = await db.xeroObjectLink.findFirstOrThrow({ where: { localId: MODIFICATION_ID }, select: { active: true, metadata: true } });
    return {
      payments: payments.map((payment) => ({ ...payment, id: payment.id === PAYMENT_ID ? "own" : "other" })),
      otherAllocationActive: allocation.active,
      // Xero's void reads VOIDED; a note Xero does not hold is recorded DELETED. Either stops it counting.
      modificationCancelled: (modification.metadata as Record<string, unknown>).status !== "AUTHORISED",
    };
  }

  it("MUTATION: another payment the modification note is allocated to is decided again, as after a void", async () => {
    const voidedId = fake.createCreditNote(`${P}voided`, contactId, MISSING_CENTS).creditNoteID;
    const voided = await twoPayments(voidedId, async () => {
      fake.voidCreditNote(voidedId);
      const { reconcileXeroCreditNote } = await import("@/lib/xero-inbound/credit-note");
      await reconcileXeroCreditNote(voidedId);
    });
    await freshXero();
    let result: Awaited<ReturnType<typeof retire>> | null = null;
    const retired = await twoPayments(MISSING_ID, async () => { result = await retire("REFUND_CREDIT_NOTE"); });
    expect(retired).toEqual(voided);
    // The other payment no longer counts the note it was refunded through.
    expect(retired.payments.find((payment) => payment.id === "other")?.refundedAmountCents).toBe(0);
    expect(retired.otherAllocationActive).toBe(false);
    // The audit names it, with its stored total and cover before and after, and leaves out the payment the reading
    // reached whose figures stayed the same (`INV-PAY-172`).
    // MUTATION: force `moved` true in `changedOtherPayments` and the unchanged payment is named too: this fails.
    const unchanged = await db.payment.findUniqueOrThrow({ where: { id: UNCHANGED_PAYMENT_ID }, select: { refundedAmountCents: true } });
    expect(unchanged.refundedAmountCents).toBe(0);
    const audited = (result as Awaited<ReturnType<typeof retire>> | null)?.otherPayments.map((payment) => payment.paymentId);
    expect(audited).not.toContain(UNCHANGED_PAYMENT_ID);
    expect(result).toMatchObject({ otherPayments: [{ paymentId: OTHER_PAYMENT_ID, before: { refundedAmountCents: MISSING_CENTS }, after: { refundedAmountCents: 0 } }] });
  });

  /**
   * The void's link rule beyond the note's active links (review A): another payment whose pointer names the note but
   * holds no link, and a modification link known only from the outbound operation that raised the note. A void writes
   * both DELETED and releases the pointer; so must the retirement. Stored values are compared, with note ids by part.
   */
  async function pointerAndRecovered(noteId: string, settle: () => Promise<unknown>) {
    await fixture("REFUND_CREDIT_NOTE", noteId);
    await db.payment.create({
      data: {
        id: OTHER_PAYMENT_ID, bookingId: OTHER_BOOKING_ID, amountCents: PAID_CENTS, source: "INTERNET_BANKING", status: "PARTIALLY_REFUNDED",
        refundedAmountCents: MISSING_CENTS, xeroRefundCreditNoteId: noteId,
      },
    });
    await db.xeroSyncOperation.create({
      data: {
        direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "BookingModification", localId: MODIFICATION_ID,
        status: "SUCCEEDED", xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, xeroObjectNumber: `CN-${noteId}`,
      },
    });
    await settle();
    const other = await db.payment.findUniqueOrThrow({ where: { id: OTHER_PAYMENT_ID }, select: { refundedAmountCents: true, status: true, xeroRefundCreditNoteId: true } });
    const rows = await db.xeroObjectLink.findMany({
      where: { localId: { in: [OTHER_PAYMENT_ID, MODIFICATION_ID] }, xeroObjectId: noteId }, orderBy: { localId: "asc" },
      select: { localModel: true, role: true, active: true, metadata: true },
    });
    return {
      other: { ...other, xeroRefundCreditNoteId: other.xeroRefundCreditNoteId === noteId ? "note" : other.xeroRefundCreditNoteId },
      links: rows.map((row) => ({ localModel: row.localModel, role: row.role, active: row.active, cancelled: (row.metadata as Record<string, unknown>).status !== "AUTHORISED" })),
    };
  }

  it("MUTATION: a payment that only points at the note, and a recovered modification link, are written as a void writes them", async () => {
    const voidedId = fake.createCreditNote(`${P}voided`, contactId, MISSING_CENTS).creditNoteID;
    const voided = await pointerAndRecovered(voidedId, async () => {
      fake.voidCreditNote(voidedId);
      const { reconcileXeroCreditNote } = await import("@/lib/xero-inbound/credit-note");
      await reconcileXeroCreditNote(voidedId);
    });
    await freshXero();
    const retired = await pointerAndRecovered(MISSING_ID, () => retire("REFUND_CREDIT_NOTE"));
    expect(retired).toEqual(voided);
    // The pointer no longer names a note Xero does not hold, and both links are written cancelled.
    expect(retired.other.xeroRefundCreditNoteId).toBeNull();
    expect(retired.links).toEqual([
      expect.objectContaining({ localModel: "BookingModification", role: "MODIFICATION_CREDIT_NOTE", cancelled: true }),
      expect.objectContaining({ localModel: "Payment", role: "REFUND_CREDIT_NOTE", cancelled: true, active: false }),
    ]);
    // Review C: every link the retirement wrote carries its record, so no reader takes it for a void Xero recorded.
    const written = await db.xeroObjectLink.findMany({ where: { xeroObjectId: MISSING_ID, xeroObjectType: "CREDIT_NOTE" }, select: { metadata: true } });
    expect(written).toHaveLength(3);
    for (const row of written) expect(row.metadata).toMatchObject({ retiredNotFoundInXero: { actorId: OFFICER_ID, recounted: true } });
  });

  it("MUTATION: a later live reading cannot turn a retired modification note's link back on", async () => {
    await freshXero();
    await laterRecountWithModificationNote(MISSING_ID, () => retire("REFUND_CREDIT_NOTE"));
    const { upsertXeroObjectLink } = await import("@/lib/xero-sync");
    const { xeroCreditNoteSnapshotMetadata } = await import("@/lib/xero-refund-note-status");
    await upsertXeroObjectLink({
      localModel: "BookingModification", localId: MODIFICATION_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: MISSING_ID, role: "MODIFICATION_CREDIT_NOTE", mergeMetadata: true,
      metadata: xeroCreditNoteSnapshotMetadata({ status: "AUTHORISED", total: 200, appliedAmount: 200, remainingCredit: 0, updatedDateUTC: "2026-07-01T00:00:00Z" }),
    });
    const link = await db.xeroObjectLink.findFirstOrThrow({ where: { localId: MODIFICATION_ID, xeroObjectId: MISSING_ID }, select: { active: true, metadata: true } });
    expect(link.active && (link.metadata as Record<string, unknown>).status === "AUTHORISED").toBe(false);
    expect((link.metadata as Record<string, unknown>).status).toBe("DELETED");
  });

  it("Sync from Xero now after a retirement passes over the retired note instead of failing", async () => {
    await freshXero();
    await laterRecountWithModificationNote(MISSING_ID, () => retire("REFUND_CREDIT_NOTE"));
    const { syncBookingFromXeroNow } = await import("@/lib/xero-sync-now");
    const result = await syncBookingFromXeroNow(BOOKING_ID);
    expect(result.missingRefundNotes).toEqual([]);
  });

  /** Connect the app to `tenantId`, answering from `holder`: another Xero organisation after a reconnect. */
  async function reconnectTo(holder: XeroFake, tenantId: string) {
    override.setXeroClientForTests({ tenantId, xero: xeroTransport(holder).xero as unknown as XeroClient });
    await db.xeroConnection.update({ where: { id: "default" }, data: { tenantId } });
  }

  /** A retirement under tenant A whose recount is left owed, as by a recount that lost its claims or a crash. */
  async function retiredUnderTenantAWithRecountOwed(noteId: string) {
    await fixture("REFUND_CREDIT_NOTE", noteId);
    await reconnectTo(fake, "tenant-a");
    await retirement.retireRefundNoteXeroCannotFind({
      bookingId: BOOKING_ID, paymentId: PAYMENT_ID, creditNoteId: noteId, role: "REFUND_CREDIT_NOTE", confirmedTenantId: "tenant-a", actorId: OFFICER_ID,
    });
    const link = await db.xeroObjectLink.findFirstOrThrow({ where: { localId: PAYMENT_ID, xeroObjectId: noteId }, select: { id: true, metadata: true } });
    const metadata = link.metadata as Record<string, Record<string, unknown>>;
    await db.xeroObjectLink.update({ where: { id: link.id }, data: { metadata: { ...metadata, retiredNotFoundInXero: { ...metadata.retiredNotFoundInXero, recounted: false } } } });
  }

  const finishUnderTenantB = (noteId: string) => retirement.retireRefundNoteXeroCannotFind({
    bookingId: BOOKING_ID, paymentId: PAYMENT_ID, creditNoteId: noteId, role: "REFUND_CREDIT_NOTE", confirmedTenantId: "tenant-b", actorId: OFFICER_ID,
  });

  it("Finish recount after a reconnect: finishes under the new organisation when it does not hold the note either", async () => {
    await retiredUnderTenantAWithRecountOwed(MISSING_ID);
    await reconnectTo(new XeroFake(`${P}b-`), "tenant-b");
    const result = await finishUnderTenantB(MISSING_ID);
    // The audit names both organisations' tenants; the link keeps the first retirement's record, now recounted.
    expect(result).toMatchObject({ tenantId: "tenant-b", firstRetiredTenantId: "tenant-a" });
    const link = await db.xeroObjectLink.findFirstOrThrow({ where: { localId: PAYMENT_ID, xeroObjectId: MISSING_ID }, select: { active: true, metadata: true } });
    expect(link).toMatchObject({ active: false, metadata: { retiredNotFoundInXero: { tenantId: "tenant-a", recounted: true } } });
  });

  it("Finish recount after a reconnect: refused, changing nothing, when the new organisation holds the note", async () => {
    const holder = new XeroFake(`${P}b-`);
    const heldId = holder.createCreditNote(`${P}held`, holder.createContact(`${P}b-contact`, "Missing Note").contactID, MISSING_CENTS).creditNoteID;
    await retiredUnderTenantAWithRecountOwed(heldId);
    const before = await db.xeroObjectLink.findFirstOrThrow({ where: { localId: PAYMENT_ID, xeroObjectId: heldId }, select: { active: true, metadata: true } });
    await reconnectTo(holder, "tenant-b");
    expect(await refusal(finishUnderTenantB(heldId))).toEqual({ message: expect.stringContaining("Xero has this note"), status: 409 });
    expect(await db.xeroObjectLink.findFirstOrThrow({ where: { localId: PAYMENT_ID, xeroObjectId: heldId }, select: { active: true, metadata: true } })).toEqual(before);
  });

  it("a recounted retirement is still refused under another organisation", async () => {
    await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
    await reconnectTo(fake, "tenant-a");
    await retirement.retireRefundNoteXeroCannotFind({
      bookingId: BOOKING_ID, paymentId: PAYMENT_ID, creditNoteId: MISSING_ID, role: "REFUND_CREDIT_NOTE", confirmedTenantId: "tenant-a", actorId: OFFICER_ID,
    });
    await reconnectTo(new XeroFake(`${P}b-`), "tenant-b");
    expect(await refusal(finishUnderTenantB(MISSING_ID))).toEqual({ message: expect.stringContaining("already inactive"), status: 409 });
  });

  it("MUTATION: a payment whose pointer is set to the note between the two link passes gets its own marked link", async () => {
    await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
    await db.payment.create({
      data: { id: OTHER_PAYMENT_ID, bookingId: OTHER_BOOKING_ID, amountCents: PAID_CENTS, source: "INTERNET_BANKING", status: "SUCCEEDED", refundedAmountCents: 0 },
    });
    // A concurrent writer points the other payment at the note after the retirement listed its links.
    afterStatusWrite.once = async () => { await db.payment.update({ where: { id: OTHER_PAYMENT_ID }, data: { xeroRefundCreditNoteId: MISSING_ID } }); };
    await retire("REFUND_CREDIT_NOTE");
    const late = await db.xeroObjectLink.findFirstOrThrow({
      where: { localModel: "Payment", localId: OTHER_PAYMENT_ID, xeroObjectId: MISSING_ID, role: "REFUND_CREDIT_NOTE" }, select: { active: true, metadata: true },
    });
    expect(late).toMatchObject({ active: false, metadata: { status: "DELETED", retiredNotFoundInXero: { recounted: true } } });
    // The explicit-void path released its pointer, as a void's second pass does.
    expect(await db.payment.findUniqueOrThrow({ where: { id: OTHER_PAYMENT_ID }, select: { xeroRefundCreditNoteId: true } })).toEqual({ xeroRefundCreditNoteId: null });
  });

  // #5678 (`INV-PAY-189`): the closing write that flags a retirement recounted touches only the marker it wrote.
  it.each([
    ["a note undone (no marker is left to write on)", null],
    ["MUTATION: a note undone and retired again", { tenantId: "tenant-later", organisationName: "Later", actorId: OFFICER_ID, recounted: false, retiredAt: "2026-07-02T00:00:00.000Z" }],
  ] as const)("%s while its retirement was still recounting keeps what that later step wrote", async (_name, later) => {
    await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
    const row = () => db.xeroObjectLink.findFirstOrThrow({ where: { localId: PAYMENT_ID, xeroObjectId: MISSING_ID }, select: { id: true, metadata: true } });
    afterStatusWrite.once = async () => {
      const { id, metadata } = await row();
      const rest = { ...(metadata as Record<string, object>) };
      delete rest.retiredNotFoundInXero;
      await db.xeroObjectLink.update({ where: { id }, data: { metadata: later ? { ...rest, retiredNotFoundInXero: later } : rest } });
    };
    await retire("REFUND_CREDIT_NOTE");
    const { metadata } = await row();
    if (later) expect(metadata).toMatchObject({ retiredNotFoundInXero: later });
    else expect(metadata).not.toHaveProperty("retiredNotFoundInXero");
  });

  describe("Finish recount beside an undo (#5678)", () => {
    type Marker = Record<string, unknown>;
    const linkRow = (role = "REFUND_CREDIT_NOTE", localId = PAYMENT_ID) =>
      db.xeroObjectLink.findFirstOrThrow({ where: { localId, xeroObjectId: MISSING_ID, role }, select: { id: true, active: true, metadata: true } });
    /** The note retired, its recount still owed, as a stopped retirement leaves it. */
    async function recountStillOwed(role = "REFUND_CREDIT_NOTE") {
      const { id, metadata } = await linkRow(role);
      const { retiredNotFoundInXero, ...rest } = metadata as Record<string, Marker>;
      await db.xeroObjectLink.update({ where: { id }, data: { metadata: { ...rest, retiredNotFoundInXero: { ...retiredNotFoundInXero, recounted: false } } as object } });
    }
    /** What an undo commits on one link: the note counts again, and a trace of the retirement it lifted. */
    async function undoOn(row: { id: string; metadata: unknown }, store: Pick<typeof db, "xeroObjectLink"> = db) {
      const { retiredNotFoundInXero, ...rest } = row.metadata as Record<string, Marker>;
      await store.xeroObjectLink.update({ where: { id: row.id }, data: { active: true, metadata: {
        ...rest, status: "AUTHORISED", retirementUndone: { retiredAt: retiredNotFoundInXero!.retiredAt, undoneAt: "2026-07-01T00:00:00.000Z", recountOwed: false },
      } as object } });
    }

    it("MUTATION (marker re-read): an undo that lands before its first write stands, and the officer is told", async () => {
      await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
      await retire("REFUND_CREDIT_NOTE");
      await recountStillOwed();
      let undone: unknown;
      beforeStatusWrite.once = async () => { await undoOn(await linkRow()); undone = await linkRow(); };
      expect(await refusal(retire("REFUND_CREDIT_NOTE"))).toEqual({ message: expect.stringContaining("its retirement was already undone"), status: 409 });
      expect(await linkRow()).toEqual(undone);
    });

    it("MUTATION (retired by another officer): the loser of two retirements is told so, never that Xero voided the note", async () => {
      await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
      await retire("REFUND_CREDIT_NOTE");
      await recountStillOwed();
      beforeStatusWrite.once = async () => {
        const { id, metadata } = await linkRow();
        const marked = metadata as Record<string, Marker>;
        await db.xeroObjectLink.update({ where: { id }, data: { metadata: { ...marked, retiredNotFoundInXero: { ...marked.retiredNotFoundInXero, retiredAt: "2026-07-02T00:00:00.000Z" } } as object } });
      };
      expect(await refusal(retire("REFUND_CREDIT_NOTE"))).toEqual({ message: `Credit note CN-${MISSING_ID} has been retired by another officer as well, so this attempt stopped before changing anything more. Refresh the page.`, status: 409 });
    });

    it("MUTATION (one link at a time): the closing write never holds one link while it waits for another", async () => {
      await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
      await db.xeroObjectLink.create({ data: {
        localModel: "BookingModification", localId: MODIFICATION_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: MISSING_ID, xeroObjectNumber: `CN-${MISSING_ID}`,
        role: "MODIFICATION_CREDIT_NOTE", active: true, metadata: { status: "AUTHORISED", total: MISSING_CENTS / 100 },
      } });
      let rival: Promise<void> | undefined;
      beforeClosingWrite.once = () => new Promise<void>((holding, failed) => {
        rival = db.$transaction(async (tx) => {
          // It holds the link one statement over both would reach second, so that statement would hold the first.
          const [{ id: held }, { id: then }] = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "XeroObjectLink" WHERE "xeroObjectId" = ${MISSING_ID} ORDER BY ctid DESC`;
          await tx.$executeRaw`SELECT "id" FROM "XeroObjectLink" WHERE "id" = ${held} FOR UPDATE`;
          holding();
          await vi.waitFor(async () => {
            const [{ waiting }] = await db.$queryRaw<[{ waiting: bigint }]>`SELECT count(*) AS waiting FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
            expect(Number(waiting)).toBeGreaterThan(0);
          }, { timeout: 20_000, interval: 50 });
          await tx.$executeRaw`SELECT "id" FROM "XeroObjectLink" WHERE "id" = ${then} FOR UPDATE`;
        }, { timeout: 40_000 });
        rival.catch(failed);
      });
      await retire("REFUND_CREDIT_NOTE");
      expect(rival).toBeDefined();
      await rival;
      for (const row of [await linkRow(), await linkRow("MODIFICATION_CREDIT_NOTE", MODIFICATION_ID)]) expect(row.metadata).toMatchObject({ retiredNotFoundInXero: { recounted: true } });
    });

    it("MUTATION (Payment row): an undo still open on the Payment row holds it, then stands", async () => {
      await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
      await retire("REFUND_CREDIT_NOTE");
      await recountStillOwed();
      const { lockPaymentForRefundedTotal } = await import("@/lib/payment-transactions");
      let undoing: Promise<void> | undefined;
      beforeStatusWrite.once = () => new Promise<void>((held, failed) => {
        undoing = db.$transaction(async (tx) => {
          await lockPaymentForRefundedTotal(tx, PAYMENT_ID);
          held();
          // Until the recount waits behind this row. The link is touched only then, so its own row lock proves nothing here.
          await vi.waitFor(async () => {
            const [{ waiting }] = await db.$queryRaw<[{ waiting: bigint }]>`SELECT count(*) AS waiting FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
            expect(Number(waiting)).toBeGreaterThan(0);
          }, { timeout: 20_000, interval: 50 });
          await undoOn(await linkRow(), tx);
        }, { timeout: 40_000 });
        undoing.catch(failed);
      });
      expect((await refusal(retire("REFUND_CREDIT_NOTE"))).message).toContain("its retirement was already undone");
      await undoing;
      expect(await linkRow()).toMatchObject({ active: true, metadata: { status: "AUTHORISED" } });
    });

    it("MUTATION (part undone): a link an undo stopped part way brought back is not retired again", async () => {
      await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
      await db.xeroObjectLink.create({ data: {
        localModel: "BookingModification", localId: MODIFICATION_ID, xeroObjectType: "CREDIT_NOTE", xeroObjectId: MISSING_ID, xeroObjectNumber: `CN-${MISSING_ID}`,
        role: "MODIFICATION_CREDIT_NOTE", active: true, metadata: { status: "AUTHORISED", total: MISSING_CENTS / 100 },
      } });
      await retire("REFUND_CREDIT_NOTE");
      await recountStillOwed();
      await undoOn(await linkRow("MODIFICATION_CREDIT_NOTE", MODIFICATION_ID));
      expect((await refusal(retire("REFUND_CREDIT_NOTE"))).message).toContain("Use Undo retirement to finish it");
      expect(await linkRow("MODIFICATION_CREDIT_NOTE", MODIFICATION_ID)).toMatchObject({ active: true, metadata: { status: "AUTHORISED" } });
    });

    it("MUTATION (late links): a first retirement undone between its two link passes retires no other payment", async () => {
      await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
      await db.payment.create({ data: { id: OTHER_PAYMENT_ID, bookingId: OTHER_BOOKING_ID, amountCents: PAID_CENTS, source: "INTERNET_BANKING", status: "SUCCEEDED", refundedAmountCents: 0 } });
      afterStatusWrite.once = async () => {
        await db.payment.update({ where: { id: OTHER_PAYMENT_ID }, data: { xeroRefundCreditNoteId: MISSING_ID } });
        await undoOn(await linkRow());
      };
      expect((await refusal(retire("REFUND_CREDIT_NOTE"))).message).toContain("its retirement was already undone");
      expect(await db.xeroObjectLink.count({ where: { localId: OTHER_PAYMENT_ID } })).toBe(0);
      expect(await linkRow()).toMatchObject({ active: true, metadata: { status: "AUTHORISED" } });
    });
  });

  it("Finish recount settles a retirement recorded before it was dated", async () => {
    await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
    await retire("REFUND_CREDIT_NOTE");
    const link = await db.xeroObjectLink.findFirstOrThrow({ where: { localId: PAYMENT_ID, xeroObjectId: MISSING_ID }, select: { id: true, metadata: true } });
    const metadata = link.metadata as Record<string, Record<string, unknown>>;
    const undated = { ...metadata.retiredNotFoundInXero };
    delete undated.retiredAt;
    await db.xeroObjectLink.update({ where: { id: link.id }, data: { metadata: { ...metadata, retiredNotFoundInXero: { ...undated, recounted: false } } as object } });
    await retire("REFUND_CREDIT_NOTE");
    expect((await db.xeroObjectLink.findUniqueOrThrow({ where: { id: link.id }, select: { metadata: true } })).metadata).toMatchObject({ retiredNotFoundInXero: { recounted: true } });
  });

  it("Sync from Xero now offers to finish a retirement whose recount is owed", async () => {
    await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
    await retire("REFUND_CREDIT_NOTE");
    // As a retirement left by a recount that lost its claims: the record says the recount is still owed.
    const link = await db.xeroObjectLink.findFirstOrThrow({ where: { localId: PAYMENT_ID, xeroObjectId: MISSING_ID }, select: { id: true, metadata: true } });
    const metadata = link.metadata as Record<string, Record<string, unknown>>;
    await db.xeroObjectLink.update({ where: { id: link.id }, data: { metadata: { ...metadata, retiredNotFoundInXero: { ...metadata.retiredNotFoundInXero, recounted: false } } } });
    const { syncBookingFromXeroNow } = await import("@/lib/xero-sync-now");
    expect((await syncBookingFromXeroNow(BOOKING_ID)).missingRefundNotes).toEqual([expect.objectContaining({ creditNoteId: MISSING_ID, recountOwed: true })]);
    await retire("REFUND_CREDIT_NOTE");
    expect((await syncBookingFromXeroNow(BOOKING_ID)).missingRefundNotes).toEqual([]);
  });

  it("Sync from Xero now names an invoice Xero cannot find and still lists the missing note", async () => {
    await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
    // The booking's invoice was raised in the old organisation too.
    await db.payment.update({ where: { id: PAYMENT_ID }, data: { xeroInvoiceId: `${P}old-organisation-invoice` } });
    const { syncBookingFromXeroNow } = await import("@/lib/xero-sync-now");
    const result = await syncBookingFromXeroNow(BOOKING_ID);
    expect(result.missingInvoiceIds).toEqual([`${P}old-organisation-invoice`]);
    expect(result.missingRefundNotes).toEqual([expect.objectContaining({ creditNoteId: MISSING_ID, recountOwed: false })]);
  });

  /** The link and totals a refused retirement must leave as they were. */
  async function untouched() {
    const link = await db.xeroObjectLink.findFirstOrThrow({ where: { localId: PAYMENT_ID, xeroObjectId: MISSING_ID }, select: { active: true, metadata: true } });
    const payment = await db.payment.findUniqueOrThrow({ where: { id: PAYMENT_ID }, select: { refundedAmountCents: true, xeroRefundCreditNoteId: true } });
    return { active: link.active, status: (link.metadata as Record<string, unknown>).status, payment };
  }

  it.each([
    ["Xero's daily limit", { statusCode: 429, headers: { "x-rate-limit-problem": "day", "retry-after": "3600" } }, 429],
    ["a Xero server error", { statusCode: 500, body: { Message: "An error occurred" } }, 500],
  ] as const)("fails closed on %s at the note read", async (_name, failure, status) => {
    await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
    const before = await untouched();
    session.failNext(failure);
    const refused = await retire("REFUND_CREDIT_NOTE").then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(retirement.RefundNoteRetirementError);
    if (status === 429) expect((refused as InstanceType<typeof retirement.RefundNoteRetirementError>).original).toMatchObject({ status: 429 });
    expect(await untouched()).toEqual(before);
  });

  it("fails closed when Xero needs reconnecting at the note read", async () => {
    await fixture("REFUND_CREDIT_NOTE", MISSING_ID);
    const before = await untouched();
    lostConnection.now = true;
    const refused = await retire("REFUND_CREDIT_NOTE").then(() => null, (error: unknown) => error).finally(() => { lostConnection.now = false; });
    expect((refused as InstanceType<typeof retirement.RefundNoteRetirementError>).original).toMatchObject({ status: 409, message: expect.stringContaining("reconnecting") });
    expect(await untouched()).toEqual(before);
  });
});
