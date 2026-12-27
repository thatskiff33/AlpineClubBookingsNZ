/**
 * The journal's GST of record on a supplementary invoice and an edit's credit
 * note (#5473), proved on the provider fakes against real PostgreSQL.
 *
 * The production senders run unmocked over `xeroTransport`, which keeps a sent
 * `TaxAmount` and otherwise works a line's tax out itself, as Xero documents.
 * The journal is posted by the real writers (the binding charge, the edit
 * doors' posting), and every figure below is held to its posted legs:
 *
 * (a) at 15%, a 200.00 booking (lines 80.00, 80.00, 40.00) is invoiced with
 *     26.09 of GST, edited up 40.00 (the supplementary invoice carries 5.21
 *     where each line's own GST at the rate adds up to 5.22) and down 90.00
 *     (the note carries 11.73 where the lines' own adds up to 11.75):
 *     26.09 + 5.21 - 11.73 = 19.57, the journal's live stay tax on 150.00;
 * (d) a voided supplementary invoice sent again under its key comes back as
 *     the same voided invoice with the same line tax, its manifest untouched:
 *     no app path re-raises these documents under a fresh key;
 * (e) a credit note whose tax Xero works out itself records one mismatch,
 *     named as an edit credit note, and pauses every kind;
 * (g) a supplementary invoice sent with the journal's GST whose reply timed
 *     out, resent while paused and inside the 5 minutes its key may go again
 *     (`INV-PAY-183`), is recorded from the earlier attempt's lines, which Xero holds;
 * (b) while paused, each kind is sent without line tax and freezes PAUSED;
 * (f) an attempt Xero provably refused (a 400 validation reply, a day 429)
 *     hides nothing: the resend whose GST Xero changes is compared and pauses;
 * (c) a document first sent while paused, whose reply timed out, is resent
 *     with the overrides on and answered with other GST: no mismatch and no
 *     pause, since the lost attempt may have raised it, and its manifest is a
 *     TAX_CENTS conflict, which is where finance finds the difference;
 * (h) two attempts under one key in flight together: the later one, sent with
 *     the journal's GST and answered with the other's document, does not pause.
 *
 * Ordinary Vitest runs skip the whole file. It needs the guarded, disposable
 * loopback PostgreSQL the race harness uses, and owns its `race-5473-` rows.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { LineItem } from "xero-node";
import type { SuiteEnvironmentRoleDeclaration } from "@/lib/__tests__/helpers/environment-role";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { memberMoneyTestContext } from "@/lib/__tests__/support/member-money-fixtures";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";
import { cleanHistories, createHistoryBooking, historyNames, postHistoryEdit, seedHistoryFixtures } from "@/lib/__tests__/support/booking-ledger-history";
import { ENVIRONMENT_ROLE_ENV_VAR } from "@/lib/environment-role-declaration";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { xeroTaxOverrideDocumentLabel } from "@/lib/xero-tax-override-document";
import { readBackDocument, readManifest } from "./manifest-round-trip";
import { XeroFake } from "./xero-fake";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-5473-";
const names = historyNames(PREFIX);
const D1 = new Date("2027-08-01T00:00:00.000Z");
/** Three guests, two nights each: 40.00 + 40.00, 40.00 + 40.00 and 20.00 + 20.00, so the invoice's lines are 80.00, 80.00 and 40.00. */
const GUESTS: Array<[{ priceCents: number; priceSource: "SOLD" }, { priceCents: number; priceSource: "SOLD" }]> = [
  [{ priceCents: 4_000, priceSource: "SOLD" }, { priceCents: 4_000, priceSource: "SOLD" }],
  [{ priceCents: 4_000, priceSource: "SOLD" }, { priceCents: 4_000, priceSource: "SOLD" }],
  [{ priceCents: 2_000, priceSource: "SOLD" }, { priceCents: 2_000, priceSource: "SOLD" }],
];
const PRICE = 20_000;
const UP = 4_000;
const DOWN = 9_000;

let prisma: PrismaClient;
let xeroOverride: typeof import("@/lib/xero-test-client-override");
let safeguard: typeof import("@/lib/xero-tax-override-safeguard");
let resetXeroRateLimitStateForTests: () => void;
let session: ReturnType<(typeof import("./xero-transport"))["xeroTransport"]>;
let role: SuiteEnvironmentRoleDeclaration | undefined;
let fake: XeroFake;

/** The stand-in's figure for a line it is left to tax, as Xero documents it: round-half-up of |line| x 15 / 115, signed; written here, not with the app's splitter. */
function xeroOwnTaxCents(lineCents: number): number {
  const tax = Math.floor((2 * Math.abs(lineCents) * 1_500 + 11_500) / (2 * 11_500));
  return Math.sign(lineCents) * tax;
}
const cents = (amount: unknown) => providerAmountToCents(amount)!;
const lineCents = (line: LineItem) => Math.round((line.quantity ?? 1) * cents(line.unitAmount));
const lineTax = (lines: readonly LineItem[]) => lines.map((line) => cents(line.taxAmount));
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

/** The booking's live stay tax as the journal posted it: its BOOKING_REVENUE legs' tax, credit-positive. */
async function journalStayTaxCents(bookingId: string): Promise<number> {
  const legs = await prisma.memberMoneyLine.findMany({ where: { bookingId, account: "BOOKING_REVENUE" }, select: { side: true, taxCents: true } });
  expect(legs.length, `no stay legs posted for ${bookingId}`).toBeGreaterThan(0);
  return sum(legs.map((leg) => (leg.side === "CREDIT" ? 1 : -1) * (leg.taxCents ?? 0)));
}

/** The lines the latest attempt under a document's key sent: its stored request, as the sender recorded it before the Xero call. */
async function sentLines(idempotencyKey: string): Promise<LineItem[]> {
  const operation = await prisma.xeroSyncOperation.findFirst({ where: { idempotencyKey }, orderBy: { createdAt: "desc" }, select: { requestPayload: true } });
  const payload = operation?.requestPayload as { invoices?: Array<{ lineItems: LineItem[] }>; creditNotes?: Array<{ lineItems: LineItem[] }> } | null;
  const lines = payload?.invoices?.[0]?.lineItems ?? payload?.creditNotes?.[0]?.lineItems;
  if (!lines) throw new Error(`no request stored under ${idempotencyKey}`);
  return lines;
}

async function frozenTaxAllocation(documentRole: "PRIMARY_BOOKING_INVOICE" | "SUPPLEMENTARY_BOOKING_INVOICE" | "MODIFICATION_CREDIT_NOTE", providerInvoiceId: string) {
  const manifest = await prisma.memberMoneyExportManifest.findFirstOrThrow({ where: { documentRole, providerInvoiceId }, select: { frozenMapping: true } });
  return (manifest.frozenMapping as { taxAllocation?: unknown }).taxAllocation;
}

/** What the latest attempt under a document's key stored as Xero's reply or its failure, parsed when xero-node's rejection text was stored. */
async function storedResponse(idempotencyKey: string): Promise<Record<string, unknown> | null> {
  const operation = await prisma.xeroSyncOperation.findFirst({ where: { idempotencyKey }, orderBy: { createdAt: "desc" }, select: { responsePayload: true } });
  const stored = operation?.responsePayload ?? null;
  return (typeof stored === "string" ? JSON.parse(stored) : stored) as Record<string, unknown> | null;
}
const untaxed = (lines: readonly LineItem[]) => lines.every((line) => line.taxAmount === undefined || line.taxAmount === null);

const openMismatches = () => prisma.xeroTaxOverrideMismatch.findMany({ where: { bookingId: { startsWith: PREFIX }, clearedAt: null }, orderBy: { createdAt: "asc" } });

/** A bank-transfer booking, its charge journalled at the binding moment as its door posts it. */
async function bindBooking(bookingId: string): Promise<void> {
  await createHistoryBooking(prisma, names, bookingId, { payment: { amountCents: PRICE, source: "INTERNET_BANKING" }, guests: GUESTS });
  const { postBindingCharge } = await import("@/lib/booking-ledger-pending-charge");
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await postBindingCharge(tx, memberMoneyTestContext(), bookingId, names.lodgeId);
  });
  // Guests inserted under the frozen clock share createdAt, so an unordered
  // read returns heap order. stayStart is indexed, so moving g1's a day and
  // putting it back writes a new tuple that a sequential scan meets last.
  // Document order is still g1, g2, g3. The day stays inside the booking.
  const guestId = `${bookingId}-g1`;
  const guest = await prisma.bookingGuest.findUniqueOrThrow({ where: { id: guestId }, select: { stayStart: true } });
  await prisma.bookingGuest.update({ where: { id: guestId }, data: { stayStart: new Date(guest.stayStart.getTime() + 86_400_000) } });
  await prisma.bookingGuest.update({ where: { id: guestId }, data: { stayStart: guest.stayStart } });
}

/**
 * Up 40.00 (the third guest's first night 20.00 to 60.00), then down 90.00 (the
 * third guest removed, the first guest's first night 40.00 to 30.00). Each
 * document itemises its nights, so each line's own GST at the rate adds up to
 * 5.22 and 11.75 where the journal's are 5.21 and 11.73.
 */
async function editUp(bookingId: string) {
  await postHistoryEdit(prisma, names, bookingId, `${bookingId}-up`, { reprice: { guestId: `${bookingId}-g3`, stayDate: D1, priceCents: 6_000 }, changeFeeCents: 0 });
}
async function editDown(bookingId: string) {
  await postHistoryEdit(prisma, names, bookingId, `${bookingId}-down`, {
    removeGuestId: `${bookingId}-g3`, reprice: { guestId: `${bookingId}-g1`, stayDate: D1, priceCents: 3_000 }, changeFeeCents: 0,
  });
}

const supplementaryKey = (bookingId: string) => `booking-mod:${bookingId}-up:supplementary-invoice:${UP}:0:v1`;
const noteKey = (bookingId: string) => `booking-mod:${bookingId}-down:mod-credit-note:${DOWN}:v1`;

async function sendInvoice(bookingId: string): Promise<string> {
  const { createXeroInvoiceForBooking } = await import("@/lib/xero-booking-invoices");
  const id = await createXeroInvoiceForBooking(bookingId);
  expect(id, `no primary invoice for ${bookingId}`).toBeTruthy();
  return id!;
}
async function sendSupplementary(bookingId: string): Promise<string> {
  const { createXeroSupplementaryInvoice } = await import("@/lib/xero-supplementary-invoices");
  const id = await createXeroSupplementaryInvoice({ bookingId, priceDiffCents: UP, changeFeeCents: 0, bookingModificationId: `${bookingId}-up`, recordPayment: false, format: CLUB_FORMAT_TEST });
  expect(id, `no supplementary invoice for ${bookingId}`).toBeTruthy();
  return id!;
}
async function sendNote(bookingId: string): Promise<string> {
  const { createXeroCreditNoteForModification } = await import("@/lib/xero-modification-credit-notes");
  const id = await createXeroCreditNoteForModification({ bookingId, refundAmountCents: DOWN, bookingModificationId: `${bookingId}-down`, format: CLUB_FORMAT_TEST });
  expect(id, `no edit credit note for ${bookingId}`).toBeTruthy();
  return id!;
}

async function cleanup(): Promise<void> {
  await prisma.auditLog.deleteMany({ where: { action: { in: ["XERO_TAX_OVERRIDES_PAUSED", "XERO_TAX_OVERRIDE_PAUSE_CLEARED"] } } });
  await prisma.xeroTaxOverrideMismatch.deleteMany({ where: { bookingId: { startsWith: PREFIX } } });
  await prisma.xeroObjectLink.deleteMany({ where: { localId: { startsWith: PREFIX } } });
  await prisma.xeroSyncOperation.deleteMany({ where: { localId: { startsWith: PREFIX } } });
  await cleanHistories(prisma, PREFIX);
}

(RUN ? describe : describe.skip)("the journal's GST on supplementary invoices and edit credit notes, through XeroFake - real PostgreSQL (#5473)", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Slice document journal tax");
    process.env.DATABASE_URL = RACE_DB_URL;
    const { declareEnvironmentRoleForSuite } = await import("@/lib/__tests__/helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    ({ prisma } = await import("@/lib/prisma"));
    xeroOverride = await import("@/lib/xero-test-client-override");
    safeguard = await import("@/lib/xero-tax-override-safeguard");
    ({ resetXeroRateLimitStateForTests } = await import("@/lib/xero-api-client"));
    // Loaded after DATABASE_URL points at the race database: the transport reaches `@/lib/prisma`.
    const { xeroTransport } = await import("./xero-transport");
    await cleanup();
    await seedHistoryFixtures(prisma, PREFIX);
    expect(await prisma.xeroTaxOverrideMismatch.count({ where: { clearedAt: null } }), "an open mismatch this suite did not write").toBe(0);
    fake = new XeroFake(PREFIX);
    session = xeroTransport(fake);
    xeroOverride.setXeroClientForTests(session);
  }, 60_000);

  afterAll(async () => {
    try {
      if (prisma) await cleanup();
    } finally {
      xeroOverride?.resetXeroClientForTests();
      role?.restore();
    }
  }, 60_000);

  const A = `${PREFIX}a`;

  it("(a) the three documents carry the journal's GST to the cent, where each line's own GST at the rate would not add up to it", async () => {
    await bindBooking(A);
    const invoice = await readBackDocument("INVOICE", await sendInvoice(A));
    // Guests in document order (g1, g2, g3): lines of 80.00, 80.00 and 40.00.
    // The journal's 26.09 shares as 10.44, 10.43 and 5.22. Heap order is not this order.
    expect(lineTax(invoice.lineItems)).toEqual([1044, 1043, 522]);
    expect(sum(invoice.lineItems.map((line) => xeroOwnTaxCents(lineCents(line))))).toBe(2608);
    expect(await journalStayTaxCents(A)).toBe(2609);

    await editUp(A);
    vi.setSystemTime(new Date(Date.now() + 60_000));
    const supplementaryId = await sendSupplementary(A);
    const supplementary = await readBackDocument("INVOICE", supplementaryId);
    expect(supplementary.totalCents).toBe(UP);
    expect(sum(lineTax(supplementary.lineItems))).toBe(521);
    expect(sum(supplementary.lineItems.map((line) => xeroOwnTaxCents(lineCents(line))))).toBe(522);
    expect(await journalStayTaxCents(A)).toBe(2609 + 521);
    expect(await readManifest(prisma, "SUPPLEMENTARY_BOOKING_INVOICE", supplementaryId)).toMatchObject({ outcome: "COVERED", lineTotalCents: UP });
    expect(await frozenTaxAllocation("SUPPLEMENTARY_BOOKING_INVOICE", supplementaryId)).toEqual({ method: "JOURNAL_LINE_SPLIT", lineTaxCents: lineTax(supplementary.lineItems) });

    await editDown(A);
    vi.setSystemTime(new Date(Date.now() + 60_000));
    const noteId = await sendNote(A);
    const note = await readBackDocument("CREDIT_NOTE", noteId);
    expect(note.totalCents).toBe(DOWN);
    expect(sum(lineTax(note.lineItems))).toBe(1173);
    expect(sum(note.lineItems.map((line) => xeroOwnTaxCents(lineCents(line))))).toBe(1175);
    expect(await readManifest(prisma, "MODIFICATION_CREDIT_NOTE", noteId)).toMatchObject({ outcome: "COVERED", lineTotalCents: DOWN });

    // What Xero holds across the three documents is the journal's live stay tax on 150.00.
    const held = sum(lineTax(invoice.lineItems)) + sum(lineTax(supplementary.lineItems)) - sum(lineTax(note.lineItems));
    expect(held).toBe(1957);
    expect(await journalStayTaxCents(A)).toBe(held);
    expect(await openMismatches()).toEqual([]);
  });

  const VOIDED = `${PREFIX}void`;

  it("(d) a voided supplementary invoice sent again under its key is the same voided invoice, its line tax and manifest untouched", async () => {
    // Its own booking. (a)'s invoice id is not this case's fixture: when (a)
    // failed first, voiding that unset id reported "Object not found".
    await bindBooking(VOIDED);
    await sendInvoice(VOIDED);
    await editUp(VOIDED);
    vi.setSystemTime(new Date(Date.now() + 60_000));
    const supplementaryId = await sendSupplementary(VOIDED);
    fake.voidInvoice(supplementaryId);
    // ALP-1125: until the app records the void the invoice stands, so its change is not sent again.
    await expect(sendSupplementary(VOIDED)).rejects.toThrow("already in Xero");
    const { cancelledSupplementaryInvoiceStamp } = await import("@/lib/xero-cancelled-invoice-status");
    await prisma.xeroObjectLink.updateMany({ where: { xeroObjectId: supplementaryId, role: "SUPPLEMENTARY_INVOICE" }, data: { metadata: cancelledSupplementaryInvoiceStamp("SUPPLEMENTARY_INVOICE", "VOIDED")!.metadata } });
    const manifestBefore = await prisma.memberMoneyExportManifest.findMany({ where: { bookingId: VOIDED }, orderBy: { legacyKey: "asc" } });
    expect(await sendSupplementary(VOIDED)).toBe(supplementaryId);
    expect(fake.snapshot().invoices.filter((i) => i.invoiceID === supplementaryId).map((i) => i.status)).toEqual(["VOIDED"]);
    expect(sum(lineTax((await readBackDocument("INVOICE", supplementaryId)).lineItems))).toBe(521);
    expect(await prisma.memberMoneyExportManifest.findMany({ where: { bookingId: VOIDED }, orderBy: { legacyKey: "asc" } })).toEqual(manifestBefore);
    expect(await openMismatches()).toEqual([]);
  });

  const E = `${PREFIX}e`;
  let supplementaryE: string;

  it("(g, first half) a supplementary invoice sent with the journal's GST reaches Xero, and its reply times out", async () => {
    await bindBooking(E);
    await sendInvoice(E);
    await editUp(E);
    const before = fake.snapshot();
    session.failAfterApply("createInvoices", { transportError: "ETIMEDOUT" });
    await expect(sendSupplementary(E)).rejects.toMatchObject({ code: "ETIMEDOUT" });
    resetXeroRateLimitStateForTests();
    supplementaryE = fake.snapshot().invoices.find((invoice) => !before.invoices.some((old) => old.invoiceID === invoice.invoiceID))!.invoiceID;
    expect(sum(lineTax(await sentLines(supplementaryKey(E))))).toBe(521);
    expect(sum(lineTax((await readBackDocument("INVOICE", supplementaryE)).lineItems))).toBe(521);
    // What the sender stored names no document and proves no refusal: the outcome is unknown.
    expect(await storedResponse(supplementaryKey(E))).toMatchObject({ code: "ETIMEDOUT" });
    expect(await prisma.memberMoneyExportManifest.count({ where: { documentRole: "SUPPLEMENTARY_BOOKING_INVOICE", providerInvoiceId: supplementaryE } })).toBe(0);
  });

  const B = `${PREFIX}b`;

  it("(e) a credit note whose GST Xero works out itself records one mismatch, named an edit credit note, and pauses every kind", async () => {
    await bindBooking(B);
    await sendInvoice(B);
    await editUp(B);
    await sendSupplementary(B);
    await editDown(B);
    await expect(safeguard.readXeroTaxOverridePause()).resolves.toBe("ON");
    session.recalculateTaxNext();
    const noteId = await sendNote(B);
    expect(sum(lineTax((await readBackDocument("CREDIT_NOTE", noteId)).lineItems))).toBe(1175);
    expect(sum(lineTax(await sentLines(noteKey(B))))).toBe(1173);

    const open = await openMismatches();
    expect(open).toEqual([expect.objectContaining({ bookingId: B, documentRole: "MODIFICATION_CREDIT_NOTE", providerInvoiceId: noteId, documentKind: "CREATE" })]);
    expect(xeroTaxOverrideDocumentLabel((await safeguard.listOpenXeroTaxOverrideMismatches())[0]!.documentRole)).toBe("Edit credit note");
    await expect(safeguard.readXeroTaxOverridePause()).resolves.toBe("PAUSED");
    expect(await readManifest(prisma, "MODIFICATION_CREDIT_NOTE", noteId)).toMatchObject({ outcome: "CONFLICT", reason: "TAX_CENTS", coverage: [] });
  });

  it("(g) resent while paused, that invoice is recorded from the earlier attempt's lines, which Xero holds", async () => {
    // ALP-1154: only while Xero still remembers the key, so this comes before (b): every booking and edit moves this suite's clock on.
    vi.setSystemTime(new Date(Date.now() + 60_000));
    expect(await sendSupplementary(E)).toBe(supplementaryE);
    expect(untaxed(await sentLines(supplementaryKey(E)))).toBe(true);
    // Xero answered with the first attempt's document: the journal's GST, not what it would work out for an untaxed line.
    expect(sum(lineTax((await readBackDocument("INVOICE", supplementaryE)).lineItems))).toBe(521);
    expect(await readManifest(prisma, "SUPPLEMENTARY_BOOKING_INVOICE", supplementaryE)).toMatchObject({ outcome: "COVERED", lineTotalCents: UP });
    expect(await frozenTaxAllocation("SUPPLEMENTARY_BOOKING_INVOICE", supplementaryE)).toBe("EARLIER_ATTEMPT");
    expect(await openMismatches()).toHaveLength(1);
  });

  const C = `${PREFIX}c`;

  it("(b) while paused, each kind goes without line tax, Xero works it out, and its manifest freezes PAUSED", async () => {
    await bindBooking(C);
    const invoiceId = await sendInvoice(C);
    await editUp(C);
    const supplementaryId = await sendSupplementary(C);
    await editDown(C);
    const noteId = await sendNote(C);
    const { buildXeroBookingInvoiceCorrelationKey } = await import("@/lib/xero-booking-invoice-key");
    for (const key of [buildXeroBookingInvoiceCorrelationKey(C), supplementaryKey(C), noteKey(C)]) {
      expect(untaxed(await sentLines(key)), key).toBe(true);
    }
    expect(sum(lineTax((await readBackDocument("INVOICE", supplementaryId)).lineItems))).toBe(522);
    expect(await frozenTaxAllocation("PRIMARY_BOOKING_INVOICE", invoiceId)).toBe("PAUSED");
    expect(await frozenTaxAllocation("SUPPLEMENTARY_BOOKING_INVOICE", supplementaryId)).toBe("PAUSED");
    expect(await frozenTaxAllocation("MODIFICATION_CREDIT_NOTE", noteId)).toBe("PAUSED");
    // The pause is the one row (e) recorded: nothing sent without tax can trip it.
    expect(await openMismatches()).toHaveLength(1);
  });

  const F = `${PREFIX}f`;

  it("(f) an attempt Xero provably refused never hides Xero changing the GST on the resend: one mismatch per kind, and the pause (#5473 review)", async () => {
    // Still paused by (e): F's first attempts go without line tax, and Xero refuses each before writing anything:
    // the invoice with a validation reply, the note with the day's rate limit.
    await bindBooking(F);
    await sendInvoice(F);
    await editUp(F);
    await editDown(F);
    const documents = () => { const { invoices, creditNotes } = fake.snapshot(); return [invoices.length, creditNotes.length]; };
    const before = documents();
    session.failBeforeApply("createInvoices", { statusCode: 400, body: { ErrorNumber: 10, Type: "ValidationException", Message: "A validation exception occurred" } });
    await expect(sendSupplementary(F)).rejects.toBeDefined();
    session.failBeforeApply("createCreditNotes", { statusCode: 429, headers: { "x-rate-limit-problem": "day", "retry-after": "3600" } });
    await expect(sendNote(F)).rejects.toMatchObject({ name: "XeroDailyLimitError" });
    // The limit is remembered in this process; the next day's sends are what follow.
    resetXeroRateLimitStateForTests();
    expect(documents()).toEqual(before);
    expect(untaxed(await sentLines(supplementaryKey(F)))).toBe(true);
    expect(untaxed(await sentLines(noteKey(F)))).toBe(true);
    // What each sender stored is the proof `responseProvesXeroRefusedCreate` reads.
    expect(await storedResponse(supplementaryKey(F))).toMatchObject({ response: { statusCode: 400 } });
    expect(await storedResponse(noteKey(F))).toMatchObject({ name: "XeroDailyLimitError" });

    const resume = async () => {
      await safeguard.clearXeroTaxOverridePause(names.officerId, (await openMismatches()).map((row) => row.id), "checked in Xero");
      await expect(safeguard.readXeroTaxOverridePause()).resolves.toBe("ON");
    };
    await resume();
    vi.setSystemTime(new Date(Date.now() + 60_000));
    session.recalculateTaxNext();
    const supplementaryId = await sendSupplementary(F);
    expect(sum(lineTax(await sentLines(supplementaryKey(F))))).toBe(521);
    expect(sum(lineTax((await readBackDocument("INVOICE", supplementaryId)).lineItems))).toBe(522);
    expect(await openMismatches()).toEqual([expect.objectContaining({ bookingId: F, documentRole: "SUPPLEMENTARY_BOOKING_INVOICE", providerInvoiceId: supplementaryId })]);
    await expect(safeguard.readXeroTaxOverridePause()).resolves.toBe("PAUSED");
    expect(await readManifest(prisma, "SUPPLEMENTARY_BOOKING_INVOICE", supplementaryId)).toMatchObject({ outcome: "CONFLICT", reason: "TAX_CENTS", coverage: [] });

    await resume();
    session.recalculateTaxNext();
    const noteId = await sendNote(F);
    expect(await openMismatches()).toEqual([expect.objectContaining({ bookingId: F, documentRole: "MODIFICATION_CREDIT_NOTE", providerInvoiceId: noteId })]);
    expect(await readManifest(prisma, "MODIFICATION_CREDIT_NOTE", noteId)).toMatchObject({ outcome: "CONFLICT", reason: "TAX_CENTS", coverage: [] });
    await expect(safeguard.readXeroTaxOverridePause()).resolves.toBe("PAUSED");
  });

  const D = `${PREFIX}d`;

  const G = `${PREFIX}g`;
  let releaseG: () => void;
  let firstG: Promise<{ id: string } | { error: unknown }>;
  let raisedG: string;

  it("(h, first half) an attempt sent while paused reaches Xero and stays in flight, its reply held", async () => {
    // Paused since (f).
    await bindBooking(G);
    await sendInvoice(G);
    await editUp(G);
    const before = fake.snapshot();
    releaseG = session.holdReplyAfterApply("createInvoices");
    firstG = sendSupplementary(G).then((id) => ({ id }), (error: unknown) => ({ error }));
    await vi.waitFor(() => expect(fake.snapshot().invoices.length).toBe(before.invoices.length + 1), { timeout: 20_000, interval: 50 });
    raisedG = fake.snapshot().invoices.find((invoice) => !before.invoices.some((old) => old.invoiceID === invoice.invoiceID))!.invoiceID;
    expect(untaxed(await sentLines(supplementaryKey(G)))).toBe(true);
    expect(await storedResponse(supplementaryKey(G))).toBeNull();
  });

  it("(c) a document first sent while paused, whose reply timed out, is resent with the overrides on: no mismatch and no pause, and its manifest is a TAX_CENTS conflict", async () => {
    // Paused since (f). Each create lands in Xero without line tax; the connection times out before the reply.
    await bindBooking(D);
    await sendInvoice(D);
    await editUp(D);
    await editDown(D);
    const before = fake.snapshot();
    session.failAfterApply("createInvoices", { transportError: "ETIMEDOUT" });
    await expect(sendSupplementary(D)).rejects.toMatchObject({ code: "ETIMEDOUT" });
    session.failAfterApply("createCreditNotes", { transportError: "ETIMEDOUT" });
    await expect(sendNote(D)).rejects.toMatchObject({ code: "ETIMEDOUT" });
    resetXeroRateLimitStateForTests();
    const after = fake.snapshot();
    const raisedInvoice = after.invoices.find((invoice) => !before.invoices.some((old) => old.invoiceID === invoice.invoiceID))!.invoiceID;
    const raisedNote = after.creditNotes.find((note) => !before.creditNotes.some((old) => old.creditNoteID === note.creditNoteID))!.creditNoteID;
    // The state the senders themselves leave: untaxed requests, and a stored failure that names no document and proves no refusal.
    for (const key of [supplementaryKey(D), noteKey(D)]) {
      expect(untaxed(await sentLines(key)), key).toBe(true);
      expect(await storedResponse(key), key).toMatchObject({ code: "ETIMEDOUT" });
    }

    const open = await openMismatches();
    await safeguard.clearXeroTaxOverridePause(names.officerId, open.map((row) => row.id), "checked in Xero");
    await expect(safeguard.readXeroTaxOverridePause()).resolves.toBe("ON");

    vi.setSystemTime(new Date(Date.now() + 60_000));
    const supplementaryId = await sendSupplementary(D);
    const noteId = await sendNote(D);
    // This attempt sent the journal's tax; Xero answered with the paused attempt's document and its own tax.
    expect([supplementaryId, noteId]).toEqual([raisedInvoice, raisedNote]);
    expect(sum(lineTax(await sentLines(supplementaryKey(D))))).toBe(521);
    expect(sum(lineTax((await readBackDocument("INVOICE", supplementaryId)).lineItems))).toBe(522);
    expect(sum(lineTax(await sentLines(noteKey(D))))).toBe(1173);
    expect(sum(lineTax((await readBackDocument("CREDIT_NOTE", noteId)).lineItems))).toBe(1175);

    // No mismatch and no pause: the lost attempt may be the document. The cent is not lost
    // sight of either: neither manifest is COVERED, and a TAX_CENTS conflict covers nothing.
    expect(await openMismatches()).toEqual([]);
    await expect(safeguard.readXeroTaxOverridePause()).resolves.toBe("ON");
    expect(await readManifest(prisma, "SUPPLEMENTARY_BOOKING_INVOICE", supplementaryId)).toMatchObject({ outcome: "CONFLICT", reason: "TAX_CENTS", lineTotalCents: UP, coverage: [] });
    expect(await readManifest(prisma, "MODIFICATION_CREDIT_NOTE", noteId)).toMatchObject({ outcome: "CONFLICT", reason: "TAX_CENTS", lineTotalCents: DOWN, coverage: [] });
  });

  it("(h) a second attempt under that key, sent with the journal's GST while the first is in flight, is answered with the first's document and does not pause", async () => {
    // The overrides are on since (c); G's first attempt is still waiting for its reply.
    vi.setSystemTime(new Date(Date.now() + 60_000));
    expect(await sendSupplementary(G)).toBe(raisedG);
    expect(sum(lineTax((await readBackDocument("INVOICE", raisedG)).lineItems))).toBe(522);
    expect(await openMismatches()).toEqual([]);
    await expect(safeguard.readXeroTaxOverridePause()).resolves.toBe("ON");

    releaseG();
    expect(await firstG).toEqual({ id: raisedG });
    // The second attempt's record stands (the first to be written): it could not know which attempt Xero answered with.
    expect(await readManifest(prisma, "SUPPLEMENTARY_BOOKING_INVOICE", raisedG)).toMatchObject({ outcome: "CONFLICT", reason: "TAX_CENTS", lineTotalCents: UP, coverage: [] });
    expect(fake.snapshot().invoices.filter((invoice) => invoice.invoiceID === raisedG)).toHaveLength(1);
    expect(await openMismatches()).toEqual([]);
    await expect(safeguard.readXeroTaxOverridePause()).resolves.toBe("ON");
  });
});

// The role declared above is put back, so no later suite inherits it.
(RUN ? describe : describe.skip)("#5473: the slice document journal tax suite puts the environment role back", () => {
  it("leaves APP_ENVIRONMENT_ROLE as it found it", () => {
    expect(role, "the suite declared its environment role").toBeDefined();
    expect(process.env[ENVIRONMENT_ROLE_ENV_VAR]).toBe(role!.before);
  });
});
